/** Shared helpers: temp library dirs and an in-process daemon for HTTP tests. */

import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../../daemon/lib/config.js';
import { nullLogger } from '../../daemon/lib/logger.js';
import { startDaemon } from '../../daemon/server.js';
import { makeMp3, makeWav, TINY_PNG } from './fixtures.js';

/** Root for throwaway test data, kept inside the repo (and git-ignored). */
export const TMP_ROOT = path.join(process.cwd(), 'test', '.tmp');

/**
 * @param {Record<string, Buffer|string>} files relative path -> contents
 * @returns {Promise<string>} absolute directory
 */
export async function makeTempMusicDir(files) {
  await mkdir(TMP_ROOT, { recursive: true });
  const dir = await mkdtemp(path.join(TMP_ROOT, 'lib-'));
  for (const [relPath, contents] of Object.entries(files)) {
    const target = path.join(dir, relPath);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, contents);
  }
  return dir;
}

/** A convenient default library with tagged, untagged and WAV tracks. */
export async function makeDefaultLibrary() {
  return makeTempMusicDir({
    'Artist One/Album A/01 - First Song.mp3': makeMp3({
      title: 'First Song',
      artist: 'Artist One',
      album: 'Album A',
      cover: TINY_PNG,
      frames: 60,
    }),
    'Artist One/Album A/02 - Second Song.mp3': makeMp3({
      title: 'Second Song',
      artist: 'Artist One',
      album: 'Album A',
      frames: 40,
    }),
    'Artist Two/Untagged Track.mp3': makeMp3({ title: '', artist: '', album: '' }),
    'Loose Files/Live Recording.wav': makeWav({ title: 'Live Recording', artist: 'Wav Artist', album: 'Wav Album' }),
    'notes.txt': 'not audio, must be ignored',
  });
}

/**
 * @param {{musicDirs: string[], watch?: boolean, allowOrigins?: string[], port?: number,
 *          extraConfig?: object, setupOptions?: object, configPath?: string|null,
 *          quitDaemon?: (() => void)|null}} options
 */
export async function startTestDaemon({
  musicDirs,
  watch = false,
  allowOrigins = ['*'],
  port = 0,
  extraConfig = {},
  setupOptions = {},
  hubOptions = {},
  configPath = null,
  quitDaemon = null,
}) {
  const tmpBase = await mkdtemp(path.join(TMP_ROOT, 'daemon-'));
  const config = resolveConfig({
    fileConfig: extraConfig,
    argvOptions: { port, musicDirs, watch, allowOrigins },
    env: {},
    baseDir: tmpBase,
    checkPaths: true,
  });
  const daemon = await startDaemon({ config, logger: nullLogger, hubOptions, setupOptions, configPath, quitDaemon });
  const baseUrl = `http://127.0.0.1:${daemon.port}`;

  return {
    ...daemon,
    config,
    baseUrl,
    wsUrl: `ws://127.0.0.1:${daemon.port}/ws`,
    async dispose() {
      await daemon.close();
      await rm(tmpBase, { recursive: true, force: true });
    },
  };
}

export async function cleanupTempRoot() {
  await rm(TMP_ROOT, { recursive: true, force: true });
}

export { os };
