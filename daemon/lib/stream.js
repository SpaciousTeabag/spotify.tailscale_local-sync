/**
 * HTTP byte-range streaming.
 *
 * Spotify's `<audio>` element seeks with Range requests, so partial content is
 * required for scrubbing. Multi-range requests are answered with the full body
 * (which RFC 9110 explicitly permits) to keep the implementation small.
 */

import fs from 'node:fs';

/**
 * @typedef {{kind: 'none'|'single'|'invalid'|'unsatisfiable', start?: number, end?: number}} ParsedRange
 */

/**
 * @param {string|undefined} header value of the Range request header
 * @param {number} size total resource size in bytes
 * @returns {ParsedRange}
 */
export function parseRangeHeader(header, size) {
  if (!header || typeof header !== 'string') return { kind: 'none' };
  if (!Number.isFinite(size) || size <= 0) return { kind: 'none' };

  const match = /^bytes=(.+)$/i.exec(header.trim());
  if (!match) return { kind: 'invalid' };

  const specification = match[1].trim();
  if (!specification) return { kind: 'invalid' };
  // Multiple ranges: reply with the complete representation.
  if (specification.includes(',')) return { kind: 'none' };

  const parts = /^(\d*)-(\d*)$/.exec(specification);
  if (!parts) return { kind: 'invalid' };
  const [, startRaw = '', endRaw = ''] = parts;
  if (!startRaw && !endRaw) return { kind: 'invalid' };

  let start;
  let end;
  if (!startRaw) {
    const suffixLength = Number(endRaw);
    if (!Number.isFinite(suffixLength) || suffixLength <= 0) return { kind: 'unsatisfiable' };
    start = Math.max(0, size - suffixLength);
    end = size - 1;
  } else {
    start = Number(startRaw);
    if (!Number.isFinite(start)) return { kind: 'invalid' };
    // A start at or past EOF is unsatisfiable regardless of the end value.
    if (start >= size) return { kind: 'unsatisfiable' };
    if (endRaw === '') {
      end = size - 1;
    } else {
      end = Number(endRaw);
      if (!Number.isFinite(end)) return { kind: 'invalid' };
      if (end < start) return { kind: 'invalid' };
      if (end > size - 1) end = size - 1;
    }
  }

  return { kind: 'single', start, end };
}

/**
 * Write an audio response (200 or 206) for a file on disk.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{filePath: string, size: number, mime: string, etag?: string}} resource
 */
export function streamAudio(req, res, { filePath, size, mime, etag }) {
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-transform');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (etag) res.setHeader('ETag', etag);

  if (etag && req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'Content-Length': '0' });
    res.end();
    return;
  }

  const range = parseRangeHeader(req.headers.range, size);
  if (range.kind === 'unsatisfiable') {
    res.writeHead(416, {
      'Content-Range': `bytes */${size}`,
      'Content-Length': '0',
    });
    res.end();
    return;
  }

  const useRange = range.kind === 'single';
  const start = useRange ? range.start : 0;
  const end = useRange ? range.end : Math.max(0, size - 1);
  const length = size === 0 ? 0 : end - start + 1;

  if (useRange) {
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Content-Length', String(length));
  res.writeHead(useRange ? 206 : 200);

  if (req.method === 'HEAD' || length === 0) {
    res.end();
    return;
  }

  const stream = fs.createReadStream(filePath, { start, end });
  stream.on('error', (error) => {
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Stream error: ${error.message}`);
      return;
    }
    res.destroy(error);
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

/**
 * Serve an image file with an ETag and long-lived cache headers.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{filePath: string, size: number, mime: string, etag: string}} art
 */
export function streamArt(req, res, { filePath, size, mime, etag }) {
  res.setHeader('Content-Type', mime);
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { 'Content-Length': '0' });
    res.end();
    return;
  }
  res.setHeader('Content-Length', String(size));
  res.writeHead(200);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', (error) => {
    if (!res.headersSent) res.writeHead(500);
    res.destroy(error);
  });
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}
