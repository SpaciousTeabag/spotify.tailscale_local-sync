/**
 * Generates a tiny demo library (two tagged MP3s with cover art + one WAV) so
 * the daemon can be exercised without pointing it at real music.
 *
 *   node scripts/make-demo-library.mjs test/.tmp/demo-library
 *   pnpm start -- --music test/.tmp/demo-library
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { makeMp3, makeWav, TINY_PNG } from '../test/helpers/fixtures.js';

const target = path.resolve(process.argv[2] ?? 'demo-library');
const album = path.join(target, 'Neon Drive', 'Album One');
const loose = path.join(target, 'Loose');

mkdirSync(album, { recursive: true });
mkdirSync(loose, { recursive: true });

writeFileSync(
  path.join(album, '01 - Midnight Run.mp3'),
  makeMp3({ title: 'Midnight Run', artist: 'Neon Drive', album: 'Album One', frames: 80, cover: TINY_PNG }),
);
writeFileSync(
  path.join(album, '02 - Afterglow.mp3'),
  makeMp3({ title: 'Afterglow', artist: 'Neon Drive', album: 'Album One', frames: 60 }),
);
writeFileSync(
  path.join(loose, 'Bootleg Tape.wav'),
  makeWav({ title: 'Bootleg Tape', artist: 'Unknown', album: 'Bootlegs' }),
);

console.log(`Demo library created in ${target}`);
console.log('Start the daemon with:');
console.log(`  pnpm start -- --music "${target}"`);
