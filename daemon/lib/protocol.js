/**
 * WebSocket sync protocol shared by the daemon and (conceptually) the Spicetify
 * extension. Keeping the message grammar in one module makes the protocol
 * testable without opening sockets.
 *
 * Envelope: { type, timestamp, payload }
 * - `SYNC_STATE` is the only playback message. `payload.event` distinguishes
 *   PLAY / PAUSE / SEEK / TRACK_CHANGE / PROGRESS so guests can react without
 *   diffing whole states.
 */

export const PROTOCOL_VERSION = 1;

export const MSG = Object.freeze({
  HELLO: 'HELLO',
  WELCOME: 'WELCOME',
  SYNC_STATE: 'SYNC_STATE',
  GUEST_JOINED: 'GUEST_JOINED',
  GUEST_LEFT: 'GUEST_LEFT',
  HOST_STATE: 'HOST_STATE',
  SESSION_END: 'SESSION_END',
  REQUEST_STATE: 'REQUEST_STATE',
  PING: 'PING',
  PONG: 'PONG',
  ERROR: 'ERROR',
});

export const ROLE = Object.freeze({ HOST: 'host', GUEST: 'guest' });

export const TRACK_TYPE = Object.freeze({ LOCAL: 'local', CATALOG: 'catalog' });

export const EVENTS = Object.freeze(['PLAY', 'PAUSE', 'SEEK', 'TRACK_CHANGE', 'PROGRESS', 'STOP']);

/** Transport events that may take the playback floor from another client. */
export const FLOOR_EVENTS = Object.freeze(['PLAY', 'SEEK', 'TRACK_CHANGE']);

/** WebSocket close codes in the private range (4000-4999). */
export const CLOSE = Object.freeze({
  PROTOCOL_ERROR: 4000,
  ROLE_REQUIRED: 4001,
  HOST_REPLACED: 4002,
  HOST_TAKEN: 4003,
  HELLO_TIMEOUT: 4004,
  SERVER_SHUTDOWN: 1001,
});

export const LIMITS = Object.freeze({
  maxMessageBytes: Number(process.env.LOCALSYNC_MAX_MESSAGE_BYTES) || 256 * 1024,
  maxTextLength: 1024,
  maxPositionMs: 24 * 60 * 60 * 1000,
});

/**
 * Parse and structurally validate an inbound frame.
 * @param {string|Buffer} raw
 * @returns {{ok: true, message: object} | {ok: false, error: string}}
 */
export function parseMessage(raw) {
  let text;
  try {
    text = typeof raw === 'string' ? raw : raw.toString('utf8');
  } catch {
    return { ok: false, error: 'Message is not valid UTF-8 text' };
  }
  if (text.length > LIMITS.maxMessageBytes) {
    return { ok: false, error: `Message exceeds ${LIMITS.maxMessageBytes} bytes` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: 'Message is not valid JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'Message must be a JSON object' };
  }
  if (typeof parsed.type !== 'string' || !parsed.type) {
    return { ok: false, error: 'Message is missing a string "type"' };
  }
  if (!Object.values(MSG).includes(parsed.type)) {
    return { ok: false, error: `Unknown message type "${parsed.type}"` };
  }
  return { ok: true, message: parsed };
}

/**
 * Validate a HELLO payload.
 * @param {object} payload
 * @returns {{ok: true, role: 'host'|'guest', nodeName: string} | {ok: false, error: string}}
 */
export function validateHello(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'HELLO requires a payload object' };
  }
  const role = payload.role;
  if (role !== ROLE.HOST && role !== ROLE.GUEST) {
    return { ok: false, error: 'HELLO payload.role must be "host" or "guest"' };
  }
  const nodeName = clampText(payload.nodeName, 128) || 'unknown-node';
  return { ok: true, role, nodeName };
}

/**
 * Normalize + validate a SYNC_STATE payload. Unknown fields are dropped so a
 * buggy or hostile client cannot inject arbitrary data into other clients.
 * @param {object} payload
 * @returns {{ok: true, payload: object} | {ok: false, error: string}}
 */
export function validateSyncPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, error: 'SYNC_STATE requires a payload object' };
  }
  const trackType = payload.trackType;
  if (trackType !== TRACK_TYPE.LOCAL && trackType !== TRACK_TYPE.CATALOG) {
    return { ok: false, error: 'payload.trackType must be "local" or "catalog"' };
  }
  const spotifyUri = clampText(payload.spotifyUri, LIMITS.maxTextLength);
  if (!spotifyUri) {
    return { ok: false, error: 'payload.spotifyUri is required' };
  }
  const positionMs = toFiniteNumber(payload.positionMs);
  if (positionMs === null || positionMs < 0 || positionMs > LIMITS.maxPositionMs) {
    return { ok: false, error: 'payload.positionMs must be a number between 0 and 24h' };
  }

  const event = EVENTS.includes(payload.event) ? payload.event : 'PROGRESS';
  const metadata = normalizeMetadata(payload.metadata);
  const localTrackId = payload.localTrackId == null ? null : clampText(payload.localTrackId, 64) || null;
  const streamBase = normalizeStreamBase(payload.streamBase);
  const durationMs = toFiniteNumber(metadata.durationMs);

  return {
    ok: true,
    payload: {
      sourceNode: clampText(payload.sourceNode, 128) || null,
      isPlaying: payload.isPlaying === true,
      positionMs: Math.round(positionMs),
      trackType,
      spotifyUri,
      localTrackId,
      streamBase,
      contextUri: payload.contextUri ? clampText(payload.contextUri, LIMITS.maxTextLength) : null,
      event,
      metadata: {
        title: metadata.title,
        artist: metadata.artist,
        album: metadata.album,
        durationMs: durationMs === null ? null : Math.max(0, Math.round(durationMs)),
        imageUrl: metadata.imageUrl || null,
      },
    },
  };
}

/**
 * The source advertises where its bytes live. Chromium only allows https://
 * (or loopback http://) from Spotify's https page, so anything else is dropped.
 * @param {unknown} value
 * @returns {string|null}
 */
function normalizeStreamBase(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol === 'https:') return `https://${url.host}`;
    if (url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) {
      return `http://${url.host}`;
    }
  } catch {
    /* fall through */
  }
  return null;
}

function normalizeMetadata(metadata) {
  const src = metadata && typeof metadata === 'object' ? metadata : {};
  return {
    title: clampText(src.title, 512),
    artist: clampText(src.artist, 512),
    album: clampText(src.album, 512),
    durationMs: src.durationMs,
    imageUrl: typeof src.imageUrl === 'string' ? clampText(src.imageUrl, 2048) : null,
  };
}

/**
 * Build the frame broadcast to guests. `serverTimestamp` lets a guest estimate
 * how long the state has been in flight.
 * @param {object} payload already validated
 * @param {{sourceNode: string, now?: number}} options
 */
export function buildSyncState(payload, { sourceNode, now = Date.now() }) {
  return {
    type: MSG.SYNC_STATE,
    timestamp: now,
    payload: {
      ...payload,
      sourceNode: payload.sourceNode || sourceNode,
      serverTimestamp: now,
    },
  };
}

/** @param {string} type @param {object} [payload] */
export function envelope(type, payload = {}) {
  return { type, timestamp: Date.now(), payload };
}

export function errorFrame(code, message) {
  return { type: MSG.ERROR, timestamp: Date.now(), payload: { code, message } };
}

function clampText(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function toFiniteNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return null;
}
