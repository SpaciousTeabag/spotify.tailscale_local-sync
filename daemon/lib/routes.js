/** HTTP routing for the helper daemon. */

import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { HttpError } from './errors.js';
import { applyCors, audioMimeForPath, clientAddress, safeSegment, sendError, sendJson, sendText } from './http-util.js';
import { renderGuestInstaller } from './guest-installer.js';
import { buildQuery, parseSpotifyLocalUri } from './match.js';
import { renderPanel } from './panel.js';
import { persistConfigValue, persistMusicDirs } from './config.js';
import { streamArt, streamAudio } from './stream.js';

const MEDIA_ROUTE = /^\/(stream|meta|art)\/([^/]+)$/;

/**
 * @param {{config: object, library: import('./library.js').Library, hubProvider: () => object,
 *          portProvider?: () => number, startedAt: number, version: string,
 *          tailscaleIps: string[], logger: object, extensionFile?: string,
 *          setup?: object, restartDaemon?: () => boolean, quitDaemon?: () => void,
 *          configPath?: string|null}} deps
 */
export function createRequestHandler({
  config,
  library,
  hubProvider,
  portProvider,
  startedAt,
  version,
  tailscaleIps,
  logger,
  extensionFile,
  setup,
  restartDaemon,
  quitDaemon,
  configPath,
}) {
  /** Last "the extension actually booted" beacon, surfaced in /health. */
  const extensionSeen = {
    at: null,
    node: null,
    version: null,
    mode: null,
    stage: null,
    ui: null,
    mounted: false,
    rect: null,
    parent: null,
    offset: null,
    reconnects: null,
    lastClose: null,
    acting: null,
    sourceNode: null,
    playing: null,
    uri: null,
    positionMs: null,
    audio: null,
    audioPaused: null,
    audioTime: null,
    audioDuration: null,
    count: 0,
  };

  return async function handler(req, res) {
    applyCors(req, res, config.allowOrigins);
    const startedMs = Date.now();
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'Content-Length': '0' });
      res.end();
      return;
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      await route(req, res, url);
    } catch (error) {
      if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message);
      } else {
        logger.error(`${req.method} ${req.url} failed: ${error?.stack || error}`);
        if (!res.headersSent) sendError(res, 500, 'INTERNAL_ERROR', 'Internal daemon error');
        else res.destroy();
      }
    } finally {
      if (config.logLevel === 'debug') {
        logger.debug(`${clientAddress(req)} ${req.method} ${req.url} -> ${res.statusCode} (${Date.now() - startedMs}ms)`);
      }
    }
  };

  async function route(req, res, url) {
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (pathname === '/' || pathname === '/index.html') {
      requireGetOrHead(method);
      return sendPanel(res);
    }
    if (pathname === '/api/status') {
      requireGetOrHead(method);
      return sendJson(res, 200, await statusPayload());
    }
    if (pathname.startsWith('/api/')) {
      return handleApi(req, res, url);
    }
    if (pathname === '/health') {
      requireGetOrHead(method);
      return sendJson(res, 200, await healthPayload());
    }
    if (pathname === '/library') {
      requireGetOrHead(method);
      return sendLibrary(res, url);
    }
    if (pathname === '/resolve') {
      requireGetOrHead(method);
      return sendResolve(res, url);
    }
    if (pathname === '/here') {
      requireGetOrHead(method);
      extensionSeen.at = Date.now();
      extensionSeen.count += 1;
      extensionSeen.node = url.searchParams.get('node') ?? null;
      extensionSeen.version = url.searchParams.get('version') ?? null;
      extensionSeen.mode = url.searchParams.get('mode') ?? null;
      extensionSeen.stage = url.searchParams.get('stage') ?? null;
      extensionSeen.ui = url.searchParams.get('ui') ?? null;
      extensionSeen.mounted = url.searchParams.get('mounted') === '1';
      extensionSeen.rect = url.searchParams.get('rect') ?? null;
      extensionSeen.parent = url.searchParams.get('parent') ?? null;
      extensionSeen.offset = url.searchParams.get('offset') ?? null;
      const reconnects = Number(url.searchParams.get('reconnects'));
      extensionSeen.reconnects = Number.isFinite(reconnects) ? reconnects : null;
      extensionSeen.lastClose = url.searchParams.get('lastClose') || null;
      extensionSeen.acting = url.searchParams.get('acting') || null;
      extensionSeen.sourceNode = url.searchParams.get('sourceNode') || null;
      const playing = url.searchParams.get('playing');
      extensionSeen.playing = playing === '1' ? true : playing === '0' ? false : null;
      extensionSeen.uri = url.searchParams.get('uri') || null;
      const positionMs = Number(url.searchParams.get('positionMs'));
      extensionSeen.positionMs = Number.isFinite(positionMs) ? positionMs : null;
      const audio = url.searchParams.get('audio');
      extensionSeen.audio = audio === '1' ? true : audio === '0' ? false : null;
      const audioPaused = url.searchParams.get('audioPaused');
      extensionSeen.audioPaused = audioPaused === '1' ? true : audioPaused === '0' ? false : null;
      const audioTime = Number(url.searchParams.get('audioTime'));
      extensionSeen.audioTime = Number.isFinite(audioTime) ? audioTime : null;
      const audioDuration = Number(url.searchParams.get('audioDuration'));
      extensionSeen.audioDuration = Number.isFinite(audioDuration) ? audioDuration : null;
      logger.info(
        `extension hello: node=${extensionSeen.node ?? '?'} v=${extensionSeen.version ?? '?'} ` +
          `mode=${extensionSeen.mode ?? '?'} ui=${extensionSeen.ui ?? '?'} mounted=${extensionSeen.mounted} ` +
          `rect=${extensionSeen.rect ?? '?'} offsetParent=${extensionSeen.offset ?? '?'} ` +
          `reconnects=${extensionSeen.reconnects ?? '?'} lastClose=${extensionSeen.lastClose ?? '-'}`,
      );
      res.writeHead(204, { 'Content-Length': '0' });
      res.end();
      return;
    }
    if (pathname === '/extension.js') {
      requireGetOrHead(method);
      return sendExtensionFile(req, res);
    }
    if (pathname === '/install.ps1') {
      requireGetOrHead(method);
      return sendInstallerScript(req, res);
    }
    if (pathname === config.wsPath || pathname === `${config.wsPath}/`) {
      return sendError(res, 426, 'UPGRADE_REQUIRED', 'This endpoint only accepts WebSocket upgrades (ws://<host>/ws)');
    }

    const mediaMatch = MEDIA_ROUTE.exec(pathname);
    if (mediaMatch) {
      requireGetOrHead(method);
      const [, kind, rawId] = mediaMatch;
      const id = safeSegment(rawId);
      if (!id) throw new HttpError(400, 'INVALID_TRACK_ID', 'Track id must be alphanumeric (no slashes).');
      const record = library.getRecord(id);
      if (!record) throw new HttpError(404, 'TRACK_NOT_FOUND', `No track with id "${id}".`);

      if (kind === 'meta') return sendJson(res, 200, metaPayload(record));
      if (kind === 'stream') return sendStream(req, res, record);
      return sendArt(req, res, record, id);
    }

    throw new HttpError(404, 'NOT_FOUND', `No route for ${pathname}. Try /health, /library, /resolve, /meta/:id, /art/:id or /stream/:id.`);
  }

  function requireGetOrHead(method) {
    if (method !== 'GET' && method !== 'HEAD') {
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', `${method} is not supported here; use GET or HEAD.`);
    }
  }

  function healthPayload() {
    const hub = hubProvider();
    const session = hub?.status?.() ?? { hostConnected: false, hostNode: null, guests: 0 };
    return {
      ok: true,
      service: 'tailscale-local-sync',
      version,
      nodeName: config.nodeName,
      uptimeSec: Math.round((Date.now() - startedAt) / 1000),
      library: library.stats(),
      session,
      extension: {
        seenAt: extensionSeen.at,
        seenNode: extensionSeen.node,
        version: extensionSeen.version,
        mode: extensionSeen.mode,
        stage: extensionSeen.stage,
        ui: extensionSeen.ui,
        mounted: extensionSeen.mounted,
        rect: extensionSeen.rect,
        parent: extensionSeen.parent,
        offsetParent: extensionSeen.offset,
        reconnects: extensionSeen.reconnects,
        lastClose: extensionSeen.lastClose,
        acting: extensionSeen.acting,
        sourceNode: extensionSeen.sourceNode,
        playing: extensionSeen.playing,
        uri: extensionSeen.uri,
        positionMs: extensionSeen.positionMs,
        audio: extensionSeen.audio,
        audioPaused: extensionSeen.audioPaused,
        audioTime: extensionSeen.audioTime,
        audioDuration: extensionSeen.audioDuration,
        helloCount: extensionSeen.count,
      },
      guestUrl: setup?.guestUrl?.() ?? null,
      tailscale: {
        ips: tailscaleIps,
        hint: `http://${config.nodeName}:${serverPort()}`,
      },
      endpoints: {
        stream: '/stream/:id',
        meta: '/meta/:id',
        art: '/art/:id',
        resolve: '/resolve?uri=spotify:local:...',
        library: '/library?q=&limit=&offset=',
        extension: '/extension.js',
        installer: '/install.ps1',
        panel: '/',
        status: '/api/status',
        websocket: config.wsPath,
      },
    };
  }

  function metaPayload(record) {
    return {
      ok: true,
      track: library.publicTrack(record),
      links: {
        stream: `/stream/${record.id}`,
        art: record.hasArt ? `/art/${record.id}` : null,
      },
    };
  }

  function sendLibrary(res, url) {
    const query = url.searchParams.get('q') ?? '';
    const limit = clampInt(url.searchParams.get('limit'), 100, 1, 1000);
    const offset = clampInt(url.searchParams.get('offset'), 0, 0, 1_000_000);

    if (query.trim()) {
      const results = library.search(query, limit);
      return sendJson(res, 200, {
        ok: true,
        query,
        count: results.length,
        tracks: results.map((entry) => entry.track),
      });
    }

    const tracks = library.publicTracks();
    return sendJson(res, 200, {
      ok: true,
      total: tracks.length,
      count: Math.max(0, Math.min(limit, tracks.length - offset)),
      offset,
      tracks: tracks.slice(offset, offset + limit),
    });
  }

  function sendResolve(res, url) {
    const uri = url.searchParams.get('uri');
    if (uri) {
      const parsed = parseSpotifyLocalUri(uri);
      if (!parsed) {
        throw new HttpError(400, 'INVALID_URI', 'Expected a spotify:local:<artist>:<album>:<title>:<seconds> URI.');
      }
      const result = library.resolveSpotifyUri(uri);
      return sendJson(res, 200, resolvePayload(parsed, result));
    }

    const title = url.searchParams.get('title') ?? '';
    const artist = url.searchParams.get('artist') ?? '';
    const album = url.searchParams.get('album') ?? '';
    const durationSeconds = url.searchParams.get('duration');
    const durationMsParam = url.searchParams.get('durationMs');
    if (!title && !artist) {
      throw new HttpError(400, 'MISSING_QUERY', 'Provide ?uri=spotify:local:... or ?title=&artist=&duration=');
    }
    const durationMs = durationMsParam
      ? Number(durationMsParam)
      : durationSeconds
        ? Number(durationSeconds) * 1000
        : null;

    const query = buildQuery({ title, artist, album, durationMs: Number.isFinite(durationMs) ? durationMs : null });
    const result = library.matcher.resolve(query);
    return sendJson(res, 200, resolvePayload({ artist, album, title, durationMs: query.durationMs }, result));
  }

  function resolvePayload(parsed, result) {
    return {
      ok: true,
      matched: Boolean(result),
      score: result ? Number(result.score.toFixed(3)) : 0,
      strategy: result?.strategy ?? 'none',
      track: result ? library.publicTrack(result.track) : null,
      candidates: (result?.candidates ?? []).map((candidate) => ({
        id: candidate.track.id,
        score: Number(candidate.score.toFixed(3)),
        strategy: candidate.strategy,
        title: candidate.track.title,
        artist: candidate.track.artist,
      })),
      query: {
        title: parsed?.title ?? '',
        artist: parsed?.artist ?? '',
        album: parsed?.album ?? '',
        durationMs: parsed?.durationMs ?? null,
      },
    };
  }

  function serverPort() {
    return portProvider ? portProvider() : config.port;
  }

  /** `host:port` as another machine on the tailnet should address it. */
  function hostForLinks() {
    return `${config.nodeName}:${serverPort()}`;
  }

  /** Hand the guest extension to another machine over the tailnet. */
  function sendExtensionFile(req, res) {
    if (!extensionFile) {
      throw new HttpError(404, 'EXTENSION_NOT_FOUND', 'This daemon was started without an extension file.');
    }
    let stat;
    try {
      stat = fs.statSync(extensionFile);
    } catch {
      throw new HttpError(404, 'EXTENSION_NOT_FOUND', 'extension/local-sync.js is missing on the host.');
    }
    const etag = `"ext-${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { 'Content-Length': '0' });
      res.end();
      return;
    }
    const body = fs.readFileSync(extensionFile);
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Content-Disposition': 'attachment; filename="local-sync.js"',
      'Content-Length': String(body.length),
      ETag: etag,
      'Cache-Control': 'no-cache',
    });
    res.end(body);
  }

  /** Serve a self-contained installer that fetches the extension from this host. */
  function sendInstallerScript(req, res) {
    const host = req.headers.host || `${config.nodeName}:${serverPort()}`;
    const serverUrl = `http://${host}`;
    sendText(res, 200, renderGuestInstaller({ serverUrl, version }), 'text/plain; charset=utf-8');
  }

  function sendStream(req, res, record) {
    let stat;
    try {
      stat = fs.statSync(record.path);
    } catch {
      throw new HttpError(410, 'FILE_MISSING', 'The file backing this track is no longer readable.');
    }
    const mime = audioMimeForPath(record.path);
    streamAudio(req, res, {
      filePath: record.path,
      size: stat.size,
      mime,
      etag: `W/"${record.id}-${stat.size}-${Math.floor(stat.mtimeMs)}"`,
    });
  }

  function sendArt(req, res, record, id) {
    if (!record.hasArt || !record.artPath) {
      throw new HttpError(404, 'ART_NOT_FOUND', `Track ${id} has no embedded cover art.`);
    }
    let stat;
    try {
      stat = fs.statSync(record.artPath);
    } catch {
      throw new HttpError(404, 'ART_NOT_FOUND', 'Cover art cache entry is missing.');
    }
    streamArt(req, res, {
      filePath: record.artPath,
      size: stat.size,
      mime: record.artMime ?? 'image/jpeg',
      etag: `"${record.id}-${stat.size}-${Math.floor(stat.mtimeMs)}"`,
    });
  }

  function sendPanel(res) {
    const html = renderPanel({ version, nodeName: config.nodeName, daemonPort: serverPort() });
    sendText(res, 200, html, 'text/html; charset=utf-8');
  }

  async function statusPayload() {
    const hub = hubProvider();
    const session = hub?.status?.() ?? { hostConnected: false, hostNode: null, guests: 0 };
    let setupInfo = null;
    if (setup) {
      try {
        setupInfo = await setup.inspect();
      } catch (error) {
        logger.warn(`setup inspection failed: ${error.message}`);
      }
    }
    return {
      ok: true,
      daemon: {
        nodeName: config.nodeName,
        version,
        port: serverPort(),
        bind: config.bind,
        uptimeSec: Math.round((Date.now() - startedAt) / 1000),
        logLevel: config.logLevel,
      },
      library: { ...library.stats(), folders: library.dirs },
      session,
      extension: { ...extensionSeen },
      setup: setupInfo,
    };
  }

  /** Drives and shortcuts, shown at the root *and* inside any folder. */
  function rootEntries() {
    const drives = [];
    for (let code = 67; code <= 90; code += 1) {
      const letter = String.fromCharCode(code);
      const root = `${letter}:\\`;
      // existsSync only answers "is there a volume with this letter". statSync
      // would throw for a locked BitLocker volume, a sleeping USB disk or a
      // disconnected mapped drive, which used to hide those drives entirely.
      if (!fs.existsSync(root)) continue;
      let readable = true;
      try {
        readable = fs.statSync(root).isDirectory();
      } catch {
        readable = false;
      }
      drives.push({ name: root, path: root, locked: !readable });
    }
    const shortcuts = [
      { name: 'Music', path: path.join(homedir(), 'Music') },
      { name: 'Downloads', path: path.join(homedir(), 'Downloads') },
      { name: 'Documents', path: path.join(homedir(), 'Documents') },
      { name: 'Home', path: homedir() },
    ].filter((entry) => {
      try {
        return fs.statSync(entry.path).isDirectory();
      } catch {
        return false;
      }
    });
    return { drives, shortcuts };
  }

  /** Server-side folder browser for the panel (browsers cannot reveal real paths). */
  function browsePayload(url) {
    const requested = url.searchParams.get('path');
    // Always include the roots: starting the browser inside the current music
    // folder used to make other drives undiscoverable.
    const { drives, shortcuts } = rootEntries();

    if (!requested) {
      return { ok: true, path: null, parent: null, dirs: [], drives, shortcuts, audioCount: 0 };
    }

    const target = path.resolve(requested);
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      throw new HttpError(400, 'BROWSE_NOT_FOUND', `Cannot open ${target}`);
    }
    if (!stat.isDirectory()) throw new HttpError(400, 'NOT_A_DIRECTORY', `${target} is not a folder.`);

    let entries = [];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch (error) {
      throw new HttpError(403, 'UNREADABLE', `Cannot read ${target}: ${error.message}`);
    }

    const dirs = entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('$') && entry.name !== 'System Volume Information')
      .map((entry) => ({ name: entry.name, path: path.join(target, entry.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const audioExtensions = new Set(config.extensions);
    const audioCount = entries.filter((entry) => entry.isFile() && audioExtensions.has(path.extname(entry.name).toLowerCase())).length;
    const parentDir = path.dirname(target);
    const parent = parentDir === target ? null : parentDir;

    return { ok: true, path: target, parent, dirs, audioCount, drives, shortcuts };
  }

  /** Replace the indexed folders live, and persist them to config.json. */
  async function setLibraryDirs(res, url) {
    const dirs = [...new Set(url.searchParams.getAll('dir').map((entry) => path.resolve(entry)))];
    if (!dirs.length) throw new HttpError(400, 'NO_DIRS', 'Select at least one folder.');
    for (const dir of dirs) {
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch {
        throw new HttpError(400, 'BAD_DIR', `Folder does not exist: ${dir}`);
      }
      if (!stat.isDirectory()) throw new HttpError(400, 'BAD_DIR', `Not a folder: ${dir}`);
    }

    await library.setDirs(dirs);
    config.musicDirs = dirs;
    const persisted = persistMusicDirs(configPath ?? null, dirs);
    logger.info(`music folders changed via panel: ${dirs.join(', ')}`);
    return sendJson(res, 200, { ok: true, dirs, library: library.stats(), persisted });
  }

  /**
   * Verify a guest link a listener pasted. Runs on the listener's own machine, so
   * it proves reachability without needing Spotify (or the host) to cooperate.
   */
  async function checkRemoteLink(raw) {
    if (!raw) throw new HttpError(400, 'MISSING_URL', 'Paste a guest link to check.');
    const candidate = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let target;
    try {
      target = new URL(candidate);
    } catch {
      throw new HttpError(400, 'BAD_URL', 'That does not look like a link.');
    }
    if (target.protocol !== 'https:' && target.protocol !== 'http:') {
      throw new HttpError(400, 'BAD_URL', 'Only http:// and https:// links can be checked.');
    }
    const base = `${target.protocol}//${target.host}`;

    try {
      const response = await fetch(`${base}/health`, { signal: AbortSignal.timeout(6000) });
      const body = await response.json();
      if (body?.service !== 'tailscale-local-sync') {
        return { ok: true, reachable: false, url: base, error: `Something answered at ${base}, but it is not Local Sync.` };
      }
      return {
        ok: true,
        reachable: true,
        url: base,
        nodeName: body.nodeName ?? null,
        tracks: body.library?.tracks ?? null,
        hostConnected: Boolean(body.session?.hostConnected),
        guests: body.session?.guests ?? null,
      };
    } catch (error) {
      return {
        ok: true,
        reachable: false,
        url: base,
        error: error?.name === 'TimeoutError' ? `Timed out contacting ${base}.` : `Could not reach ${base}: ${error.message}`,
      };
    }
  }

  function requirePost(method) {
    if (method !== 'POST') throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'Use POST for setup actions.');
  }

  /** Setup actions poke the host filesystem and run CLIs, so keep them local. */
  function requireLocalClient(req) {
    const address = req.socket?.remoteAddress ?? '';
    const local = address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
    if (!local) throw new HttpError(403, 'LOCAL_ONLY', 'Setup actions are only available on the host machine.');
  }

  /** Blocks cross-site form posts: browsers cannot send this header without a preflight. */
  function requireApiHeader(req) {
    if (req.headers['x-local-sync'] !== '1') {
      throw new HttpError(400, 'MISSING_HEADER', 'Setup actions require the "X-Local-Sync: 1" header.');
    }
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    if (!setup) throw new HttpError(503, 'SETUP_UNAVAILABLE', 'Setup service is not available.');

    if (pathname === '/api/browse') {
      requireLocalClient(req);
      requireApiHeader(req);
      return sendJson(res, 200, browsePayload(url));
    }
    if (pathname === '/api/check') {
      requireLocalClient(req);
      requireApiHeader(req);
      return sendJson(res, 200, await checkRemoteLink(url.searchParams.get('url')));
    }
    if (pathname === '/api/library/dirs') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      return setLibraryDirs(res, url);
    }

    if (pathname === '/api/golive') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.goLive();
      return sendJson(res, result.ok ? 200 : 409, result);
    }
    if (pathname === '/api/admin-fix') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.runAdminFix();
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/bind') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const mode = url.searchParams.get('mode') === 'tailnet' ? 'tailnet' : 'local';
      const value = mode === 'tailnet' ? '0.0.0.0' : '127.0.0.1';
      const persisted = persistConfigValue(configPath ?? null, 'bind', value);
      const needsRestart = config.bind !== value;
      config.bind = value;
      logger.info(`exposure set to ${mode} (bind ${value}); restart needed: ${needsRestart}`);
      return sendJson(res, 200, { ok: true, mode, bind: value, persisted, needsRestart });
    }
    if (pathname === '/api/serve/repair') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.repairServe();
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/role') {
      requireLocalClient(req);
      requireApiHeader(req);
      if (req.method === 'POST') {
        const next = url.searchParams.get('role') ?? 'auto';
        if (!['auto', 'host', 'listener'].includes(next)) {
          throw new HttpError(400, 'BAD_ROLE', 'role must be auto, host or listener');
        }
        return sendJson(res, 200, { ok: true, role: setup.setRole(next) });
      }
      return sendJson(res, 200, { ok: true, role: setup.role() });
    }
    if (pathname === '/api/shortcut') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.createShortcut();
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/autostart') {
      requireLocalClient(req);
      requireApiHeader(req);
      if (req.method === 'POST') {
        const enabled = url.searchParams.get('enabled') !== '0';
        const result = await setup.setAutostart(enabled);
        return sendJson(res, result.ok ? 200 : 500, result);
      }
      return sendJson(res, 200, { ok: true, ...setup.autostartState() });
    }
    if (pathname === '/api/extension/install') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.installExtension();
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/spicetify/apply') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.applySpicetify();
      return sendJson(res, result.ok ? 200 : 409, result);
    }
    if (pathname === '/api/serve/configure') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const result = await setup.configureServe();
      return sendJson(res, result.ok ? 200 : 500, result);
    }
    if (pathname === '/api/settings') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      const patch = {};
      if (url.searchParams.has('publicHost')) patch.publicHost = url.searchParams.get('publicHost');
      if (url.searchParams.has('servePort')) patch.servePort = url.searchParams.get('servePort');

      // Guard the classic mistake: Serve's TLS port cannot be the daemon's port.
      const wantedServePort = Number(patch.servePort);
      if (Number.isInteger(wantedServePort) && wantedServePort === serverPort()) {
        throw new HttpError(
          400,
          'PORT_CONFLICT',
          `The HTTPS port cannot be the same as the daemon port (${serverPort()}). Use ${serverPort()} for the daemon and something like 8443 for Serve.`,
        );
      }

      const saved = setup.updateSettings(patch);
      return sendJson(res, 200, { ok: true, settings: saved, setup: await setup.inspect({ deep: true }) });
    }
    if (pathname === '/api/quit') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      if (!quitDaemon) throw new HttpError(501, 'QUIT_UNAVAILABLE', 'Stopping is not wired up.');
      // Answer first so the panel can show "stopped", then shut down.
      sendJson(res, 200, { ok: true, stopping: true });
      setTimeout(() => {
        try {
          quitDaemon();
        } catch (error) {
          logger.warn(`quit request failed: ${error.message}`);
        }
      }, 200);
      return;
    }
    if (pathname === '/api/restart') {
      requirePost(req.method);
      requireLocalClient(req);
      requireApiHeader(req);
      if (!restartDaemon) throw new HttpError(501, 'RESTART_UNAVAILABLE', 'Restart is not wired up.');
      sendJson(res, 200, { ok: true, restarting: true });
      setTimeout(() => restartDaemon(), 250);
      return;
    }
    throw new HttpError(404, 'NOT_FOUND', `No API route for ${pathname}.`);
  }
}

function clampInt(raw, fallback, min, max) {
  const value = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
