/**
 * Builds real (tiny) audio files in memory so the library indexer can be tested
 * without shipping binary fixtures. The MP3 carries a valid ID3v2.3 tag with
 * optional cover art; the WAV carries RIFF INFO tags.
 */

const MP3_FRAME_BYTES = 417; // MPEG1 Layer III, 128 kbps, 44.1 kHz, no padding
const MP3_FRAME_SECONDS = 1152 / 44100;

/** 1x1 transparent PNG. */
export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64',
);

function syncsafe(size) {
  return Buffer.from([(size >> 21) & 0x7f, (size >> 14) & 0x7f, (size >> 7) & 0x7f, size & 0x7f]);
}

function textPayload(text, encoding) {
  if (encoding === 'utf16') {
    return Buffer.concat([Buffer.from([0x01, 0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
  }
  return Buffer.concat([Buffer.from([0x00]), Buffer.from(text, 'latin1')]);
}

function id3Frame(id, payload) {
  const header = Buffer.alloc(10);
  header.write(id, 0, 'latin1');
  header.writeUInt32BE(payload.length, 4);
  header.writeUInt16BE(0, 8);
  return Buffer.concat([header, payload]);
}

function apicPayload(png) {
  return Buffer.concat([
    Buffer.from([0x00]), // ISO-8859-1
    Buffer.from('image/png\0', 'latin1'),
    Buffer.from([0x03]), // front cover
    Buffer.from([0x00]), // empty description
    png,
  ]);
}

/**
 * @param {{title?: string, artist?: string, album?: string, frames?: number,
 *          cover?: Buffer|null, encoding?: 'latin1'|'utf16', genre?: string}} [options]
 * @returns {Buffer}
 */
export function makeMp3({ title = 'Test Track', artist = 'Test Artist', album = 'Test Album', frames = 40, cover = null, encoding = 'latin1', genre = 'Rock' } = {}) {
  const framesOut = [];
  if (title) framesOut.push(id3Frame('TIT2', textPayload(title, encoding)));
  if (artist) framesOut.push(id3Frame('TPE1', textPayload(artist, encoding)));
  if (album) framesOut.push(id3Frame('TALB', textPayload(album, encoding)));
  if (genre) framesOut.push(id3Frame('TCON', textPayload(genre, encoding)));
  if (cover) framesOut.push(id3Frame('APIC', apicPayload(cover)));

  const tagBody = Buffer.concat(framesOut);
  const header = Buffer.alloc(10);
  header.write('ID3', 0, 'latin1');
  header[3] = 0x03; // version 2.3
  header[4] = 0x00;
  header[5] = 0x00; // flags
  syncsafe(tagBody.length).copy(header, 6);

  const audio = Buffer.alloc(MP3_FRAME_BYTES * frames);
  for (let i = 0; i < frames; i += 1) {
    const offset = i * MP3_FRAME_BYTES;
    audio[offset] = 0xff;
    audio[offset + 1] = 0xfb;
    audio[offset + 2] = 0x90;
    audio[offset + 3] = 0x04;
  }

  return Buffer.concat([header, tagBody, audio]);
}

/** Expected duration of makeMp3 output in milliseconds. */
export function mp3DurationMs(frames = 40) {
  return Math.round(frames * MP3_FRAME_SECONDS * 1000);
}

function riffChunk(id, body) {
  const header = Buffer.alloc(8);
  header.write(id, 0, 'latin1');
  header.writeUInt32LE(body.length, 4);
  const padded = body.length % 2 === 1 ? Buffer.concat([body, Buffer.from([0])]) : body;
  return Buffer.concat([header, padded]);
}

function infoField(id, value) {
  const body = Buffer.concat([Buffer.from(value, 'latin1'), Buffer.from([0])]);
  return riffChunk(id, body);
}

/**
 * @param {{title?: string, artist?: string, album?: string, seconds?: number}} [options]
 * @returns {Buffer}
 */
export function makeWav({ title = 'Wav Track', artist = 'Wav Artist', album = 'Wav Album', seconds = 0.5 } = {}) {
  const sampleRate = 8000;
  const channels = 1;
  const bitsPerSample = 16;
  const sampleCount = Math.max(1, Math.round(sampleRate * seconds));
  const dataSize = sampleCount * channels * (bitsPerSample / 8);

  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); // PCM
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 8);
  fmt.writeUInt16LE(channels * (bitsPerSample / 8), 12);
  fmt.writeUInt16LE(bitsPerSample, 14);

  const infoBody = Buffer.concat([infoField('INAM', title), infoField('IART', artist), infoField('IPRD', album)]);
  const info = riffChunk('LIST', Buffer.concat([Buffer.from('INFO', 'latin1'), infoBody]));

  const data = riffChunk('data', Buffer.alloc(dataSize));
  const body = Buffer.concat([Buffer.from('WAVE', 'latin1'), riffChunk('fmt ', fmt), info, data]);

  const header = Buffer.alloc(8);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(body.length, 4);

  return Buffer.concat([header, body]);
}

/**
 * Deterministic pseudo-random bytes for range-request assertions.
 * @param {number} length
 */
export function makeNoise(length) {
  const buffer = Buffer.alloc(length);
  for (let i = 0; i < length; i += 1) buffer[i] = (i * 37 + 11) % 256;
  return buffer;
}
