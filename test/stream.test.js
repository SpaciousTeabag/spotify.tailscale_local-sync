import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseRangeHeader } from '../daemon/lib/stream.js';
import { safeSegment, audioMimeForPath } from '../daemon/lib/http-util.js';

const SIZE = 1000;

describe('parseRangeHeader', () => {
  it('treats a missing header as a full response', () => {
    assert.deepEqual(parseRangeHeader(undefined, SIZE), { kind: 'none' });
    assert.deepEqual(parseRangeHeader('', SIZE), { kind: 'none' });
  });

  it('parses a closed range', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-99', SIZE), { kind: 'single', start: 0, end: 99 });
  });

  it('parses an open-ended range', () => {
    assert.deepEqual(parseRangeHeader('bytes=500-', SIZE), { kind: 'single', start: 500, end: 999 });
  });

  it('parses a suffix range', () => {
    assert.deepEqual(parseRangeHeader('bytes=-50', SIZE), { kind: 'single', start: 950, end: 999 });
  });

  it('clamps an end past the file size', () => {
    assert.deepEqual(parseRangeHeader('bytes=990-5000', SIZE), { kind: 'single', start: 990, end: 999 });
  });

  it('reports unsatisfiable ranges', () => {
    assert.equal(parseRangeHeader('bytes=1000-1010', SIZE).kind, 'unsatisfiable');
    assert.equal(parseRangeHeader('bytes=-0', SIZE).kind, 'unsatisfiable');
  });

  it('answers multi-range requests with the whole file', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-10,20-30', SIZE), { kind: 'none' });
  });

  it('rejects malformed ranges', () => {
    assert.equal(parseRangeHeader('bytes=abc', SIZE).kind, 'invalid');
    assert.equal(parseRangeHeader('bytes=50-10', SIZE).kind, 'invalid');
    assert.equal(parseRangeHeader('items=0-5', SIZE).kind, 'invalid');
  });

  it('does not range over an empty file', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-5', 0), { kind: 'none' });
  });

  it('handles a single-byte range', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-0', SIZE), { kind: 'single', start: 0, end: 0 });
  });
});

describe('safeSegment', () => {
  it('accepts track ids', () => {
    assert.equal(safeSegment('a1b2c3d4e5f6'), 'a1b2c3d4e5f6');
  });

  it('rejects traversal and separators', () => {
    assert.equal(safeSegment('..%2F..%2Fsecret'), null);
    assert.equal(safeSegment('%2e%2e'), null);
    assert.equal(safeSegment('..'), null);
    assert.equal(safeSegment('a%00b'), null);
    assert.equal(safeSegment('a/b'), null);
    assert.equal(safeSegment('a b'), null);
    assert.equal(safeSegment(''), null);
  });
});

describe('audioMimeForPath', () => {
  it('maps common extensions', () => {
    assert.equal(audioMimeForPath('C:\\x\\a.mp3'), 'audio/mpeg');
    assert.equal(audioMimeForPath('/x/a.FLAC'), 'audio/flac');
    assert.equal(audioMimeForPath('/x/a.m4a'), 'audio/mp4');
    assert.equal(audioMimeForPath('/x/a.opus'), 'audio/ogg');
    assert.equal(audioMimeForPath('/x/a.unknown'), 'application/octet-stream');
  });
});
