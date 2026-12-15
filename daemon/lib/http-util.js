/** HTTP helpers: JSON responses, CORS, MIME lookup. */

import { extname } from 'node:path';

const AUDIO_MIME = new Map([
  ['.mp3', 'audio/mpeg'],
  ['.flac', 'audio/flac'],
  ['.m4a', 'audio/mp4'],
  ['.aac', 'audio/aac'],
  ['.ogg', 'audio/ogg'],
  ['.oga', 'audio/ogg'],
  ['.opus', 'audio/ogg'],
  ['.wav', 'audio/wav'],
  ['.wma', 'audio/x-ms-wma'],
  ['.aiff', 'audio/aiff'],
  ['.aif', 'audio/aiff'],
  ['.ape', 'audio/x-ape'],
  ['.wv', 'audio/x-wavpack'],
]);

const IMAGE_MIME = new Map([
  ['image/jpeg', '.jpg'],
  ['image/jpg', '.jpg'],
  ['image/png', '.png'],
  ['image/webp', '.webp'],
  ['image/gif', '.gif'],
  ['image/bmp', '.bmp'],
]);

/** @param {string} filePath */
export function audioMimeForPath(filePath) {
  return AUDIO_MIME.get(extname(filePath).toLowerCase()) ?? 'application/octet-stream';
}

/** @param {string} mime */
export function imageExtensionForMime(mime) {
  return IMAGE_MIME.get(String(mime || '').toLowerCase()) ?? '.jpg';
}

/**
 * Apply permissive-but-configurable CORS headers. The Spotify CEF context is a
 * different origin from the daemon, and `<audio>` fetching across origins is
 * only reliable when these headers are present.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string[]} allowOrigins
 */
export function applyCors(req, res, allowOrigins = ['*']) {
  const origin = req.headers.origin;
  const wildcard = allowOrigins.includes('*');
  if (wildcard) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (typeof origin === 'string' && allowOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges, ETag');
  res.setHeader('Access-Control-Allow-Headers', 'Range, Content-Type, If-None-Match, X-Local-Sync');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('Access-Control-Max-Age', '86400');
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string,string>} [headers]
 */
export function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(payload);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
export function sendError(res, status, code, message) {
  sendJson(res, status, { ok: false, error: { code, message } });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} body
 * @param {string} contentType
 */
export function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * Decode a URL path segment, rejecting anything that still looks like a path.
 * Track ids never contain separators, so this keeps filesystem traversal
 * impossible even though files are addressed by id rather than by path.
 * @param {string} segment
 * @returns {string|null}
 */
export function safeSegment(segment) {
  if (typeof segment !== 'string') return null;
  let decoded;
  try {
    decoded = decodeURIComponent(segment);
  } catch {
    return null;
  }
  if (!decoded) return null;
  if (decoded.includes('/') || decoded.includes('\\') || decoded.includes('\0')) return null;
  if (decoded === '.' || decoded === '..') return null;
  if (!/^[A-Za-z0-9_-]{2,64}$/.test(decoded)) return null;
  return decoded;
}

/**
 * Best-effort client address for logging (honours X-Forwarded-For if present).
 * @param {import('node:http').IncomingMessage} req
 */
export function clientAddress(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress ?? 'unknown';
}
