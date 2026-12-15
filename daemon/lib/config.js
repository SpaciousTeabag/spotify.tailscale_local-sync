/**
 * Configuration resolution.
 *
 * Precedence (low to high): built-in defaults -> config.json -> LOCALSYNC_* env
 * vars -> command line flags. Relative paths from a config file resolve against
 * that file; paths from env/CLI resolve against the working directory.
 */

import { homedir, hostname } from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { ConfigError } from './errors.js';

export const DEFAULT_AUDIO_EXTENSIONS = [
  '.mp3',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.opus',
  '.wav',
  '.wma',
  '.aiff',
  '.aif',
  '.ape',
  '.wv',
];

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'];

export function buildDefaults(overrides = {}) {
  return {
    // 8080 is the most contested port on a gaming PC (Steam's CEF debug server,
    // dev servers, other apps). Something obscure avoids that entirely.
    port: 47821,
    // Loopback by default: guests reach the daemon through Tailscale Serve on
    // HTTPS, so nothing needs to listen on the tailnet directly. Set 0.0.0.0 to
    // allow direct http://<host>:<port> access.
    bind: '127.0.0.1',
    musicDirs: [],
    cacheDir: '.cache',
    nodeName: sanitizeNodeName(hostname()),
    watch: true,
    allowOrigins: ['*'],
    extensions: DEFAULT_AUDIO_EXTENSIONS,
    scanConcurrency: 4,
    logLevel: 'info',
    wsPath: '/ws',
    // HTTPS front for guests: `tailscale serve --https=<servePort>` and the
    // MagicDNS name guests should use (e.g. obz-laptop.tailbef6a.ts.net).
    servePort: 8443,
    publicHost: '',
    ...overrides,
  };
}

/**
 * Parse `process.argv.slice(2)`-style tokens into an options object.
 * @param {string[]} argv
 */
export function parseArgs(argv = []) {
  /** @type {Record<string, any>} */
  const options = { musicDirs: [] };
  const unknown = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    const [flag, inlineValue] = token.includes('=') ? token.split(/=(.*)/s, 2) : [token, undefined];
    const takeValue = (name) => {
      if (inlineValue !== undefined) return inlineValue;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new ConfigError(`Flag ${name} requires a value`, [`Example: ${name} 8080`]);
      }
      i += 1;
      return next;
    };

    switch (flag) {
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '--print-config':
        options.printConfig = true;
        break;
      case '--open':
        options.open = true;
        break;
      case '-p':
      case '--port':
        options.port = takeValue('--port');
        break;
      case '-b':
      case '--bind':
        options.bind = takeValue('--bind');
        break;
      case '-m':
      case '--music':
        options.musicDirs.push(...takeValue('--music').split(';').flatMap((part) => part.split(',')).filter(Boolean));
        break;
      case '--cache':
        options.cacheDir = takeValue('--cache');
        break;
      case '--name':
        options.nodeName = takeValue('--name');
        break;
      case '--log':
        options.logLevel = takeValue('--log');
        break;
      case '--watch':
        options.watch = true;
        break;
      case '--no-watch':
        options.watch = false;
        break;
      case '-c':
      case '--config':
        options.configPath = takeValue('--config');
        break;
      default:
        if (flag.startsWith('-')) unknown.push(flag);
        break;
    }
  }

  if (unknown.length) {
    throw new ConfigError(`Unknown flag${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}`, ['Run with --help to see supported flags.']);
  }
  return options;
}

/**
 * Read + parse a config file.
 * @param {string} filePath absolute path
 */
export function readConfigFile(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new ConfigError(`Config file not found: ${filePath}`, ['Copy config.example.json to config.json, or pass --music <dir> instead.']);
    }
    throw new ConfigError(`Could not read config file: ${filePath}`, [error.message]);
  }
  let parsed;
  try {
    parsed = JSON.parse(stripBom(raw));
  } catch (error) {
    throw new ConfigError(`Config file is not valid JSON: ${filePath}`, [error.message]);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigError(`Config file must contain a JSON object: ${filePath}`);
  }
  return parsed;
}

/** @param {string} value */
function stripBom(value) {
  return value.charCodeAt(0) === 0xfeff ? value.slice(1) : value;
}

/**
 * Merge every source into one validated config object.
 * @param {{fileConfig?: object, env?: Record<string,string|undefined>, argvOptions?: object,
 *          baseDir: string, fileBaseDir?: string, checkPaths?: boolean}} input
 */
export function resolveConfig({ fileConfig = {}, env = {}, argvOptions = {}, baseDir, fileBaseDir, checkPaths = true }) {
  const config = buildDefaults();
  const fromFile = fileBaseDir ?? baseDir;

  // ---- config.json -------------------------------------------------------
  for (const key of ['port', 'bind', 'cacheDir', 'nodeName', 'watch', 'allowOrigins', 'extensions', 'scanConcurrency', 'logLevel', 'wsPath', 'servePort', 'publicHost']) {
    if (fileConfig[key] !== undefined) config[key] = fileConfig[key];
  }
  if (fileConfig.musicDirs !== undefined) {
    config.musicDirs = asStringArray(fileConfig.musicDirs).map((dir) => path.resolve(fromFile, dir));
  }

  // ---- environment -------------------------------------------------------
  if (env.LOCALSYNC_PORT) config.port = env.LOCALSYNC_PORT;
  if (env.LOCALSYNC_BIND) config.bind = env.LOCALSYNC_BIND;
  if (env.LOCALSYNC_CACHE_DIR) config.cacheDir = path.resolve(baseDir, env.LOCALSYNC_CACHE_DIR);
  if (env.LOCALSYNC_NODE_NAME) config.nodeName = env.LOCALSYNC_NODE_NAME;
  if (env.LOCALSYNC_LOG_LEVEL) config.logLevel = env.LOCALSYNC_LOG_LEVEL;
  if (env.LOCALSYNC_SCAN_CONCURRENCY) config.scanConcurrency = env.LOCALSYNC_SCAN_CONCURRENCY;
  if (env.LOCALSYNC_ALLOW_ORIGINS) config.allowOrigins = env.LOCALSYNC_ALLOW_ORIGINS.split(',').map((s) => s.trim()).filter(Boolean);
  if (env.LOCALSYNC_WATCH) config.watch = !/^(0|false|no|off)$/i.test(env.LOCALSYNC_WATCH);
  if (env.LOCALSYNC_MUSIC_DIRS) {
    config.musicDirs = env.LOCALSYNC_MUSIC_DIRS.split(path.delimiter).filter(Boolean).map((dir) => path.resolve(baseDir, dir));
  }

  // ---- CLI ---------------------------------------------------------------
  if (argvOptions.port !== undefined) config.port = argvOptions.port;
  if (argvOptions.bind !== undefined) config.bind = argvOptions.bind;
  if (argvOptions.cacheDir !== undefined) config.cacheDir = path.resolve(baseDir, argvOptions.cacheDir);
  if (argvOptions.nodeName !== undefined) config.nodeName = argvOptions.nodeName;
  if (argvOptions.logLevel !== undefined) config.logLevel = argvOptions.logLevel;
  if (argvOptions.watch !== undefined) config.watch = argvOptions.watch;
  if (argvOptions.servePort !== undefined) config.servePort = Number(argvOptions.servePort);
  if (argvOptions.publicHost !== undefined) config.publicHost = String(argvOptions.publicHost).trim();
  if (Array.isArray(argvOptions.allowOrigins) && argvOptions.allowOrigins.length) config.allowOrigins = argvOptions.allowOrigins;
  if (Array.isArray(argvOptions.extensions) && argvOptions.extensions.length) config.extensions = argvOptions.extensions;
  if (Array.isArray(argvOptions.musicDirs) && argvOptions.musicDirs.length) {
    config.musicDirs = argvOptions.musicDirs.map((dir) => path.resolve(baseDir, dir));
  }

  // ---- normalize ---------------------------------------------------------
  config.port = Number(config.port);
  config.servePort = Number(config.servePort);
  config.publicHost = sanitizePublicHost(config.publicHost);
  config.scanConcurrency = Number(config.scanConcurrency);
  config.cacheDir = path.resolve(baseDir, String(config.cacheDir));
  config.musicDirs = dedupePaths(config.musicDirs);
  config.nodeName = sanitizeNodeName(config.nodeName);
  config.extensions = [...new Set(asStringArray(config.extensions).map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`)))];
  config.allowOrigins = asStringArray(config.allowOrigins);
  config.watch = Boolean(config.watch);

  validateConfig(config, { checkPaths });
  return config;
}

/**
 * @param {object} config
 * @param {{checkPaths?: boolean}} [options]
 */
export function validateConfig(config, { checkPaths = true } = {}) {
  const problems = [];

  // Port 0 means "let the OS pick a free port"; the daemon logs the real one.
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    problems.push(`port must be an integer between 1 and 65535 (got ${JSON.stringify(config.port)})`);
  }
  if (typeof config.bind !== 'string' || !config.bind.trim()) {
    problems.push('bind must be a non-empty address such as 0.0.0.0 or 100.64.0.1');
  }
  if (!Array.isArray(config.musicDirs) || config.musicDirs.length === 0) {
    problems.push('musicDirs is empty: tell me where your local music lives');
  }
  if (!Number.isInteger(config.scanConcurrency) || config.scanConcurrency < 1 || config.scanConcurrency > 32) {
    problems.push('scanConcurrency must be an integer between 1 and 32');
  }
  if (!Number.isInteger(config.servePort) || config.servePort < 1 || config.servePort > 65535) {
    problems.push('servePort must be an integer between 1 and 65535');
  }
  if (config.servePort === config.port) {
    problems.push(
      `servePort (${config.servePort}) must differ from port (${config.port}): Tailscale Serve terminates TLS on its port ` +
        'and forwards to the daemon on another one. If both share a port, the daemon answers TLS with plain HTTP and ' +
        'the guest link fails.',
    );
  }
  if (!LOG_LEVELS.includes(config.logLevel)) {
    problems.push(`logLevel must be one of ${LOG_LEVELS.join(', ')}`);
  }
  if (!config.extensions.length) {
    problems.push('extensions must list at least one audio extension');
  }
  if (!Array.isArray(config.allowOrigins) || config.allowOrigins.length === 0) {
    problems.push('allowOrigins must contain at least one entry ("*" allows every origin)');
  }

  if (checkPaths) {
    for (const dir of config.musicDirs) {
      let stat;
      try {
        stat = fs.statSync(dir);
      } catch {
        problems.push(`music directory does not exist: ${dir}`);
        continue;
      }
      if (!stat.isDirectory()) problems.push(`music path is not a directory: ${dir}`);
    }
  }

  if (problems.length) {
    throw new ConfigError(
      `Invalid configuration:\n  - ${problems.join('\n  - ')}`,
      [
        'Create config.json from config.example.json and set "musicDirs" to your local music folders.',
        'Or pass one or more --music <dir> flags.',
      ],
    );
  }
}

/**
 * Load config from flags + optional config.json.
 * @param {{argv?: string[], env?: Record<string,string|undefined>, cwd?: string, checkPaths?: boolean}} input
 */
export function loadConfig({ argv = [], env = process.env, cwd = process.cwd(), checkPaths = true } = {}) {
  const argvOptions = parseArgs(argv);
  const configPath = argvOptions.configPath
    ? path.resolve(cwd, argvOptions.configPath)
    : path.join(cwd, 'config.json');

  let fileConfig = {};
  let fileBaseDir = cwd;
  if (fs.existsSync(configPath)) {
    fileConfig = readConfigFile(configPath);
    fileBaseDir = path.dirname(configPath);
  } else if (argvOptions.configPath) {
    throw new ConfigError(`Config file not found: ${configPath}`, ['Check the --config path.']);
  }

  const config = resolveConfig({
    fileConfig,
    env,
    argvOptions,
    baseDir: cwd,
    fileBaseDir,
    checkPaths,
  });

  return { config, configPath: fs.existsSync(configPath) ? configPath : null, argvOptions, fileConfig };
}

/**
 * Create a starter config.json when the app is launched for the first time (a
 * portable copy has none). Points at the user's Music folder so the daemon has
 * something valid to index.
 * @param {string} directory
 * @param {{logger?: object}} [options]
 */
export function ensureConfigFile(directory, { logger } = {}) {
  const file = path.join(directory, 'config.json');
  if (fs.existsSync(file)) return { created: false, path: file };

  const musicDir = path.join(homedir(), 'Music');
  try {
    fs.mkdirSync(musicDir, { recursive: true });
  } catch {
    /* the validation step will report it if this really failed */
  }

  const starter = configForDisplay({
    ...buildDefaults(),
    musicDirs: [musicDir],
  });
  try {
    fs.writeFileSync(file, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
  } catch (error) {
    logger?.warn?.(`could not create ${file}: ${error.message}`);
    return { created: false, path: file };
  }
  logger?.info?.(`first run: created ${file} (indexing ${musicDir})`);
  return { created: true, path: file };
}

/**
 * Rewrite one key in an existing config.json, preserving everything else.
 * @param {string|null} configPath
 * @param {string} key
 * @param {unknown} value
 * @returns {boolean}
 */
export function persistConfigValue(configPath, key, value) {
  if (!configPath) return false;
  try {
    const parsed = JSON.parse(stripBom(fs.readFileSync(configPath, 'utf8')));
    parsed[key] = value;
    fs.writeFileSync(configPath, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

/**
 * Rewrite the `musicDirs` array in an existing config.json, preserving every
 * other key the user may have set.
 * @param {string|null} configPath
 * @param {string[]} dirs
 * @returns {boolean} whether the file was written
 */
export function persistMusicDirs(configPath, dirs) {
  return persistConfigValue(configPath, 'musicDirs', dirs);
}

/** Public-safe copy of the config (no secrets exist, but keeps output tidy). */
export function configForDisplay(config) {
  return {
    port: config.port,
    bind: config.bind,
    musicDirs: config.musicDirs,
    cacheDir: config.cacheDir,
    nodeName: config.nodeName,
    watch: config.watch,
    allowOrigins: config.allowOrigins,
    extensions: config.extensions,
    scanConcurrency: config.scanConcurrency,
    logLevel: config.logLevel,
    wsPath: config.wsPath,
    servePort: config.servePort,
    publicHost: config.publicHost,
  };
}

export function helpText() {
  return `tailscale-local-sync daemon

Usage: node daemon/index.js [options]

Options:
  -m, --music <dir>     Folder to index (repeatable, or comma/semicolon separated)
  -p, --port <n>        HTTP/WebSocket port (default 8080)
  -b, --bind <addr>     Bind address (default 0.0.0.0; use your 100.x address for tailnet-only)
  -c, --config <path>   Config file to load (default ./config.json if present)
      --cache <dir>     Cache folder for the index + cover art (default .cache)
      --name <name>     Node name announced to guests (default: hostname)
      --no-watch        Disable filesystem watching
      --log <level>     error | warn | info | debug (default info)
      --print-config    Print the resolved config as JSON and exit
      --open            Open the control panel in your browser after starting
  -h, --help            Show this help

Environment variables (same meaning, overridden by flags):
  LOCALSYNC_PORT, LOCALSYNC_BIND, LOCALSYNC_MUSIC_DIRS (; separated),
  LOCALSYNC_CACHE_DIR, LOCALSYNC_NODE_NAME, LOCALSYNC_WATCH,
  LOCALSYNC_ALLOW_ORIGINS (comma separated), LOCALSYNC_LOG_LEVEL,
  LOCALSYNC_SCAN_CONCURRENCY`;
}

/** Keep only characters that are safe in a MagicDNS hostname context. */
export function sanitizeNodeName(value) {  const cleaned = sanitizeNodeNamePart(value);
  if (cleaned) return cleaned;
  return sanitizeNodeNamePart(hostname()) || 'local-sync-host';
}

function sanitizeNodeNamePart(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63);
}

/**
 * Accept whatever the user pastes ("https://obz-laptop.tailbef6a.ts.net:8443/")
 * and keep just `host[:port]`.
 * @param {unknown} value
 */
export function sanitizePublicHost(value) {
  if (typeof value !== 'string') return '';
  return value
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '')
    .replace(/[^A-Za-z0-9.:\-]/g, '')
    .slice(0, 255);
}

function asStringArray(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim());
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return [];
}

function dedupePaths(paths) {
  const seen = new Set();
  const out = [];
  for (const entry of paths) {
    const resolved = path.resolve(entry);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
  }
  return out;
}
