/*!
 * Tailscale Local Sync — Spicetify extension (v1)
 *
 * Lets a guest listen to the host's Spotify *local files* over a Tailscale
 * tailnet. The extension is a thin client: the helper daemon does the indexing,
 * streaming and relay.
 *
 * Modes
 *  - Host: watches Spicetify's player and pushes SYNC_STATE frames to the local
 *    daemon (`ws://127.0.0.1:8080/ws`).
 *  - Guest: receives SYNC_STATE frames. Catalog tracks are replayed through
 *    Spotify itself; `spotify:local:` tracks are streamed from the host daemon
 *    into a managed HTML5 <audio> element.
 *
 * Everything is defensive: Spotify's internal API surface shifts between
 * releases, so every access is optional-chained, and a plain floating button
 * replaces the top bar button if `Spicetify.Topbar` is unavailable.
 */
(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // constants
  // ---------------------------------------------------------------------------

  const VERSION = '2.1.1';
  const STORAGE_KEY = 'tailscale-local-sync/settings/v1';
  const MODAL_CLASS = 'tls-modal';
  const OVERLAY_ID = 'tls-overlay';
  const STYLE_ID = 'tls-style';

  const DEFAULT_PORT = 47821;
  const DRIFT_TOLERANCE_MS = 1500; // spec: never chase drift below this
  const HOST_TICK_MS = 1000;
  const GUEST_TICK_MS = 500;
  const SEEK_DETECT_MS = 2000;
  const RECONNECT_BASE_MS = 800;
  const RECONNECT_MAX_MS = 15000;
  // Stop after this many attempts instead of looping forever.
  const MAX_RECONNECT_ATTEMPTS = 6;
  const HEARTBEAT_MS = 20000;
  const SILENCE_TIMEOUT_MS = 45000;
  const NEGATIVE_RESOLVE_TTL_MS = 30000;
  const LOCAL_URI_PREFIX = 'spotify:local:';
  const PRESENCE_TICK_MS = 2000;
  // Transport events that may take the playback floor from another node.
  const TAKEOVER_EVENTS = new Set(['PLAY', 'SEEK', 'TRACK_CHANGE']);
  // After claiming the floor optimistically, ignore in-flight frames from the
  // previous source while the hub processes our event.
  const CLAIM_PENDING_MS = 1200;
  // Programmatic Spotify calls (playUri/play) echo back as player events; don't
  // mistake them for the user pressing play.
  const PLAYER_GUARD_MS = 800;
  const STREAM_BASE_TTL_MS = 15000;

  const DEFAULT_SETTINGS = {
    mode: 'off', // 'off' | 'host' | 'guest'
    hostBase: `http://127.0.0.1:${DEFAULT_PORT}`,
    joinBase: '',
    nodeName: '',
    // Kept for compatibility with old settings files; joining is always explicit now.
    autoConnect: false,
    showOverlay: true,
  };

  // ---------------------------------------------------------------------------
  // small utilities
  // ---------------------------------------------------------------------------

  const log = (...args) => {
    try {
      console.debug('[local-sync]', ...args);
    } catch {
      /* console may be unavailable */
    }
  };

  function notify(message, isError = false, timeout = 3200) {
    try {
      window.Spicetify?.showNotification?.(message, isError, timeout);
    } catch {
      log('notification failed:', message);
    }
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /** Normalize user input ("my-pc", "my-pc:8080", "http://my-pc:8080/") to a base URL. */
  function normalizeBaseUrl(raw, fallbackPort = DEFAULT_PORT) {
    let value = String(raw ?? '').trim();
    if (!value) return '';
    if (!/^https?:\/\//i.test(value)) value = `http://${value}`;
    let url;
    try {
      url = new URL(value);
    } catch {
      return '';
    }
    if (!url.hostname) return '';
    // Only plain http needs the daemon's default port spelled out. For https the
    // port is normally implied (443), e.g. behind `tailscale serve`.
    if (!url.port && url.protocol === 'http:') url.port = String(fallbackPort);
    return `${url.protocol}//${url.host}`;
  }

  function wsUrlFor(baseUrl) {
    if (!baseUrl) return '';
    return `${baseUrl.replace(/^http/i, 'ws')}/ws`;
  }

  function decodeSegments(raw) {
    if (typeof raw !== 'string' || raw === '') return [''];
    const hasEscapes = /%[0-9a-f]{2}/i.test(raw);
    let decoded = raw;
    if (hasEscapes) {
      try {
        decoded = decodeURIComponent(raw);
      } catch {
        decoded = raw.replace(/%([0-9a-f]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
      }
    }
    if (!hasEscapes && raw.includes('+')) return unique([raw.replace(/\+/g, ' '), raw]);
    return decoded.includes('+') ? unique([decoded, decoded.replace(/\+/g, ' ')]) : [decoded];
  }

  function unique(list) {
    return [...new Set(list.map((item) => item.trim()))];
  }

  /**
   * Parse `spotify:local:<artist>:<album>:<title>:<seconds>`.
   * @returns {{artist: string, album: string, title: string, durationMs: number|null,
   *            candidates: {artist: string[], album: string[], title: string[]}} | null}
   */
  function parseLocalUri(uri) {
    if (typeof uri !== 'string' || !uri.toLowerCase().startsWith(LOCAL_URI_PREFIX)) return null;
    const rest = uri.slice(LOCAL_URI_PREFIX.length);
    if (!rest) return null;
    let parts = rest.split(':');
    let durationSec = null;
    if (parts.length >= 2 && /^\d+$/.test(parts[parts.length - 1])) {
      durationSec = Number(parts.pop());
    }
    if (parts.length < 2) return null;
    const artist = decodeSegments(parts[0] ?? '');
    const album = decodeSegments(parts[1] ?? '');
    const titleRaw = parts.slice(2).join(':');
    const title = titleRaw ? decodeSegments(titleRaw) : [''];
    return {
      artist: artist[0] ?? '',
      album: album[0] ?? '',
      title: title[0] ?? '',
      durationMs: durationSec === null ? null : durationSec * 1000,
      candidates: { artist, album, title: title.length ? title : [''] },
    };
  }

  function classifyUri(uri) {
    if (typeof uri !== 'string') return 'catalog';
    return uri.toLowerCase().startsWith(LOCAL_URI_PREFIX) ? 'local' : 'catalog';
  }

  /**
   * Spotify's UI is served over https, and Chromium refuses ws:// (or http://)
   * to any non-localhost host from such a page. `127.0.0.1` is exempt as a
   * trustworthy origin, which is why hosting locally works but joining a remote
   * host over plain ws:// cannot.
   * @param {string} wsUrl
   * @returns {string} actionable hint, or '' when the scheme is fine
   */
  function insecureWebSocketHint(wsUrl) {
    try {
      const target = new URL(wsUrl);
      const localHost = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(target.hostname);
      const pageIsHttps = String(window.location?.protocol ?? '').toLowerCase() === 'https:';
      if (target.protocol === 'ws:' && pageIsHttps && !localHost) {
        return 'Spotify blocks ws:// from its HTTPS page. Join with an https:// address instead (Tailscale Serve), or use 127.0.0.1.';
      }
    } catch {
      /* fall through */
    }
    return '';
  }

  /** Target playback position, compensating for network latency. */
  function computeTargetPosition(payload, receivedAt, now = Date.now()) {
    const base = Number(payload?.positionMs) || 0;
    if (!payload?.isPlaying) return Math.max(0, base);
    const elapsed = Math.max(0, now - receivedAt);
    const duration = Number(payload?.metadata?.durationMs);
    const target = base + elapsed;
    if (Number.isFinite(duration) && duration > 0) return Math.min(target, duration);
    return target;
  }

  function shouldCorrectDrift(currentMs, targetMs, tolerance = DRIFT_TOLERANCE_MS) {
    if (!Number.isFinite(currentMs) || !Number.isFinite(targetMs)) return false;
    return Math.abs(currentMs - targetMs) > tolerance;
  }

  function formatTime(ms) {
    const total = Math.max(0, Math.round(Number(ms) || 0) / 1000);
    const minutes = Math.floor(total / 60);
    const seconds = Math.floor(total % 60);
    return `${minutes}:${String(seconds).padStart(2, '0')}`;
  }

  function safeJsonParse(text, fallback) {
    try {
      return JSON.parse(text);
    } catch {
      return fallback;
    }
  }

  // ---------------------------------------------------------------------------
  // settings
  // ---------------------------------------------------------------------------

  function loadSettings() {
    let stored = {};
    try {
      stored = safeJsonParse(window.localStorage?.getItem(STORAGE_KEY) ?? '{}', {});
    } catch {
      stored = {};
    }
    const settings = { ...DEFAULT_SETTINGS, ...(stored && typeof stored === 'object' ? stored : {}) };
    settings.hostBase = normalizeBaseUrl(settings.hostBase, DEFAULT_PORT) || DEFAULT_SETTINGS.hostBase;
    settings.joinBase = normalizeBaseUrl(settings.joinBase, DEFAULT_PORT);
    if (!['off', 'host', 'guest'].includes(settings.mode)) settings.mode = 'off';
    settings.nodeName = String(settings.nodeName ?? '').trim().slice(0, 63);
    if (!settings.nodeName) {
      // Spotify's CEF origin is not a useful machine name, so mint one once and
      // keep it stable: the daemon uses it to tell a reconnecting host apart.
      settings.nodeName = `spotify-${Math.random().toString(36).slice(2, 6)}`;
      try {
        window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
      } catch {
        /* storage unavailable */
      }
    }
    return settings;
  }

  function saveSettings() {
    try {
      window.localStorage?.setItem(STORAGE_KEY, JSON.stringify(settings));
    } catch (error) {
      log('could not persist settings', error);
    }
  }

  function localNodeName() {
    return settings.nodeName || 'spotify-client';
  }

  const settings = loadSettings();

  // ---------------------------------------------------------------------------
  // state
  // ---------------------------------------------------------------------------

  const status = {
    phase: 'off', // off | connecting | hosting | connected | error
    detail: '',
    guests: 0,
    hostNode: null,
    sourceNode: null,
    actingAs: 'idle', // idle | source | listener
    libraryTracks: null,
    guestUrl: null,
    daemonReachable: null,
    lastError: '',
  };

  let topbarButton = null;
  let fallbackButton = null;
  let modal = null; // { content, render }
  let overlay = null;
  let presenceTimer = null;
  let presenceInterval = null;

  // Playback floor: either node may be the source; the hub echoes the accepted
  // SYNC_STATE to every client (including the sender, which confirms the claim).
  let activeSourceNode = null;
  let claimPendingUntil = 0;
  let playerGuardUntil = 0;
  let localStreamBaseCache = { base: '', at: 0, value: null };

  // ---------------------------------------------------------------------------
  // websocket client with exponential backoff
  // ---------------------------------------------------------------------------

  class SyncClient {
    /**
     * @param {{role: 'host'|'guest', onFrame: (frame: object) => void,
     *          onOpen?: () => void, onClose?: (event: {code:number, reason:string}) => void}} options
     */
    constructor({ role, onFrame, onOpen, onClose }) {
      this.role = role;
      this.onFrame = onFrame;
      this.onOpen = onOpen;
      this.onClose = onClose;
      this.url = '';
      this.socket = null;
      this.attempt = 0;
      this.reconnectTimer = null;
      this.heartbeatTimer = null;
      this.lastMessageAt = 0;
      this.manualClose = false;
      this.destroyed = false;
      // Diagnostics surfaced through the presence beacon, so "it dropped again"
      // becomes a number in /health instead of a mystery.
      this.reconnects = 0;
      this.lastClose = null;
    }

    connect(url) {
      if (this.destroyed) return;
      this.url = url;
      this.manualClose = false;
      this.#open();
    }

    #open() {
      this.#teardownSocket();
      if (!this.url) return;
      let socket;
      try {
        socket = new WebSocket(this.url);
      } catch (error) {
        this.#fail(error);
        return;
      }
      this.socket = socket;
      setPhase('connecting');

      socket.onopen = () => {
        this.attempt = 0;
        this.lastMessageAt = Date.now();
        this.#send({ type: 'HELLO', payload: { role: this.role, nodeName: localNodeName(), clientVersion: VERSION } });
        this.#startHeartbeat();
        this.onOpen?.();
      };

      socket.onmessage = (event) => {
        this.lastMessageAt = Date.now();
        const frame = safeJsonParse(typeof event.data === 'string' ? event.data : '', null);
        if (!frame || typeof frame.type !== 'string') return;
        if (frame.type === 'PONG') return;
        if (frame.type === 'ERROR') {
          const message = frame.payload?.message ?? 'protocol error';
          status.lastError = message;
          log('server error:', frame.payload);
          notify(`Local Sync: ${message}`, true);
          return;
        }
        this.onFrame(frame);
      };

      socket.onclose = (event) => {
        this.#stopHeartbeat();
        const info = { code: event?.code ?? 0, reason: event?.reason ?? '' };
        this.lastClose = { ...info, at: Date.now() };
        this.reconnects += 1;
        this.onClose?.(info);
        if (!this.manualClose && !this.destroyed) this.#scheduleReconnect();
      };

      socket.onerror = () => {
        // onclose always follows; keep this quiet to avoid duplicate notices.
      };
    }

    #fail(error) {
      const hint = insecureWebSocketHint(this.url);
      if (hint) {
        // Retrying can never succeed: the browser rejects the scheme itself.
        status.lastError = hint;
        setPhase('error', hint);
        if (!this.warnedInsecure) {
          this.warnedInsecure = true;
          notify(`Local Sync: ${hint}`, true, 9000);
          log('insecure websocket blocked', this.url);
        }
        return;
      }
      status.lastError = String(error?.message ?? error);
      log('websocket failure', error);
      if (!this.manualClose && !this.destroyed) this.#scheduleReconnect();
    }

    /** Send a frame if the socket is open. */
    send(frame) {
      return this.#send(frame);
    }

    #send(frame) {
      if (this.socket?.readyState !== WebSocket.OPEN) return false;
      try {
        this.socket.send(JSON.stringify(frame));
        return true;
      } catch (error) {
        log('send failed', error);
        return false;
      }
    }

    #scheduleReconnect() {
      if (this.reconnectTimer || this.destroyed) return;
      // Give up instead of retrying forever: a listener should never sit in a
      // "connecting…" loop they did not ask for.
      if (this.attempt >= MAX_RECONNECT_ATTEMPTS) {
        this.destroyed = true;
        const guest = this.role === 'guest';
        setPhase('error', guest ? 'host unreachable' : 'daemon unreachable');
        if (guest) {
          settings.mode = 'off';
          saveSettings();
        }
        notify(guest
          ? 'Could not reach the host — press Join to try again'
          : 'Lost the helper daemon — is the app running?', true, 7000);
        modal?.render();
        return;
      }
      const delay = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt) + Math.random() * 250;
      this.attempt = Math.min(this.attempt + 1, 8);
      setPhase('connecting', this.attempt > 1 ? `retrying (${this.attempt})` : 'connecting…');
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.manualClose && !this.destroyed) this.#open();
      }, delay);
    }

    #startHeartbeat() {
      this.#stopHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.socket?.readyState !== WebSocket.OPEN) return;
        if (Date.now() - this.lastMessageAt > SILENCE_TIMEOUT_MS) {
          log('heartbeat timed out, dropping socket');
          try {
            this.socket.close();
          } catch {
            /* ignore */
          }
          return;
        }
        this.#send({ type: 'PING', timestamp: Date.now() });
      }, HEARTBEAT_MS);
    }

    #stopHeartbeat() {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    #teardownSocket() {
      if (!this.socket) return;
      const socket = this.socket;
      this.socket = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }

    disconnect({ announce = true } = {}) {
      this.manualClose = true;
      if (announce && this.role === 'host') this.#send({ type: 'SESSION_END', payload: {} });
      if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.#stopHeartbeat();
      this.#teardownSocket();
      setPhase('off');
    }

    destroy() {
      this.destroyed = true;
      this.disconnect({ announce: false });
    }
  }

  // ---------------------------------------------------------------------------
  // status rendering (topbar + overlay + open modal)
  // ---------------------------------------------------------------------------

  const PHASE_META = {
    off: { label: 'Disconnected', color: '#a7a7a7' },
    connecting: { label: 'Connecting…', color: '#f5c542' },
    hosting: { label: 'Hosting', color: '#1ed760' },
    connected: { label: 'Connected', color: '#57b6ff' },
    error: { label: 'Error', color: '#f57373' },
  };

  function setPhase(phase, detail = '') {
    status.phase = phase;
    status.detail = detail;
    renderTopbar();
    renderOverlay();
    modal?.render();
  }

  function statusText() {
    const meta = PHASE_META[status.phase] ?? PHASE_META.off;
    if (status.phase === 'hosting') {
      return status.guests > 0
        ? `Hosting · ${status.guests} guest${status.guests === 1 ? '' : 's'}`
        : 'Hosting · waiting for guests';
    }
    if (status.phase === 'connected' && status.hostNode) return `Connected to ${status.hostNode}`;
    return status.detail ? `${meta.label} · ${status.detail}` : meta.label;
  }

  function renderTopbar() {
    const meta = PHASE_META[status.phase] ?? PHASE_META.off;
    if (topbarButton) {
      try {
        // Spicetify's Topbar.Button keeps a real <button> at .button; colour and
        // labelling must go there (the outer .element is only a wrapper div).
        const target = topbarButton.button ?? topbarButton.element;
        if (target?.style) target.style.color = meta.color;
        target?.setAttribute?.('aria-label', `Tailscale Local Sync — ${statusText()}`);
        topbarButton.tippy?.setContent?.(`Tailscale Local Sync — ${statusText()}`);
      } catch (error) {
        log('topbar render failed', error);
      }
    }
    if (fallbackButton) {
      fallbackButton.style.borderColor = meta.color;
      fallbackButton.style.color = meta.color;
      fallbackButton.title = `Tailscale Local Sync — ${statusText()}`;
    }
  }

  // ---------------------------------------------------------------------------
  // host engine
  // ---------------------------------------------------------------------------

  function ownClient() {
    return hostEngine.client ?? guestEngine.client;
  }

  function isSource() {
    return Boolean(activeSourceNode) && activeSourceNode === localNodeName();
  }

  function isListening() {
    return Boolean(activeSourceNode) && !isSource();
  }

  function setActingRole() {
    const acting = isSource() ? 'source' : (isListening() ? 'listener' : 'idle');
    const changed = status.actingAs !== acting || status.sourceNode !== activeSourceNode;
    status.actingAs = acting;
    status.sourceNode = activeSourceNode;
    if (changed) {
      renderTopbar();
      modal?.render();
      announcePresence('state');
    }
  }

  function guardPlayerCalls() {
    playerGuardUntil = Date.now() + PLAYER_GUARD_MS;
  }

  function playerIsGuarded() {
    return Date.now() < playerGuardUntil;
  }

  /** HTTPS origin this PC's daemon is served on (guestUrl), cached briefly. */
  async function resolveLocalStreamBase(force = false) {
    const base = normalizeBaseUrl(settings.hostBase, DEFAULT_PORT);
    if (!base) return null;
    const now = Date.now();
    if (!force && localStreamBaseCache.base === base && now - localStreamBaseCache.at < STREAM_BASE_TTL_MS) {
      return localStreamBaseCache.value;
    }
    let value = null;
    try {
      const response = await fetch(`${base}/health`, { cache: 'no-store' });
      if (response.ok) {
        const body = await response.json();
        if (body?.service === 'tailscale-local-sync' && typeof body.guestUrl === 'string') {
          value = normalizeBaseUrl(body.guestUrl, DEFAULT_PORT) || null;
        }
      }
    } catch {
      /* daemon may be down or remote (a listener-only install) */
    }
    localStreamBaseCache = { base, at: now, value };
    return value;
  }

  const hostEngine = {
    client: null,
    timer: null,
    lastSentAt: 0,
    lastUri: null,
    lastPosition: 0,
    resolveCache: new Map(),
    missNotified: new Set(),
    sending: false,
    pending: null,
    attached: false,
  };

  function playerItem() {
    try {
      return window.Spicetify?.Player?.data?.item ?? null;
    } catch {
      return null;
    }
  }

  function playerPlaying() {
    try {
      return Boolean(window.Spicetify?.Player?.isPlaying?.());
    } catch {
      return false;
    }
  }

  function playerProgress() {
    try {
      const value = window.Spicetify.Player.getProgress();
      return Number.isFinite(value) ? value : 0;
    } catch {
      return 0;
    }
  }

  /** Extract now-playing metadata across Spotify versions. */
  function metadataFromItem(item) {
    if (!item) return { title: '', artist: '', album: '', durationMs: null, imageUrl: null };
    const meta = item.metadata ?? {};
    const artists = Array.isArray(item.artists) && item.artists.length
      ? item.artists.map((artist) => artist?.name).filter(Boolean).join(', ')
      : '';
    const images = item.album?.images ?? item.images ?? [];
    const duration = Number(meta.duration) || Number(item.duration?.milliseconds) || 0;
    return {
      title: String(meta.title || item.name || '').trim(),
      artist: String(meta.artist_name || artists || item.artist || '').trim(),
      album: String(meta.album_title || item.album?.name || '').trim(),
      durationMs: duration > 0 ? duration : null,
      imageUrl: meta.image_url || images[0]?.url || null,
    };
  }

  /**
   * Ports worth probing when the configured daemon address does not answer: the
   * daemon falls back to the next free port when one is taken, and its default
   * moved away from 8080.
   * @param {string} baseUrl
   * @returns {number[]}
   */
  function candidatePorts(baseUrl) {
    const ports = [];
    const push = (value) => {
      if (Number.isInteger(value) && value > 0 && value < 65536 && !ports.includes(value)) ports.push(value);
    };
    try {
      const url = new URL(baseUrl);
      const configured = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
      push(configured);
      for (let offset = 1; offset <= 10; offset += 1) push(configured + offset);
    } catch {
      /* fall through to the defaults */
    }
    for (let offset = 0; offset <= 10; offset += 1) push(DEFAULT_PORT + offset);
    return ports;
  }

  /** @returns {Promise<boolean>} whether a Local Sync daemon answers on that base */
  async function daemonAnswers(baseUrl) {
    try {
      const options = { cache: 'no-store' };
      // Not every CEF build exposes AbortSignal; a missing timeout must not make
      // a healthy daemon look dead.
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(1500);
      }
      const response = await fetch(`${baseUrl}/health`, options);
      if (!response.ok) return false;
      const body = await response.json();
      return body?.service === 'tailscale-local-sync';
    } catch {
      return false;
    }
  }

  /**
   * The saved daemon address can go stale (the daemon may have fallen back to the
   * next free port). Probe nearby ports on loopback and adopt the one that
   * answers, so the host does not have to guess a port number.
   * @returns {Promise<string>}
   */
  async function resolveDaemonBase() {
    const configured = normalizeBaseUrl(settings.hostBase, DEFAULT_PORT);
    if (!configured) return '';
    if (await daemonAnswers(configured)) return configured;

    let hostname;
    try {
      hostname = new URL(configured).hostname;
    } catch {
      return configured;
    }
    const isLoopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname);
    // Never scan a remote machine — only the daemon on this PC.
    if (!isLoopback) return configured;

    for (const port of candidatePorts(configured)) {
      const candidate = `http://${hostname}:${port}`;
      if (candidate === configured) continue;
      if (await daemonAnswers(candidate)) {
        settings.hostBase = candidate;
        saveSettings();
        notify(`Daemon found on port ${port}`);
        log('adopted daemon base', candidate);
        return candidate;
      }
    }
    return configured;
  }

  /**
   * Is the host reachable? Used before joining so a typo or a stale link shows an
   * error instead of an endless "connecting…" loop.
   * @param {string} baseUrl
   */
  async function checkHost(baseUrl) {
    const base = normalizeBaseUrl(baseUrl, DEFAULT_PORT);
    if (!base) return { reachable: false, error: 'that does not look like an address' };
    // Spotify's page is https; a plain http host can never work.
    if (base.startsWith('http://') && /^https:/i.test(String(window.location?.protocol ?? ''))) {
      const hostname = (() => {
        try {
          return new URL(base).hostname;
        } catch {
          return '';
        }
      })();
      const isLoopback = ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname);
      if (!isLoopback) {
        return { reachable: false, error: 'the link must start with https:// (Spotify blocks insecure connections)' };
      }
    }
    try {
      const options = { cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(6000);
      }
      const response = await fetch(`${base}/health`, options);
      if (!response.ok) return { reachable: false, error: `the host answered HTTP ${response.status}` };
      const body = await response.json();
      if (body?.service !== 'tailscale-local-sync') return { reachable: false, error: 'that address is not Local Sync' };
      return {
        reachable: true,
        nodeName: body.nodeName ?? 'host',
        tracks: Number(body.library?.tracks ?? 0),
        hostConnected: Boolean(body.session?.hostConnected),
      };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError';
      return { reachable: false, error: timedOut ? 'timed out — is the host online?' : (error?.message || 'unreachable') };
    }
  }

  /** Pull library size and the HTTPS guest link the daemon computed. */
  async function refreshDaemonInfo() {
    const configured = normalizeBaseUrl(settings.hostBase, DEFAULT_PORT);
    if (!configured) return;

    let base = configured;
    let body = null;
    try {
      const response = await fetch(`${base}/health`, { cache: 'no-store' });
      if (response.ok) body = await response.json();
    } catch {
      /* daemon may have moved to another port */
    }
    if (!body) {
      base = await resolveDaemonBase();
      try {
        const response = await fetch(`${base}/health`, { cache: 'no-store' });
        if (response.ok) body = await response.json();
      } catch {
        /* still down */
      }
    }

    status.daemonReachable = Boolean(body);
    if (!body) {
      modal?.render();
      return;
    }
    if (Number.isFinite(body?.library?.tracks)) status.libraryTracks = body.library.tracks;
    // `guestUrl` is the Tailscale Serve link guests should join with.
    status.guestUrl = typeof body?.guestUrl === 'string' ? body.guestUrl : null;
    modal?.render();
  }

  /** A message a host can paste to a friend, instead of a bare URL. */
  function buildInvite(url) {
    return [
      'Listen along with me:',
      '1. Open Spotify',
      '2. Press Ctrl+Shift+L (or click the cast icon in the top bar)',
      '3. Paste this into "Join a host" and click Join:',
      url,
    ].join('\n');
  }

  function copyToClipboard(value) {
    try {
      const clipboard = window.navigator?.clipboard;
      if (clipboard?.writeText) {
        clipboard.writeText(value).then(
          () => notify('Guest link copied'),
          () => notify('Could not copy the link', true),
        );
        return;
      }
    } catch {
      /* fall through */
    }
    notify('Clipboard is unavailable in this build', true);
  }

  /**
   * Resolve a local URI to the daemon's full record (id + parsed title/artist/
   * album/duration). The daemon read the actual file, so its duration is
   * authoritative — Spotify's local metadata often has none.
   * @returns {Promise<{id: string, title: string, artist: string, album: string, durationMs: number|null}|null>}
   */
  async function resolveLocalTrack(uri) {
    if (!uri) return null;
    const cached = hostEngine.resolveCache.get(uri);
    // Successful lookups are cached for the session; misses expire so a file
    // added to the library is picked up without restarting Spotify.
    if (cached && (cached.value || Date.now() - cached.at < NEGATIVE_RESOLVE_TTL_MS)) return cached.value;
    const base = settings.hostBase;
    if (!base) return null;
    try {
      if (hostEngine.resolveCache.size > 500) hostEngine.resolveCache.clear();
      const response = await fetch(`${base}/resolve?uri=${encodeURIComponent(uri)}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`daemon responded ${response.status}`);
      const body = await response.json();
      const track = body?.matched ? body.track : null;
      const value = track
        ? {
            id: track.id,
            title: track.title ?? '',
            artist: track.artist ?? '',
            album: track.album ?? '',
            durationMs: Number.isFinite(track.durationMs) && track.durationMs > 0 ? track.durationMs : null,
          }
        : null;
      hostEngine.resolveCache.set(uri, { value, at: Date.now() });
      if (!value && !hostEngine.missNotified.has(uri)) {
        hostEngine.missNotified.add(uri);
        if (hostEngine.missNotified.size > 200) hostEngine.missNotified.clear();
        const parsed = parseLocalUri(uri);
        notify(
          `Not in the daemon's library: ${parsed?.artist ? `${parsed.artist} — ` : ''}${parsed?.title || 'this track'}. Check "musicDirs" in config.json.`,
          true,
          5000,
        );
      }
      return value;
    } catch (error) {
      log('resolve failed', error);
      return null;
    }
  }

  async function buildHostPayload() {
    const item = playerItem();
    if (!item?.uri) return null;
    const uri = String(item.uri);
    const trackType = classifyUri(uri);
    const metadata = metadataFromItem(item);
    let localTrackId = null;

    if (trackType === 'local') {
      const parsed = parseLocalUri(uri);
      const resolved = await resolveLocalTrack(uri);
      localTrackId = resolved?.id ?? null;
      if (resolved) {
        metadata.title = metadata.title || resolved.title || '';
        metadata.artist = metadata.artist || resolved.artist || '';
        metadata.album = metadata.album || resolved.album || '';
        // The daemon parsed the file itself, so trust its duration over the URI.
        if (resolved.durationMs) metadata.durationMs = resolved.durationMs;
      }
      if (parsed) {
        // Fall back to the URI's own fields when Spotify and the daemon both miss.
        metadata.title = metadata.title || parsed.title;
        metadata.artist = metadata.artist || parsed.artist;
        metadata.album = metadata.album || parsed.album;
        if (!metadata.durationMs && parsed.durationMs) metadata.durationMs = parsed.durationMs;
      }
    }

    return {
      sourceNode: localNodeName(),
      isPlaying: playerPlaying(),
      positionMs: Math.max(0, Math.round(playerProgress())),
      trackType,
      spotifyUri: uri,
      localTrackId,
      streamBase: trackType === 'local' ? await resolveLocalStreamBase() : null,
      metadata,
    };
  }

  async function sendState(event = 'PROGRESS') {
    const client = ownClient();
    if (!client) return false;
    if (!isSource() && !TAKEOVER_EVENTS.has(event)) return false;
    if (hostEngine.sending) {
      hostEngine.pending = event;
      return false;
    }
    hostEngine.sending = true;
    try {
      const payload = await buildHostPayload();
      if (!payload) return false;
      payload.event = event;
      const sourceAtSend = activeSourceNode;
      if (sourceAtSend !== localNodeName() && !TAKEOVER_EVENTS.has(event)) return false;
      const sent = client.send({ type: 'SYNC_STATE', timestamp: Date.now(), payload });
      if (!sent) return false;
      hostEngine.lastSentAt = Date.now();
      hostEngine.lastUri = payload.spotifyUri;
      hostEngine.lastPosition = payload.positionMs;
      if (TAKEOVER_EVENTS.has(event) && activeSourceNode !== localNodeName()) {
        activeSourceNode = localNodeName();
        claimPendingUntil = Date.now() + CLAIM_PENDING_MS;
        teardownLocalAudio();
        hideOverlay();
        setActingRole();
      }
      return true;
    } catch (error) {
      log('sendState failed', error);
      return false;
    } finally {
      hostEngine.sending = false;
      const pending = hostEngine.pending;
      hostEngine.pending = null;
      if (pending) sendState(pending);
    }
  }

  /**
   * A listener's user pressed play (or picked a track/seeked). Claim the floor
   * before sending so any in-flight frames from the previous source are ignored.
   */
  function claimFloor(event) {
    if (!ownClient()) return false;
    if (!TAKEOVER_EVENTS.has(event)) return false;
    if (!isSource()) {
      activeSourceNode = localNodeName();
      claimPendingUntil = Date.now() + CLAIM_PENDING_MS;
      teardownLocalAudio();
      hideOverlay();
      setActingRole();
    }
    return sendState(event);
  }

  function handleIncomingSyncState(frame) {
    const payload = frame?.payload;
    if (!payload || typeof payload !== 'object') return;
    const sourceNode = typeof payload.sourceNode === 'string' && payload.sourceNode ? payload.sourceNode : null;
    if (sourceNode && sourceNode === localNodeName()) {
      activeSourceNode = localNodeName();
      claimPendingUntil = 0;
      setActingRole();
      return;
    }
    // We just claimed the floor locally; the hub will confirm it when it
    // processes our transport event. Ignore the previous source's in-flight frames.
    if (isSource() && Date.now() < claimPendingUntil) return;
    if (sourceNode) activeSourceNode = sourceNode;
    status.hostNode = sourceNode || status.hostNode;
    setActingRole();
    handleGuestState(frame);
  }

  /** Detect an unexpected jump (user scrubbed) and treat it as a seek. */
  function hostTick() {
    if (!isSource() || !ownClient()) return;
    const item = playerItem();
    if (!item?.uri) return;
    if (String(item.uri) !== hostEngine.lastUri) {
      sendState('TRACK_CHANGE');
      return;
    }
    const position = playerProgress();
    const playing = playerPlaying();
    const expected = hostEngine.lastPosition + (playing ? Date.now() - hostEngine.lastSentAt : 0);
    if (playing && shouldCorrectDrift(position, expected, SEEK_DETECT_MS)) {
      sendState('SEEK');
      return;
    }
    if (Date.now() - hostEngine.lastSentAt >= HOST_TICK_MS - 50) sendState('PROGRESS');
  }

  function hostAttachListeners() {
    const player = window.Spicetify?.Player;
    if (!player?.addEventListener || hostEngine.attached) return;
    hostEngine.attached = true;
    player.addEventListener('songchange', () => {
      if (isSource()) sendState('TRACK_CHANGE');
      else if (!playerIsGuarded() && playerItem()?.uri) claimFloor('TRACK_CHANGE');
    });
    player.addEventListener('onplaypause', () => {
      if (isSource()) {
        sendState(playerPlaying() ? 'PLAY' : 'PAUSE');
        return;
      }
      if (playerIsGuarded()) return;
      if (playerPlaying()) claimFloor('PLAY');
    });
    player.addEventListener('onprogress', () => {
      if (!isSource()) return;
      if (Date.now() - hostEngine.lastSentAt >= HOST_TICK_MS) sendState('PROGRESS');
    });
  }

  async function startHosting() {
    const base = await resolveDaemonBase();
    if (!base) {
      notify('Daemon address looks invalid', true);
      return;
    }
    // Hosting is impossible without the helper: say so instead of retrying forever.
    if (!(await daemonAnswers(base))) {
      status.lastError =
        'No Local Sync daemon is running on this PC. Start the app (Desktop shortcut or Start Local Sync.cmd), then press Start hosting again.';
      setPhase('error', 'no daemon on this PC');
      notify('No Local Sync daemon on this PC — start the app first', true, 9000);
      return;
    }
    settings.hostBase = base;
    stopGuest({ silent: true });
    settings.mode = 'host';
    saveSettings();

    hostEngine.client?.destroy();
    hostEngine.client = new SyncClient({
      role: 'host',
      onOpen: () => {
        activeSourceNode = localNodeName();
        claimPendingUntil = 0;
        setActingRole();
        setPhase('hosting');
        notify('Hosting your local library');
        refreshDaemonInfo();
        sendState('TRACK_CHANGE');
      },
      onClose: ({ code, reason }) => {
        if (settings.mode !== 'host') return;
        activeSourceNode = null;
        claimPendingUntil = 0;
        setActingRole();
        teardownLocalAudio();
        hideOverlay();
        if (code === 4003) {
          setPhase('error', 'another host is connected');
          notify('Another machine is already hosting', true);
          return;
        }
        if (code === 4002) {
          setPhase('error', 'replaced by a newer connection');
          return;
        }
        setPhase('connecting', reason || 'daemon not reachable');
      },
      onFrame: (frame) => {
        if (frame.type === 'WELCOME') {
          status.libraryTracks = frame.payload?.libraryCount ?? null;
          // The daemon reports guests already listening, including any that
          // joined before this host connected.
          if (frame.payload?.role === 'host') status.guests = frame.payload?.guests ?? 0;
          modal?.render();
          return;
        }
        if (frame.type === 'GUEST_JOINED') {
          status.guests = frame.payload?.guests ?? 0;
          notify(`Guest joined: ${frame.payload?.nodeName ?? 'unknown'}`);
          if (isSource()) {
            setPhase('hosting');
            sendState('TRACK_CHANGE');
          }
          return;
        }
        if (frame.type === 'GUEST_LEFT') {
          status.guests = frame.payload?.guests ?? 0;
          if (isListening() && frame.payload?.nodeName === activeSourceNode) {
            activeSourceNode = null;
            setActingRole();
            teardownLocalAudio();
            hideOverlay();
          }
          setPhase('hosting');
          return;
        }
        if (frame.type === 'REQUEST_STATE') {
          if (isSource()) sendState('TRACK_CHANGE');
          return;
        }
        // Guest-sourced sessions answer late joiners in joinSession's handler.
        if (frame.type === 'SYNC_STATE') {
          handleIncomingSyncState(frame);
        }
      },
    });
    // Set the phase first: a synchronous WebSocket failure (e.g. mixed content)
    // must not be overwritten by a later "connecting" update.
    setPhase('connecting', 'starting host session');
    hostEngine.client.connect(wsUrlFor(base));
    hostAttachListeners();
    ensureSourceTimer();
  }

  function stopHosting({ silent = false } = {}) {
    hostEngine.client?.destroy();
    hostEngine.client = null;
    hostEngine.lastUri = null;
    hostEngine.lastSentAt = 0;
    activeSourceNode = null;
    claimPendingUntil = 0;
    setActingRole();
    teardownLocalAudio();
    hideOverlay();
    settings.mode = 'off';
    saveSettings();
    if (!silent) {
      setPhase('off');
      notify('Stopped hosting');
    }
  }

  // ---------------------------------------------------------------------------
  // guest engine
  // ---------------------------------------------------------------------------

  const guestEngine = {
    client: null,
    tickTimer: null,
    audio: null,
    lastState: null,
    lastStateAt: 0,
    currentLocalId: null,
    streamBase: null,
    nativePausedByUs: false,
    needsGesture: false,
    buffering: false,
    durationMs: null,
    missedUri: null,
  };

  function ensureSourceTimer() {
    if (!hostEngine.timer) hostEngine.timer = setInterval(hostTick, HOST_TICK_MS);
  }

  function ensureGuestTimer() {
    if (!guestEngine.tickTimer) guestEngine.tickTimer = setInterval(guestTick, GUEST_TICK_MS);
  }

  function ensureAudioElement() {
    if (guestEngine.audio) return guestEngine.audio;
    const audio = document.createElement('audio');
    audio.id = 'tls-audio';
    audio.preload = 'auto';
    audio.style.display = 'none';
    audio.volume = clamp(Number(window.Spicetify?.Player?.getVolume?.() ?? 1) || 1, 0, 1);

    audio.addEventListener('waiting', () => {
      guestEngine.buffering = true;
      renderOverlay();
    });
    // The stream itself knows its length; use it when the host did not send one.
    const learnDuration = () => {
      const seconds = Number(audio.duration);
      if (!Number.isFinite(seconds) || seconds <= 0) return;
      guestEngine.durationMs = Math.round(seconds * 1000);
      if (guestEngine.lastState) {
        updateOverlayProgress(
          (guestEngine.audio?.currentTime ?? 0) * 1000,
          computeTargetPosition(guestEngine.lastState, guestEngine.lastStateAt),
        );
      }
    };
    audio.addEventListener('durationchange', learnDuration);
    audio.addEventListener('loadedmetadata', learnDuration);
    audio.addEventListener('playing', () => {
      guestEngine.buffering = false;
      renderOverlay();
    });
    audio.addEventListener('error', () => {
      const code = audio.error?.code;
      guestEngine.buffering = false;
      if (code) notify(`Could not stream the host file (media error ${code})`, true);
      renderOverlay();
    });
    audio.addEventListener('ended', () => {
      // The host will send the next state; nothing to do here but settle the UI.
      guestEngine.buffering = false;
      renderOverlay();
    });

    (document.body ?? document.documentElement).appendChild(audio);
    guestEngine.audio = audio;
    return audio;
  }

  function attemptPlay(audio) {
    let promise;
    try {
      promise = audio.play();
    } catch (error) {
      notify(`Audio playback blocked: ${error.message}`, true);
      return;
    }
    if (promise?.catch) {
      promise.catch((error) => {
        if (error?.name === 'NotAllowedError') {
          guestEngine.needsGesture = true;
          renderOverlay();
          notify('Click "Start audio" on the overlay to allow playback', false, 5000);
          return;
        }
        notify(`Audio playback failed: ${error?.message ?? error}`, true);
      });
    }
  }

  function pauseNativePlayer() {
    try {
      if (window.Spicetify?.Player?.isPlaying?.()) {
        window.Spicetify.Player.pause();
        guestEngine.nativePausedByUs = true;
      }
    } catch (error) {
      log('pause native failed', error);
    }
  }

  function teardownLocalAudio() {
    const audio = guestEngine.audio;
    guestEngine.currentLocalId = null;
    guestEngine.buffering = false;
    guestEngine.needsGesture = false;
    if (!audio) return;
    try {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    } catch {
      /* ignore */
    }
  }

  async function applyCatalogState(payload, receivedAt) {
    teardownLocalAudio();
    const player = window.Spicetify?.Player;
    if (!player) return;
    const current = playerItem()?.uri ?? null;
    if (current !== payload.spotifyUri) {
      try {
        guardPlayerCalls();
        await player.playUri(payload.spotifyUri);
        guardPlayerCalls();
      } catch (error) {
        notify(`Could not start "${payload.metadata?.title || 'track'}"`, true);
        log('playUri failed', error);
      }
    }
    const target = computeTargetPosition(payload, receivedAt);
    const progress = playerProgress();
    if (shouldCorrectDrift(progress, target)) {
      try {
        player.seek(target);
      } catch (error) {
        log('seek failed', error);
      }
    }
    try {
      if (payload.isPlaying && !player.isPlaying()) {
        guardPlayerCalls();
        player.play();
      }
      if (!payload.isPlaying && player.isPlaying()) player.pause();
    } catch (error) {
      log('play/pause failed', error);
    }
  }

  function loadLocalTrack(payload, receivedAt) {
    const audio = ensureAudioElement();
    const base = normalizeBaseUrl(payload.streamBase || settings.joinBase, DEFAULT_PORT);
    guestEngine.streamBase = base;
    const trackId = payload.localTrackId;
    guestEngine.currentLocalId = trackId;
    guestEngine.needsGesture = false;
    // A new file: forget the previous stream's duration until this one loads.
    if (!payload.metadata?.durationMs) guestEngine.durationMs = null;
    pauseNativePlayer();

    const targetAtLoad = computeTargetPosition(payload, receivedAt);
    audio.pause();
    audio.src = `${base}/stream/${encodeURIComponent(trackId)}`;
    try {
      audio.currentTime = 0;
    } catch {
      /* ignore */
    }
    audio.load();

    const onReady = () => {
      audio.removeEventListener('canplay', onReady);
      // A newer track may have replaced this one while it was loading.
      if (guestEngine.currentLocalId !== trackId) return;
      const target = computeTargetPosition(payload, receivedAt);
      try {
        audio.currentTime = Math.max(0, (target || targetAtLoad) / 1000);
      } catch {
        /* ignore */
      }
      audio.volume = clamp(Number(window.Spicetify?.Player?.getVolume?.() ?? 1) || 1, 0, 1);
      if (payload.isPlaying) attemptPlay(audio);
      else audio.pause();
    };
    audio.addEventListener('canplay', onReady, { once: true });
    renderOverlay();
  }

  function syncLocalAudio(payload, receivedAt) {
    const audio = guestEngine.audio;
    if (!audio) return;
    const target = computeTargetPosition(payload, receivedAt);
    const current = (audio.currentTime ?? 0) * 1000;

    if (payload.isPlaying) {
      if (audio.paused && !guestEngine.needsGesture) attemptPlay(audio);
      if (shouldCorrectDrift(current, target)) {
        try {
          audio.currentTime = Math.max(0, target / 1000);
        } catch {
          /* ignore */
        }
      }
    } else if (!audio.paused) {
      audio.pause();
      if (shouldCorrectDrift(current, target)) audio.currentTime = Math.max(0, target / 1000);
    } else if (shouldCorrectDrift(current, target)) {
      audio.currentTime = Math.max(0, target / 1000);
    }

    const volume = Number(window.Spicetify?.Player?.getVolume?.() ?? 1);
    if (Number.isFinite(volume)) audio.volume = clamp(volume, 0, 1);
  }

  function handleGuestState(frame) {
    const payload = frame?.payload;
    if (!payload || typeof payload !== 'object') return;
    const receivedAt = Date.now();
    guestEngine.lastState = payload;
    guestEngine.lastStateAt = receivedAt;

    if (payload.trackType === 'catalog') {
      applyCatalogState(payload, receivedAt).catch((error) => log('catalog sync failed', error));
      renderOverlay();
      return;
    }

    if (!payload.localTrackId) {
      teardownLocalAudio();
      pauseNativePlayer();
      guestEngine.needsGesture = false;
      renderOverlay();
      // Only complain once per track: state frames arrive every second.
      if (guestEngine.missedUri !== payload.spotifyUri) {
        guestEngine.missedUri = payload.spotifyUri;
        notify('The host is playing a local file that is not in its library', true, 5000);
      }
      return;
    }
    guestEngine.missedUri = null;

    if (guestEngine.currentLocalId !== payload.localTrackId) loadLocalTrack(payload, receivedAt);
    else syncLocalAudio(payload, receivedAt);
    renderOverlay();
  }

  /** Periodic drift correction and native-player guard. */
  function guestTick() {
    if (!isListening()) return;
    const payload = guestEngine.lastState;
    if (!payload || payload.trackType !== 'local' || !guestEngine.currentLocalId) return;
    const audio = guestEngine.audio;
    if (!audio) return;

    // Spotify must stay silent while we stream the host's file.
    try {
      if (window.Spicetify?.Player?.isPlaying?.()) pauseNativePlayer();
    } catch {
      /* ignore */
    }

    const target = computeTargetPosition(payload, guestEngine.lastStateAt);
    const current = (audio.currentTime ?? 0) * 1000;
    if (payload.isPlaying) {
      if (audio.paused && !guestEngine.needsGesture) attemptPlay(audio);
      if (shouldCorrectDrift(current, target)) {
        try {
          audio.currentTime = Math.max(0, target / 1000);
        } catch {
          /* ignore */
        }
      }
    } else if (!audio.paused) {
      audio.pause();
    }
    updateOverlayProgress(current, target);
  }

  async function joinSession(rawInput) {
    const base = normalizeBaseUrl(rawInput, DEFAULT_PORT);
    if (!base) {
      notify('Enter a host address like my-desktop:8080', true);
      return;
    }
    settings.joinBase = base;
    stopHosting({ silent: true });
    settings.mode = 'guest';
    saveSettings();

    guestEngine.client?.destroy();
    guestEngine.client = new SyncClient({
      role: 'guest',
      onOpen: () => {
        setPhase('connecting', 'waiting for the host');
      },
      onClose: ({ reason }) => {
        if (settings.mode !== 'guest') return;
        setPhase('connecting', reason || 'connection lost');
        activeSourceNode = null;
        claimPendingUntil = 0;
        setActingRole();
        teardownLocalAudio();
        renderOverlay();
      },
      onFrame: (frame) => {
        switch (frame.type) {
          case 'WELCOME':
            status.libraryTracks = frame.payload?.libraryCount ?? null;
            status.guests = 0;
            modal?.render();
            break;
          case 'HOST_STATE':
            if (frame.payload?.connected) {
              status.hostNode = frame.payload?.nodeName ?? null;
              setPhase('connected');
              notify(`Connected to ${status.hostNode ?? 'host'}`);
            } else {
              setPhase('connecting', 'waiting for the host');
            }
            break;
          case 'SYNC_STATE':
            if (status.phase !== 'connected') {
              status.hostNode = frame.payload?.sourceNode ?? status.hostNode;
              setPhase('connected');
            }
            handleIncomingSyncState(frame);
            break;
          case 'REQUEST_STATE':
            if (isSource()) sendState('TRACK_CHANGE');
            break;
          case 'SESSION_END':
            teardownLocalAudio();
            hideOverlay();
            status.hostNode = null;
            // The session is over: stop retrying. Reconnecting is the user's
            // decision, so they cannot be dragged back in when the host returns.
            stopGuest({ silent: true });
            setPhase('off', 'the host ended the session');
            notify('The host ended the session — press Join to reconnect', false, 6000);
            modal?.render();
            break;
          default:
            break;
        }
      },
    });
    // Set the phase before connecting so a synchronous failure is not hidden.
    setPhase('connecting', 'joining…');
    hostAttachListeners();
    ensureSourceTimer();
    ensureGuestTimer();
    guestEngine.client.connect(wsUrlFor(base));
  }

  /** After a session ends, stop claiming "connected" but keep reconnecting. */
  function notYetJoined() {
    status.phase = 'connecting';
    status.detail = 'host offline';
    renderTopbar();
    modal?.render();
  }

  function stopGuest({ silent = false } = {}) {
    guestEngine.client?.destroy();
    guestEngine.client = null;
    guestEngine.lastState = null;
    guestEngine.lastStateAt = 0;
    guestEngine.missedUri = null;
    guestEngine.streamBase = null;
    activeSourceNode = null;
    claimPendingUntil = 0;
    setActingRole();
    teardownLocalAudio();
    hideOverlay();
    settings.mode = 'off';
    saveSettings();
    if (!silent) {
      setPhase('off');
      notify('Left the session');
    }
  }

  function disconnectAll({ silent = false } = {}) {
    if (settings.mode === 'host' || hostEngine.client) {
      stopHosting({ silent });
      return;
    }
    if (settings.mode === 'guest' || guestEngine.client) {
      stopGuest({ silent });
      return;
    }
    settings.mode = 'off';
    saveSettings();
    setPhase('off');
  }

  // ---------------------------------------------------------------------------
  // overlay (now playing for local streams)
  // ---------------------------------------------------------------------------

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      #${OVERLAY_ID} {
        position: fixed; right: 20px; bottom: 92px; z-index: 9000; width: 320px;
        background: rgba(24,24,24,.96); border: 1px solid rgba(255,255,255,.12);
        border-radius: 12px; box-shadow: 0 12px 32px rgba(0,0,0,.55);
        color: #fff; font: 13px/1.45 "SpotifyMixUI", system-ui, sans-serif;
        overflow: hidden; backdrop-filter: blur(12px);
      }
      #${OVERLAY_ID} .tls-ov-head { display: flex; gap: 10px; padding: 12px; align-items: center; }
      #${OVERLAY_ID} .tls-ov-art { width: 52px; height: 52px; border-radius: 6px; object-fit: cover; flex: 0 0 auto; background: #333; }
      #${OVERLAY_ID} .tls-ov-meta { min-width: 0; flex: 1; }
      #${OVERLAY_ID} .tls-ov-title { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #${OVERLAY_ID} .tls-ov-sub { color: #b3b3b3; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      #${OVERLAY_ID} .tls-badge {
        font-size: 9px; letter-spacing: .08em; text-transform: uppercase; font-weight: 800;
        color: #121212; background: #1ed760; border-radius: 4px; padding: 1px 5px; margin-top: 4px;
        display: inline-block;
      }
      #${OVERLAY_ID} .tls-ov-bar { height: 3px; background: rgba(255,255,255,.16); }
      #${OVERLAY_ID} .tls-ov-fill { height: 100%; width: 0%; background: #1ed760; transition: width .25s linear; }
      #${OVERLAY_ID} .tls-ov-foot {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding: 8px 12px 10px; color: #b3b3b3; font-size: 11px;
      }
      #${OVERLAY_ID} button {
        all: unset; cursor: pointer; color: #eaeaea; padding: 3px 8px; border-radius: 6px;
        background: rgba(255,255,255,.08); font-size: 11px; font-weight: 600;
      }
      #${OVERLAY_ID} button:hover { background: rgba(255,255,255,.18); }
      #${OVERLAY_ID} button.tls-primary { background: #1ed760; color: #121212; }
      #${OVERLAY_ID} .tls-warn { padding: 0 12px 10px; color: #f5c542; font-size: 11px; }
      .${MODAL_CLASS} { display: flex; flex-direction: column; gap: 14px; color: #eaeaea; font-size: 13px; }
      .${MODAL_CLASS} h3 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .08em; color: #b3b3b3; }
      .${MODAL_CLASS} section { border: 1px solid rgba(255,255,255,.1); border-radius: 8px; padding: 12px; }
      .${MODAL_CLASS} .tls-row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .${MODAL_CLASS} input[type=text] {
        flex: 1 1 190px; min-width: 0; background: #242424; color: #fff; border: 1px solid #3d3d3d;
        border-radius: 6px; padding: 7px 9px; font: inherit;
      }
      .${MODAL_CLASS} button {
        all: unset; cursor: pointer; background: rgba(255,255,255,.1); color: #fff;
        padding: 7px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
      }
      .${MODAL_CLASS} button:hover { background: rgba(255,255,255,.2); }
      .${MODAL_CLASS} button.tls-primary { background: #1ed760; color: #121212; }
      .${MODAL_CLASS} button:disabled { opacity: .45; cursor: default; }
      .${MODAL_CLASS} .tls-status { display: flex; align-items: center; gap: 8px; font-weight: 600; }
      .${MODAL_CLASS} .tls-dot { width: 9px; height: 9px; border-radius: 50%; background: #a7a7a7; }
      .${MODAL_CLASS} .tls-hint { color: #a7a7a7; font-size: 12px; }
      .${MODAL_CLASS} code { background: #262626; padding: 1px 5px; border-radius: 4px; }
      #tls-fallback-btn {
        position: fixed; left: 16px; bottom: 92px; z-index: 8999; cursor: pointer;
        background: #121212; border: 1px solid #a7a7a7; color: #a7a7a7; border-radius: 999px;
        padding: 6px 12px; font: 700 11px "SpotifyMixUI", system-ui, sans-serif;
      }
    `;
    (document.head ?? document.documentElement).appendChild(style);
  }

  function buildOverlay() {
    let root = document.getElementById(OVERLAY_ID);
    if (root) {
      overlay = { root, title: root.querySelector('.tls-ov-title'), sub: root.querySelector('.tls-ov-sub'),
        art: root.querySelector('.tls-ov-art'), fill: root.querySelector('.tls-ov-fill'),
        time: root.querySelector('.tls-ov-time'), warn: root.querySelector('.tls-warn'),
        playBtn: root.querySelector('[data-action="audio"]'), state: root.querySelector('.tls-ov-state') };
      return;
    }
    injectStyles();
    root = document.createElement('div');
    root.id = OVERLAY_ID;
    root.style.display = 'none';
    root.innerHTML = `
      <div class="tls-ov-head">
        <img class="tls-ov-art" alt="" />
        <div class="tls-ov-meta">
          <div class="tls-ov-title">—</div>
          <div class="tls-ov-sub">—</div>
          <span class="tls-badge">local · from host</span>
        </div>
      </div>
      <div class="tls-ov-bar"><div class="tls-ov-fill"></div></div>
      <div class="tls-ov-foot">
        <span class="tls-ov-time">0:00 / 0:00</span>
        <span class="tls-ov-state"></span>
        <span style="display:flex;gap:6px">
          <button data-action="audio" class="tls-primary">Start audio</button>
          <button data-action="resync">Resync</button>
          <button data-action="leave">Disconnect</button>
        </span>
      </div>
      <div class="tls-warn"></div>
    `;
    (document.body ?? document.documentElement).appendChild(root);

    root.querySelector('[data-action="resync"]').addEventListener('click', () => {
      if (!guestEngine.lastState) return;
      const target = computeTargetPosition(guestEngine.lastState, guestEngine.lastStateAt);
      const audio = guestEngine.audio;
      if (audio) {
        try {
          audio.currentTime = Math.max(0, target / 1000);
          if (guestEngine.lastState.isPlaying) attemptPlay(audio);
        } catch {
          /* ignore */
        }
      }
      requestGuestState();
    });
    root.querySelector('[data-action="leave"]').addEventListener('click', () => disconnectAll());
    root.querySelector('[data-action="audio"]').addEventListener('click', () => {
      const audio = guestEngine.audio;
      if (!audio) return;
      guestEngine.needsGesture = false;
      attemptPlay(audio);
    });

    overlay = { root, title: root.querySelector('.tls-ov-title'), sub: root.querySelector('.tls-ov-sub'),
      art: root.querySelector('.tls-ov-art'), fill: root.querySelector('.tls-ov-fill'),
      time: root.querySelector('.tls-ov-time'), warn: root.querySelector('.tls-warn'),
      playBtn: root.querySelector('[data-action="audio"]'), state: root.querySelector('.tls-ov-state') };
  }

  function requestGuestState() {
    guestEngine.client?.send({ type: 'REQUEST_STATE' });
  }

  function renderOverlay() {
    if (!settings.showOverlay) {
      hideOverlay();
      return;
    }
    const payload = guestEngine.lastState;
    const isLocal = isListening() && payload?.trackType === 'local';
    if (!isLocal || !guestEngine.currentLocalId) {
      if (isListening() && payload?.trackType === 'local' && !payload.localTrackId) {
        // Local track missing from the host library: keep a small warning card.
        buildOverlay();
        if (!overlay) return;
        overlay.root.style.display = 'block';
        overlay.title.textContent = payload.metadata?.title || 'Local track';
        overlay.sub.textContent = payload.metadata?.artist || 'not in host library';
        overlay.warn.textContent = 'This file is not in the host daemon library.';
        overlay.playBtn.style.display = 'none';
        return;
      }
      hideOverlay();
      return;
    }

    buildOverlay();
    if (!overlay) return;
    overlay.root.style.display = 'block';
    const metadata = payload.metadata ?? {};
    overlay.title.textContent = metadata.title || 'Local track';
    overlay.sub.textContent = [metadata.artist, metadata.album].filter(Boolean).join(' · ') || 'from host';

    // Local files usually have no Spotify artwork, so fall back to the art the
    // host daemon extracted from the file's own tags.
    const streamBase = normalizeBaseUrl(payload.streamBase || guestEngine.streamBase || settings.joinBase, DEFAULT_PORT);
    const artUrl =
      metadata.imageUrl ||
      (payload.localTrackId && streamBase ? `${streamBase}/art/${encodeURIComponent(payload.localTrackId)}` : '');
    if (artUrl) {
      if (overlay.art.getAttribute('src') !== artUrl) overlay.art.src = artUrl;
      overlay.art.style.display = '';
    } else {
      overlay.art.style.display = 'none';
    }

    overlay.playBtn.style.display = guestEngine.needsGesture ? '' : 'none';
    overlay.playBtn.textContent = 'Start audio';
    overlay.warn.textContent = guestEngine.needsGesture
      ? 'Spotify blocked autoplay. Click "Start audio" once.'
      : guestEngine.buffering
        ? 'Buffering from host…'
        : '';
    overlay.state.textContent = payload.isPlaying ? '' : 'Paused';
  }

  function updateOverlayProgress(currentMs, targetMs) {
    if (!overlay?.root || overlay.root.style.display === 'none') return;
    const payload = guestEngine.lastState;
    // Host-reported duration first, then whatever the stream itself reported.
    const duration = Number(payload?.metadata?.durationMs) || Number(guestEngine.durationMs) || 0;
    const position = clamp(payload?.isPlaying ? targetMs : currentMs, 0, duration || Number.MAX_SAFE_INTEGER);
    if (overlay.fill) overlay.fill.style.width = duration > 0 ? `${(position / duration) * 100}%` : '0%';
    if (overlay.time) overlay.time.textContent = `${formatTime(position)} / ${duration ? formatTime(duration) : '--:--'}`;
  }

  function hideOverlay() {
    if (overlay?.root) overlay.root.style.display = 'none';
  }

  // ---------------------------------------------------------------------------
  // settings modal
  // ---------------------------------------------------------------------------

  function openModal() {
    if (!window.Spicetify?.PopupModal?.display) {
      notify('Spicetify PopupModal is unavailable in this build', true);
      return;
    }
    const content = document.createElement('div');
    content.className = MODAL_CLASS;
    refreshDaemonInfo();

    const render = () => {
      const meta = PHASE_META[status.phase] ?? PHASE_META.off;
      content.innerHTML = '';

      const statusRow = document.createElement('div');
      statusRow.className = 'tls-status';
      const dot = document.createElement('span');
      dot.className = 'tls-dot';
      dot.style.background = meta.color;
      const label = document.createElement('span');
      label.textContent = statusText();
      statusRow.append(dot, label);
      content.append(statusRow);

      if (status.phase === 'hosting') {
        const hint = document.createElement('div');
        hint.className = 'tls-hint';
        hint.textContent = status.guestUrl
          ? `Guests join with ${status.guestUrl}`
          : 'No HTTPS guest link yet — open the control panel at http://127.0.0.1:8080/ to set up Tailscale Serve.';
        content.append(hint);
      }

      // --- host section ----------------------------------------------------
      const hostSection = document.createElement('section');
      const hostTitle = document.createElement('h3');
      hostTitle.textContent = 'Host this machine';
      const hostHelp = document.createElement('div');
      hostHelp.className = 'tls-hint';
      hostHelp.textContent = 'Requires the helper daemon running on this PC (pnpm start).';
      hostSection.append(hostTitle, hostHelp);
      // Only nag about a missing daemon when hosting is what this machine wants
      // to do — listeners do not need one at all.
      const wantsToHost = settings.mode === 'host' || (status.phase === 'error' && /daemon/i.test(status.lastError || ''));
      if (wantsToHost && status.daemonReachable === false) {
        const warn = document.createElement('div');
        warn.className = 'tls-hint';
        warn.style.color = '#f5c542';
        warn.textContent = 'No daemon detected on this PC — start Local Sync before hosting.';
        hostSection.append(warn);
      }
      const hostRow = document.createElement('div');
      hostRow.className = 'tls-row';
      const daemonInput = document.createElement('input');
      daemonInput.type = 'text';
      daemonInput.value = settings.hostBase;
      daemonInput.placeholder = `127.0.0.1:${DEFAULT_PORT}`;
      daemonInput.addEventListener('change', () => {
        settings.hostBase = normalizeBaseUrl(daemonInput.value, DEFAULT_PORT) || settings.hostBase;
        daemonInput.value = settings.hostBase;
        saveSettings();
      });
      const testBtn = document.createElement('button');
      testBtn.textContent = 'Test daemon';
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        try {
          const response = await fetch(`${settings.hostBase}/health`, { cache: 'no-store' });
          const health = await response.json();
          status.libraryTracks = health?.library?.tracks ?? null;
          const ips = health?.tailscale?.ips ?? [];
          notify(`Daemon OK · ${status.libraryTracks ?? 0} tracks${ips.length ? ` · ${ips[0]}` : ''}`);
          if (status.phase === 'off') status.detail = `${status.libraryTracks ?? 0} tracks indexed`;
          status.lastError = '';
          renderTopbar();
          modal?.render();
        } catch (error) {
          notify(`Daemon unreachable at ${settings.hostBase}`, true);
          log('health check failed', error);
        } finally {
          testBtn.disabled = false;
        }
      });
      const hostBtn = document.createElement('button');
      hostBtn.className = 'tls-primary';
      hostBtn.textContent = status.phase === 'hosting' ? 'Stop hosting' : 'Start hosting';
      hostBtn.addEventListener('click', () => {
        if (status.phase === 'hosting') stopHosting();
        else startHosting();
      });
      hostRow.append(daemonInput, testBtn, hostBtn);
      hostSection.append(hostRow);

      // The daemon knows the Tailscale Serve URL; offer it for copying.
      if (status.guestUrl) {
        const share = document.createElement('div');
        share.className = 'tls-hint';
        share.style.display = 'flex';
        share.style.gap = '8px';
        share.style.alignItems = 'center';
        share.style.flexWrap = 'wrap';
        const label = document.createElement('span');
        label.textContent = `Guest link: ${status.guestUrl}`;
        const copyBtn = document.createElement('button');
        copyBtn.textContent = 'Copy';
        copyBtn.addEventListener('click', () => copyToClipboard(status.guestUrl));
        const inviteBtn = document.createElement('button');
        inviteBtn.textContent = 'Copy invite';
        inviteBtn.addEventListener('click', () => copyToClipboard(buildInvite(status.guestUrl)));
        share.append(label, copyBtn, inviteBtn);
        hostSection.append(share);
      }

      // --- guest section ---------------------------------------------------
      const guestSection = document.createElement('section');
      const guestTitle = document.createElement('h3');
      guestTitle.textContent = 'Join a host';
      const guestHelp = document.createElement('div');
      guestHelp.className = 'tls-hint';
      guestHelp.textContent = 'Enter the host machine’s Tailscale MagicDNS name and port.';
      const guestRow = document.createElement('div');
      guestRow.className = 'tls-row';
      const hostInput = document.createElement('input');
      hostInput.type = 'text';
      hostInput.value = settings.joinBase || '';
      hostInput.placeholder = 'my-desktop:8443';
      const testHostBtn = document.createElement('button');
      testHostBtn.textContent = 'Test host';
      const joinBtn = document.createElement('button');
      joinBtn.className = 'tls-primary';
      // While a join is in progress (including the retry loop) the button must be
      // the way out, otherwise "connecting…" cannot be cancelled.
      const joining = settings.mode === 'guest';
      joinBtn.textContent = joining ? 'Disconnect' : 'Join';
      const guestNote = document.createElement('div');
      guestNote.className = 'tls-hint';
      guestNote.style.minHeight = '16px';

      function setGuestNote(message, bad = false) {
        guestNote.textContent = message;
        guestNote.style.color = bad ? '#f57373' : '';
      }

      testHostBtn.addEventListener('click', async () => {
        const base = normalizeBaseUrl(hostInput.value, DEFAULT_PORT);
        setGuestNote('Checking…');
        const result = await checkHost(base);
        if (result.reachable) {
          setGuestNote(`Reachable: "${result.nodeName}" · ${result.tracks} track(s)` + (result.hostConnected ? ' · hosting now' : ' · not hosting yet'));
        } else {
          setGuestNote(`Not reachable — ${result.error}`, true);
        }
      });

      joinBtn.addEventListener('click', async () => {
        if (settings.mode === 'guest') {
          stopGuest();
          status.lastError = '';
          modal?.render();
          return;
        }
        const base = normalizeBaseUrl(hostInput.value, DEFAULT_PORT);
        if (!base) {
          setGuestNote('Enter an address like my-desktop.tailnet.ts.net:8443', true);
          return;
        }
        hostInput.value = base;
        setGuestNote('Checking the host…');
        const result = await checkHost(base);
        if (!result.reachable) {
          // Fail fast with a reason instead of retrying against nothing.
          setGuestNote(`Not reachable — ${result.error}`, true);
          notify(`Cannot reach the host: ${result.error}`, true, 7000);
          return;
        }
        settings.joinBase = base;
        saveSettings();
        setGuestNote(`Connecting to "${result.nodeName}"…`);
        joinSession(base);
      });

      guestRow.append(hostInput, testHostBtn, joinBtn);
      guestSection.append(guestTitle, guestHelp, guestRow, guestNote);

      // --- footer ----------------------------------------------------------
      const footer = document.createElement('div');
      footer.className = 'tls-hint';
      footer.textContent = `v${VERSION} · v1 streams local files only while a session is live.`;

      content.append(hostSection, guestSection, footer);
      if (status.lastError) {
        const error = document.createElement('div');
        error.className = 'tls-hint';
        error.style.color = '#f57373';
        error.textContent = status.lastError;
        content.append(error);
      }
    };

    render();
    modal = { content, render };
    window.Spicetify.PopupModal.display({ title: 'Tailscale Local Sync', content, isLarge: false });
  }

  // ---------------------------------------------------------------------------
  // UI bootstrap
  // ---------------------------------------------------------------------------

  // Solid "cast" glyph: reads clearly at 16px among Spotify's own icons, unlike
  // thin stroked arcs that disappear in a crowded top bar.
  const BROADCAST_ICON =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M1 18v3h3c0-1.66-1.34-3-3-3zm0-4v2c2.76 0 5 2.24 5 5h2c0-3.87-3.13-7-7-7zm0-4v2c4.97 0 9 4.03 9 9h2c0-6.08-4.93-11-11-11zm20-7H3c-1.1 0-2 .9-2 2v3h2V5h18v14h-7v2h7c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2z"/>' +
    '</svg>';

  function createTopbarButton() {
    const topbar = window.Spicetify?.Topbar;
    if (topbar?.Button) {
      try {
        // Pass the SVG string as the icon: Spicetify writes unknown icon strings
        // straight into the inner <button>. Never assign to button.element's
        // innerHTML — that deletes the <button> the wrapper re-mounts and
        // re-styles on every navigation, which makes the whole bar throw.
        const button = new topbar.Button('Tailscale Local Sync', BROADCAST_ICON, () => openModal(), false, true);
        topbarButton = button;
        button.element?.setAttribute('aria-label', 'Tailscale Local Sync');
        button.tippy?.setContent?.('Tailscale Local Sync — click to set up');
        // Until Spicetify's own mount pass assigns its button class, keep the
        // raw <button> from rendering as a native grey box.
        if (button.button?.style) {
          button.button.style.background = 'transparent';
          button.button.style.border = '0';
          button.button.style.padding = '4px';
          button.button.style.cursor = 'pointer';
        }
        if (button.button) button.button.title = 'Tailscale Local Sync';
        ensureTopbarMounted(button);
        renderTopbar();
        return true;
      } catch (error) {
        log('Topbar.Button unavailable', error);
      }
    }
    return createFallbackButton();
  }

  /**
   * Spicetify only appends registered buttons on navigation events, so a button
   * created late can sit in its registry unseen. If a right-hand container is
   * already on screen, put the element there ourselves.
   */
  function ensureTopbarMounted(button, attempt = 0) {
    const element = button?.element;
    if (!element || element.isConnected) return;
    const container = document.querySelector('.main-actionButtons');
    if (container) {
      try {
        container.prepend(element);
        // A visible top bar button makes the floating fallback redundant.
        if (fallbackButton) {
          fallbackButton.remove?.();
          fallbackButton = null;
        }
        renderTopbar();
      } catch (error) {
        log('could not mount topbar button', error);
      }
      return;
    }
    // Poll quickly at first (the top bar builds late during startup), then back off.
    const delay = attempt < 10 ? 100 : 250;
    if (attempt < 40) setTimeout(() => ensureTopbarMounted(button, attempt + 1), delay);
  }

  /** Attached is not the same as painted: check for a real layout box. */
  function topbarVisible() {
    const element = topbarButton?.element;
    if (!element) return false;
    if (typeof element.getBoundingClientRect !== 'function') return true;
    const rect = element.getBoundingClientRect();
    const hasBox = Boolean(rect && rect.width > 0 && rect.height > 0);
    const painted = element.offsetParent !== null && element.offsetParent !== undefined;
    return hasBox && painted;
  }

  /**
   * Safety net: if the top bar container is hidden or collapsed in this Spotify
   * layout, fall back to the floating pill so the feature is still reachable.
   */
  function verifyTopbarVisible() {
    if (!topbarButton || fallbackButton) return topbarVisible();
    if (topbarVisible()) return true;
    log('top bar button has no layout box; adding the floating fallback');
    return createFallbackButton();
  }

  /** Where the button actually is, for /health diagnostics. */
  function presenceGeometry() {
    const element = topbarButton?.element;
    if (!element || typeof element.getBoundingClientRect !== 'function') return { rect: '', parent: '', offset: '' };
    const rect = element.getBoundingClientRect();
    return {
      rect: `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`,
      parent: String(element.parentElement?.className || element.parentElement?.tagName || '').slice(0, 60),
      offset: element.offsetParent ? 'yes' : 'no',
    };
  }

  function createFallbackButton() {
    try {
      injectStyles();
      const button = document.createElement('button');
      button.id = 'tls-fallback-btn';
      button.textContent = 'Local Sync';
      button.style.display = 'block';
      button.addEventListener('click', () => openModal());
      (document.body ?? document.documentElement).appendChild(button);
      fallbackButton = button;
      renderTopbar();
      return true;
    } catch (error) {
      log('could not create fallback button', error);
      return false;
    }
  }

  /**
   * Tell the local daemon that the extension booted, and which UI anchor it
   * managed to create. Harmless when no daemon is running (guests), and it turns
   * "did the extension load / did the button mount?" into a question you can
   * answer from `/health` instead of DevTools.
   * @param {'init'|'settled'} stage
   */
  function announcePresence(stage = 'init') {
    const base = normalizeBaseUrl(settings.hostBase, DEFAULT_PORT);
    if (!base) return;
    const uiKind = topbarButton ? 'topbar' : fallbackButton ? 'fallback' : 'none';
    const mounted = topbarButton?.element?.isConnected ? '1' : '0';
    const geometry = presenceGeometry();
    const client = hostEngine.client ?? guestEngine.client;
    const reconnects = client?.reconnects ?? 0;
    const lastCloseCode = client?.lastClose?.code ?? '';
    const audio = guestEngine.audio;
    const audioTime = audio ? Math.round((Number(audio.currentTime) || 0) * 1000) : null;
    const audioDuration = audio && Number.isFinite(Number(audio.duration)) ? Math.round(Number(audio.duration) * 1000) : null;
    const query =
      `node=${encodeURIComponent(localNodeName())}` +
      `&version=${encodeURIComponent(VERSION)}` +
      `&mode=${encodeURIComponent(settings.mode)}` +
      `&stage=${stage}&ui=${uiKind}&mounted=${mounted}` +
      `&reconnects=${encodeURIComponent(String(reconnects))}` +
      `&lastClose=${encodeURIComponent(String(lastCloseCode))}` +
      `&rect=${encodeURIComponent(geometry.rect)}` +
      `&parent=${encodeURIComponent(geometry.parent)}` +
      `&offset=${encodeURIComponent(geometry.offset)}` +
      `&acting=${encodeURIComponent(status.actingAs)}` +
      `&sourceNode=${encodeURIComponent(activeSourceNode ?? '')}` +
      `&playing=${playerPlaying() ? '1' : '0'}` +
      `&uri=${encodeURIComponent(playerItem()?.uri ?? '')}` +
      `&positionMs=${Math.round(playerProgress())}` +
      `&audio=${audio?.src ? '1' : '0'}` +
      `&audioPaused=${audio ? (audio.paused ? '1' : '0') : ''}` +
      `&audioTime=${audioTime === null ? '' : String(audioTime)}` +
      `&audioDuration=${audioDuration === null ? '' : String(audioDuration)}`;
    try {
      const options = { cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
        options.signal = AbortSignal.timeout(1500);
      }
      fetch(`${base}/here?${query}`, options).catch(() => {});
    } catch {
      /* fetch unavailable */
    }
  }

  /** Ctrl+Shift+L opens the panel even if no icon is discoverable. */
  function registerShortcut() {
    try {
      window.Spicetify?.Keyboard?.registerShortcut?.({ key: 'L', ctrl: true, shift: true }, () => openModal());
    } catch (error) {
      log('keyboard shortcut unavailable', error);
    }
  }

  function restoreSession() {
    // A guest never joins on its own. Being pulled into someone's session just
    // because they started hosting is not consent — the Join button is.
    if (settings.mode === 'host') {
      startHosting();
      return;
    }
    if (settings.mode === 'guest') {
      settings.mode = 'off';
      saveSettings();
      stopGuest({ silent: true });
      status.phase = 'off';
      status.resumeHost = settings.joinBase || null;
    }
  }

  function wireLifecycle() {
    if (guestEngine.tickTimer) clearInterval(guestEngine.tickTimer);
    guestEngine.tickTimer = null;
    if (hostEngine.timer) clearInterval(hostEngine.timer);
    hostEngine.timer = null;
    ensureSourceTimer();
    ensureGuestTimer();
    if (presenceInterval) clearInterval(presenceInterval);
    presenceInterval = setInterval(() => announcePresence('tick'), PRESENCE_TICK_MS);

    window.addEventListener('beforeunload', () => {
      try {
        if (status.phase === 'hosting') hostEngine.client?.send({ type: 'SESSION_END', payload: {} });
      } catch {
        /* ignore */
      }
    });

    // A single user gesture is all Chromium needs to unlock <audio>.
    document.addEventListener('click', () => {
      if (guestEngine.needsGesture && guestEngine.audio) {
        guestEngine.needsGesture = false;
        attemptPlay(guestEngine.audio);
        renderOverlay();
      }
    }, { capture: true });

    // Chromium throttles timers in hidden windows. Coming back to the foreground
    // is a good moment to prove the socket is still alive.
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      const client = hostEngine.client ?? guestEngine.client;
      client?.send({ type: 'PING', timestamp: Date.now() });
    });
  }

  function waitForSpicetify(attempt = 0) {
    if (window.Spicetify?.Player?.addEventListener) {
      init();
      return;
    }
    if (attempt > 120) {
      log('Spicetify API never became available');
      return;
    }
    setTimeout(() => waitForSpicetify(attempt + 1), 250);
  }

  let initialised = false;
  function init() {
    if (initialised) return;
    initialised = true;
    try {
      injectStyles();
      if (!createTopbarButton()) log('no UI anchor available');
      registerShortcut();
      wireLifecycle();
      restoreSession();
      announcePresence('init');
      // Re-report once the top bar has had a chance to mount our button, and
      // switch to the floating fallback if it ended up with no layout box.
      presenceTimer = setTimeout(() => {
        verifyTopbarVisible();
        announcePresence('settled');
      }, 3000);
      presenceTimer.unref?.();
      log(`ready (v${VERSION})`);
    } catch (error) {
      log('init failed', error);
    }
  }

  /** Tear everything down (used by tests and when the extension is unloaded). */
  function dispose() {
    disconnectAll({ silent: true });
    if (presenceTimer) clearTimeout(presenceTimer);
    presenceTimer = null;
    if (presenceInterval) clearInterval(presenceInterval);
    presenceInterval = null;
    if (guestEngine.tickTimer) clearInterval(guestEngine.tickTimer);
    guestEngine.tickTimer = null;
    if (hostEngine.timer) clearInterval(hostEngine.timer);
    hostEngine.timer = null;
    hostEngine.client?.destroy();
    guestEngine.client?.destroy();
    hostEngine.client = null;
    guestEngine.client = null;
    activeSourceNode = null;
    claimPendingUntil = 0;
    setActingRole();
    topbarButton = null;
    try {
      fallbackButton?.remove?.();
      overlay?.root?.remove?.();
    } catch {
      /* ignore */
    }
    fallbackButton = null;
    overlay = null;
    status.phase = 'off';
  }

  // Expose internals for debugging/testing without changing behaviour.
  try {
    window.TailscaleLocalSync = {
      version: VERSION,
      internals: {
        normalizeBaseUrl,
        wsUrlFor,
        insecureWebSocketHint,
        candidatePorts,
        resolveDaemonBase,
        buildInvite,
        checkHost,
        parseLocalUri,
        classifyUri,
        computeTargetPosition,
        shouldCorrectDrift,
        formatTime,
        loadSettings,
        DEFAULT_SETTINGS,
        STORAGE_KEY,
        openModal,
        startHosting,
        joinSession,
        stopGuest,
        disconnectAll,
        dispose,
        setPhase,
        renderTopbar,
        verifyTopbarVisible,
        refreshDaemonInfo,
        status,
        settings,
      },
    };
  } catch (error) {
    log('could not expose internals', error);
  }

  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => waitForSpicetify());
    else waitForSpicetify();
  }
})();
