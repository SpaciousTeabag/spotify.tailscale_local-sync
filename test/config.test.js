import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_AUDIO_EXTENSIONS,
  helpText,
  loadConfig,
  parseArgs,
  resolveConfig,
  sanitizeNodeName,
  validateConfig,
} from '../daemon/lib/config.js';
import { ConfigError } from '../daemon/lib/errors.js';
import { TMP_ROOT } from './helpers/harness.js';

let baseDir;
let musicDir;

before(async () => {
  await mkdir(TMP_ROOT, { recursive: true });
  baseDir = await mkdtemp(path.join(TMP_ROOT, 'config-'));
  musicDir = path.join(baseDir, 'music');
  await mkdir(musicDir, { recursive: true });
});

after(async () => {
  await rm(baseDir, { recursive: true, force: true });
});

describe('parseArgs', () => {
  it('parses flags with separate and inline values', () => {
    const options = parseArgs(['--port', '9000', '--bind=127.0.0.1', '--no-watch', '--log', 'debug']);
    assert.equal(options.port, '9000');
    assert.equal(options.bind, '127.0.0.1');
    assert.equal(options.watch, false);
    assert.equal(options.logLevel, 'debug');
  });

  it('collects repeated and comma separated --music flags', () => {
    const options = parseArgs(['--music', 'C:\\a', '-m', 'C:\\b,C:\\c']);
    assert.deepEqual(options.musicDirs, ['C:\\a', 'C:\\b', 'C:\\c']);
  });

  it('rejects unknown flags', () => {
    assert.throws(() => parseArgs(['--nope']), ConfigError);
  });

  it('rejects a flag without a value', () => {
    assert.throws(() => parseArgs(['--port']), ConfigError);
  });
});

describe('resolveConfig', () => {
  it('applies defaults', () => {
    const config = resolveConfig({ argvOptions: { musicDirs: [musicDir] }, env: {}, baseDir });
    assert.equal(config.port, 47821);
    assert.equal(config.bind, '127.0.0.1', 'loopback by default: guests use Tailscale Serve');
    assert.deepEqual(config.extensions, DEFAULT_AUDIO_EXTENSIONS);
    assert.deepEqual(config.allowOrigins, ['*']);
    assert.equal(config.wsPath, '/ws');
    assert.equal(config.watch, true);
  });

  it('requires at least one music directory', () => {
    assert.throws(() => resolveConfig({ argvOptions: {}, env: {}, baseDir }), /musicDirs is empty/);
  });

  it('layers env over the config file and flags over env', () => {
    const config = resolveConfig({
      fileConfig: { port: 7000, musicDirs: ['music'] },
      env: { LOCALSYNC_PORT: '7100' },
      argvOptions: { port: '7200' },
      baseDir,
      fileBaseDir: baseDir,
    });
    assert.equal(config.port, 7200);
    assert.deepEqual(config.musicDirs, [path.join(baseDir, 'music')]);
  });

  it('resolves file-relative music dirs against the config file', () => {
    const config = resolveConfig({
      fileConfig: { musicDirs: ['./tunes', '../outside'] },
      env: {},
      argvOptions: {},
      baseDir,
      fileBaseDir: path.join(baseDir, 'nested'),
      checkPaths: false,
    });
    assert.deepEqual(config.musicDirs, [path.resolve(baseDir, 'nested', 'tunes'), path.resolve(baseDir, 'nested', '../outside')]);
  });

  it('deduplicates music dirs case-insensitively on Windows', () => {
    const config = resolveConfig({
      argvOptions: { musicDirs: [musicDir, musicDir.toUpperCase()] },
      env: {},
      baseDir,
    });
    assert.equal(config.musicDirs.length, 1);
  });

  it('rejects a bad port', () => {
    assert.throws(
      () => resolveConfig({ argvOptions: { musicDirs: [musicDir] }, env: { LOCALSYNC_PORT: '99999' }, baseDir }),
      /port must be an integer/,
    );
  });

  it('rejects the daemon and Serve sharing one port', () => {
    assert.throws(
      () =>
        resolveConfig({
          fileConfig: { servePort: 47821 },
          argvOptions: { musicDirs: [musicDir] },
          env: {},
          baseDir,
        }),
      /servePort \(47821\) must differ from port/,
    );
  });

  it('rejects a missing music directory when paths are checked', () => {
    assert.throws(
      () => resolveConfig({ argvOptions: { musicDirs: [path.join(baseDir, 'nope')] }, env: {}, baseDir }),
      /does not exist/,
    );
    const lenient = resolveConfig({
      argvOptions: { musicDirs: [path.join(baseDir, 'nope')] },
      env: {},
      baseDir,
      checkPaths: false,
    });
    assert.equal(lenient.musicDirs.length, 1);
  });

  it('parses allowOrigins and watch from the environment', () => {
    const config = resolveConfig({
      argvOptions: { musicDirs: [musicDir] },
      env: { LOCALSYNC_ALLOW_ORIGINS: 'https://a.test, https://b.test', LOCALSYNC_WATCH: 'false' },
      baseDir,
    });
    assert.deepEqual(config.allowOrigins, ['https://a.test', 'https://b.test']);
    assert.equal(config.watch, false);
  });
});

describe('validateConfig', () => {
  it('reports every problem at once', () => {
    assert.throws(
      () =>
        validateConfig({
          port: -1,
          bind: '',
          musicDirs: [],
          cacheDir: '.cache',
          nodeName: 'x',
          watch: true,
          allowOrigins: [],
          extensions: [],
          scanConcurrency: 0,
          logLevel: 'loud',
          wsPath: '/ws',
        }),
      (error) => error instanceof ConfigError && error.message.includes('port') && error.message.includes('logLevel'),
    );
  });
});

describe('sanitizeNodeName', () => {
  it('keeps DNS-friendly characters only', () => {
    assert.equal(sanitizeNodeName('My PC!'), 'My-PC');
    assert.equal(sanitizeNodeName('  desktop_01.local  '), 'desktop_01.local');
    assert.equal(sanitizeNodeName(''), sanitizeNodeName(''));
  });

  it('falls back to the machine hostname', () => {
    const fallback = sanitizeNodeName(undefined);
    assert.ok(fallback.length > 0);
    assert.match(fallback, /^[A-Za-z0-9._-]+$/);
  });
});

describe('loadConfig', () => {
  it('reads config.json from the working directory', async () => {
    const dir = await mkdtemp(path.join(TMP_ROOT, 'load-'));
    await mkdir(path.join(dir, 'audio'), { recursive: true });
    await writeFile(path.join(dir, 'config.json'), JSON.stringify({ port: 8123, musicDirs: ['audio'] }), 'utf8');

    const { config, configPath } = loadConfig({ argv: [], env: {}, cwd: dir });
    assert.equal(config.port, 8123);
    assert.deepEqual(config.musicDirs, [path.join(dir, 'audio')]);
    assert.equal(configPath, path.join(dir, 'config.json'));
    await rm(dir, { recursive: true, force: true });
  });

  it('explains a missing explicit config file', () => {
    assert.throws(
      () => loadConfig({ argv: ['--config', path.join(baseDir, 'missing.json')], env: {}, cwd: baseDir }),
      /Config file not found/,
    );
  });

  it('reports invalid JSON clearly', async () => {
    const dir = await mkdtemp(path.join(TMP_ROOT, 'badjson-'));
    await writeFile(path.join(dir, 'config.json'), '{ nope', 'utf8');
    assert.throws(() => loadConfig({ argv: [], env: {}, cwd: dir }), /not valid JSON/);
    await rm(dir, { recursive: true, force: true });
  });

  it('accepts a BOM-prefixed config file', async () => {
    const dir = await mkdtemp(path.join(TMP_ROOT, 'bom-'));
    await mkdir(path.join(dir, 'audio'), { recursive: true });
    await writeFile(path.join(dir, 'config.json'), `\uFEFF${JSON.stringify({ musicDirs: ['audio'] })}`, 'utf8');
    const { config } = loadConfig({ argv: [], env: {}, cwd: dir });
    assert.equal(config.port, 47821);
    await rm(dir, { recursive: true, force: true });
  });
});

describe('helpText', () => {
  it('documents the music flag and env vars', () => {
    const text = helpText();
    assert.match(text, /--music/);
    assert.match(text, /LOCALSYNC_MUSIC_DIRS/);
  });
});
