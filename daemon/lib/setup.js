/**
 * Host-side setup automation behind the control panel.
 *
 * Everything here runs on the host, as the logged-in user:
 *  - copy the extension into Spicetify and register it in config-xpui.ini
 *  - run `spicetify apply` (refusing while Spotify is open)
 *  - configure `tailscale serve` so guests get a real HTTPS/WSS origin
 *  - work out the guest link to hand out
 *
 * Child processes go through an injectable `exec` so the logic is testable.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizePublicHost } from './config.js';

export const EXTENSION_NAME = 'local-sync.js';
const TAILSCALE_CACHE_MS = 60_000;
const SPOTIFY_CACHE_MS = 5_000;
const SERVE_CACHE_MS = 8_000;

/**
 * Run a command and capture its output.
 * @param {string} command
 * @param {string[]} args
 * @param {{timeoutMs?: number, cwd?: string}} [options]
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
export function defaultExec(command, args, { timeoutMs = 20_000, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { cwd, windowsHide: true });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: error.message });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
      finish({ code: -1, stdout, stderr: `${stderr}\ntimed out after ${timeoutMs}ms`.trim() });
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: `${stderr}\n${error.message}`.trim() }));
    child.on('close', (code) => finish({ code: code ?? -1, stdout, stderr }));
  });
}

function detectEol(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

/**
 * Read the `extensions` value from a Spicetify config, if present.
 * @param {string} text
 * @returns {string[] | null}
 */
export function parseExtensionList(text) {
  const match = /^\s*extensions\s*=\s*(.*)$/m.exec(text);
  if (!match) return null;
  return match[1]
    .split('|')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Return config text with `name` added to the `extensions` list, preserving
 * line endings and every other line byte-for-byte where possible.
 * @param {string} text
 * @param {string} name
 * @returns {{text: string, changed: boolean, list: string[]}}
 */
export function withExtension(text, name) {
  const eol = detectEol(text);
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => /^\s*extensions\s*=/.test(line));
  if (index === -1) {
    lines.push(`extensions            = ${name}`);
    return { text: lines.join(eol), changed: true, list: [name] };
  }
  const current = parseExtensionList(lines[index]) ?? [];
  if (current.includes(name)) return { text, changed: false, list: current };
  const list = [...current, name];
  lines[index] = `extensions            = ${list.join('|')}`;
  return { text: lines.join(eol), changed: true, list };
}

function fileHash(filePath) {
  try {
    return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch {
    return null;
  }
}

function fileExists(filePath) {
  try {
    return Boolean(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Copy a file over a target that may be held open by another process (Spotify
 * maps the extension while it runs). A direct copy fails with EPERM in that case;
 * writing beside it and renaming sometimes succeeds because rename only needs
 * delete-sharing.
 * @param {string} sourceFile
 * @param {string} targetPath
 * @returns {{ok: true, viaTemp?: boolean} | {ok: false, code: string, message: string}}
 */
export function writeFileWithRetry(sourceFile, targetPath) {
  try {
    fs.copyFileSync(sourceFile, targetPath);
    return { ok: true };
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
  }

  const temp = `${targetPath}.new-${process.pid}`;
  try {
    fs.copyFileSync(sourceFile, temp);
    fs.renameSync(temp, targetPath);
    return { ok: true, viaTemp: true };
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {
      /* nothing to clean up */
    }
    return { ok: false, code: error.code ?? 'EPERM', message: error.message };
  }
}

/**
 * Turn a write failure into something a human can act on.
 * @param {{code?: string, running?: boolean, directory?: string, restricted?: boolean}} options
 */
export function describeWriteFailure({ code = '', running = false, directory = '', restricted = false } = {}) {
  if (restricted) {
    return 'This daemon cannot write to your Windows profile at all, so it was started in a restricted context ' +
      '(a sandboxed terminal, another user account, or as a service). Start Local Sync by double-clicking ' +
      '"Start Local Sync.cmd" in Explorer, then install again.';
  }
  if (running) {
    return 'Spotify currently has the extension file open. Quit Spotify completely (tray icon → Quit), then click Install again.';
  }
  if (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY') {
    return `Windows refused the write to ${directory || 'the Spicetify folder'}. Close Spotify and any antivirus scan of that file, then retry.`;
  }
  return `Could not write to ${directory || 'the Spicetify folder'} (${code || 'unknown error'}).`;
}

/**
 * @param {{config: object, extensionFile: string, logger?: object,
 *          exec?: typeof defaultExec, env?: Record<string,string|undefined>,
 *          fetchImpl?: typeof fetch, portProvider?: () => number}} options
 */
export function createSetupService({
  config,
  extensionFile,
  logger = { info() {}, warn() {}, error() {}, debug() {} },
  exec = defaultExec,
  env = process.env,
  fetchImpl = globalThis.fetch,
  portProvider = () => config.port,
  adminScript = '',
  autoScript = '',
  shortcutScript = '',
  serveScript = '',
}) {
  const settingsFile = path.join(config.cacheDir, 'panel-settings.json');

  const cache = {
    spotify: { at: 0, value: null },
    tailscale: { at: 0, value: null },
    serve: { at: 0, value: null },
  };

  function paths() {
    const appData = env.APPDATA ?? '';
    const spicetifyRoot = appData ? path.join(appData, 'spicetify') : '';
    const spotifyApps = appData ? path.join(appData, 'Spotify', 'Apps', 'xpui') : '';
    return {
      appData,
      spicetifyRoot,
      extensionsDir: spicetifyRoot ? path.join(spicetifyRoot, 'Extensions') : '',
      configFile: spicetifyRoot ? path.join(spicetifyRoot, 'config-xpui.ini') : '',
      spotifyApps,
      injectedFile: spotifyApps ? path.join(spotifyApps, 'extensions', EXTENSION_NAME) : '',
      indexHtml: spotifyApps ? path.join(spotifyApps, 'index.html') : '',
    };
  }

  function readSettings() {
    try {
      return JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    } catch {
      return {};
    }
  }

  function writeSettings(patch) {
    const next = { ...readSettings(), ...patch };
    fs.mkdirSync(config.cacheDir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify(next, null, 2), 'utf8');
    cache.serve.at = 0;
    return next;
  }

  function effectiveServePort() {
    const value = Number(readSettings().servePort);
    return Number.isInteger(value) && value > 0 ? value : config.servePort;
  }

  function effectivePublicHost() {
    const stored = sanitizePublicHost(readSettings().publicHost);
    if (stored) return stored;
    if (config.publicHost) return config.publicHost;
    return cache.tailscale.value?.dnsName ?? '';
  }

  function guestUrl() {
    const host = effectivePublicHost();
    if (!host) return null;
    const withPort = /:\d+$/.test(host) ? host : `${host}:${effectiveServePort()}`;
    return `https://${withPort}`;
  }

  async function spotifyRunning(force = false) {
    const now = Date.now();
    if (!force && cache.spotify.value !== null && now - cache.spotify.at < SPOTIFY_CACHE_MS) return cache.spotify.value;
    let running = false;
    if (process.platform === 'win32') {
      const result = await exec('tasklist', ['/FI', 'IMAGENAME eq Spotify.exe', '/NH'], { timeoutMs: 10_000 });
      running = /spotify\.exe/i.test(result.stdout);
    } else {
      const result = await exec('pgrep', ['-x', 'spotify'], { timeoutMs: 10_000 });
      running = result.code === 0;
    }
    cache.spotify = { at: now, value: running };
    return running;
  }

  async function detectTailscale(force = false) {
    const now = Date.now();
    if (!force && cache.tailscale.value && now - cache.tailscale.at < TAILSCALE_CACHE_MS) return cache.tailscale.value;
    const result = await exec('tailscale', ['status', '--json'], { timeoutMs: 15_000 });
    let value = { ok: false, dnsName: '', tailnet: '', error: '' };
    if (result.code === 0) {
      try {
        const parsed = JSON.parse(result.stdout);
        const dnsName = String(parsed?.Self?.DNSName ?? '').replace(/\.$/, '');
        value = {
          ok: Boolean(dnsName),
          dnsName,
          tailnet: String(parsed?.CurrentTailnet?.Name ?? ''),
          error: dnsName ? '' : 'Tailscale returned no MagicDNS name for this machine.',
        };
      } catch (error) {
        value.error = `could not parse tailscale status: ${error.message}`;
      }
    } else {
      value.error = (result.stderr || result.stdout || 'tailscale CLI unavailable').trim().split('\n')[0];
    }
    cache.tailscale = { at: now, value };
    return value;
  }

  async function probeServe(force = false) {
    // Resolve the MagicDNS name before building the probe URL. On a fresh
    // profile inspect()/goLive() reach here before any stored publicHost exists.
    if (!effectivePublicHost()) await detectTailscale();
    const url = guestUrl();
    if (!url) return { reachable: false, url: null, error: 'No guest host configured yet.' };
    const now = Date.now();
    if (!force && cache.serve.value && now - cache.serve.at < SERVE_CACHE_MS) return cache.serve.value;
    let value = { reachable: false, url, error: '' };
    try {
      const response = await fetchImpl(`${url}/health`, { signal: AbortSignal.timeout(5000) });
      const body = await response.json();
      value = body?.service === 'tailscale-local-sync'
        ? { reachable: true, url, error: '' }
        : { reachable: false, url, error: `Unexpected response (HTTP ${response.status}) at ${url}` };
    } catch (error) {
      value = { reachable: false, url, error: error?.name === 'TimeoutError' ? `Timed out reaching ${url}` : `Cannot reach ${url}: ${error.message}` };
    }
    cache.serve = { at: now, value };
    return value;
  }

  function extensionState() {
    const p = paths();
    const spicetifyInstalled = Boolean(p.spicetifyRoot) && fs.existsSync(p.spicetifyRoot);
    const inExtensionsDir = fileExists(path.join(p.extensionsDir, EXTENSION_NAME));
    let listed = false;
    if (fileExists(p.configFile)) {
      try {
        listed = (parseExtensionList(fs.readFileSync(p.configFile, 'utf8')) ?? []).includes(EXTENSION_NAME);
      } catch {
        listed = false;
      }
    }
    const injected = fileExists(p.injectedFile);
    let injectedCurrent = false;
    if (injected) injectedCurrent = fileHash(p.injectedFile) === fileHash(extensionFile);
    return {
      spicetifyInstalled,
      inExtensionsDir,
      listed,
      injected,
      injectedCurrent,
      installed: inExtensionsDir && listed,
      extensionsDir: p.extensionsDir,
      sourceBytes: fileExists(extensionFile) ? fs.statSync(extensionFile).size : 0,
    };
  }

  async function inspect({ deep = false } = {}) {
    const serve = deep ? await probeServe(true) : await probeServe(false);
    return {
      ...extensionState(),
      guestUrl: guestUrl(),
      publicHost: effectivePublicHost(),
      servePort: effectiveServePort(),
      serveReachable: serve.reachable,
      serveError: serve.error || '',
      spotifyRunning: await spotifyRunning(),
      // False means this process cannot write to the user profile at all: the
      // daemon was started in a restricted context and installing will fail.
      writeAccess: profileWriteAccess(),
      role: role(),
      daemonPort: portProvider(),
      tailscale: cache.tailscale.value ?? (await detectTailscale()),
    };
  }

  let writeAccessCache = null;

  /**
   * Can this process write anywhere in the user's roaming profile? When it cannot,
   * the daemon was started with a restricted token (sandbox, service, other user)
   * and no amount of retrying will install the extension.
   */
  function profileWriteAccess() {
    if (writeAccessCache !== null) return writeAccessCache;
    const probeDir = env.APPDATA ? path.join(env.APPDATA, 'spicetify') : '';
    let ok = false;
    if (probeDir) {
      try {
        fs.mkdirSync(probeDir, { recursive: true });
        const probe = path.join(probeDir, `.local-sync-probe-${process.pid}`);
        fs.writeFileSync(probe, 'probe', 'utf8');
        fs.unlinkSync(probe);
        ok = true;
      } catch {
        ok = false;
      }
    }
    writeAccessCache = ok;
    if (!ok) logger.warn('this process cannot write to the user profile — it was started in a restricted context');
    return ok;
  }

  async function installExtension() {
    const p = paths();
    if (!p.extensionsDir) return { ok: false, message: 'APPDATA is not set, so Spicetify cannot be located.' };
    const target = path.join(p.extensionsDir, EXTENSION_NAME);

    try {
      fs.mkdirSync(p.extensionsDir, { recursive: true });
    } catch (error) {
      return { ok: false, message: describeWriteFailure({ code: error.code, directory: p.extensionsDir }) };
    }

    const written = writeFileWithRetry(extensionFile, target);
    if (!written.ok) {
      const running = await spotifyRunning(true);
      const restricted = !profileWriteAccess();
      logger.warn(`extension write failed (${written.code}); Spotify running: ${running}; restricted context: ${restricted}`);
      return {
        ok: false,
        locked: running,
        restricted,
        code: written.code,
        message: describeWriteFailure({ code: written.code, running, directory: p.extensionsDir, restricted }),
      };
    }

    let configChanged = false;
    let list = [];
    try {
      if (fileExists(p.configFile)) {
        const original = fs.readFileSync(p.configFile, 'utf8');
        const result = withExtension(original, EXTENSION_NAME);
        if (result.changed) fs.writeFileSync(p.configFile, result.text, 'utf8');
        configChanged = result.changed;
        list = result.list;
      }
    } catch (error) {
      return { ok: false, message: `Could not update ${p.configFile}: ${error.message}` };
    }

    // Also drop the file into the patched app so it takes effect immediately;
    // `spicetify apply` is still what injects the <script> tag on a fresh setup.
    let copiedIntoApp = false;
    let appCopyLocked = false;
    try {
      if (p.injectedFile && fs.existsSync(p.spotifyApps)) {
        fs.mkdirSync(path.dirname(p.injectedFile), { recursive: true });
        const appCopy = writeFileWithRetry(extensionFile, p.injectedFile);
        copiedIntoApp = Boolean(appCopy.ok);
        if (!appCopy.ok) {
          appCopyLocked = true;
          logger.warn(`could not refresh the Spotify app copy (${appCopy.code}); it will be updated by spicetify apply`);
        }
      }
    } catch (error) {
      logger.warn(`could not copy into the Spotify app folder: ${error.message}`);
    }

    logger.info(`extension installed (config changed: ${configChanged}, app copy: ${copiedIntoApp})`);
    return {
      ok: true,
      configChanged,
      copiedIntoApp,
      appCopyLocked,
      list,
      needsApply: !fileExists(p.indexHtml) || !fs.readFileSync(p.indexHtml, 'utf8').includes(EXTENSION_NAME),
    };
  }

  async function applySpicetify() {
    if (await spotifyRunning(true)) {
      return { ok: false, error: 'spotify-running', message: 'Close Spotify completely, then run this again.' };
    }
    const result = await exec('spicetify', ['apply'], { timeoutMs: 180_000 });
    const ok = result.code === 0;
    if (!ok && /ENOENT|not recognized|not found/i.test(`${result.stderr} ${result.stdout}`)) {
      return { ok: false, error: 'spicetify-missing', message: 'spicetify was not found on PATH. Install Spicetify first.' };
    }
    logger.info(`spicetify apply exit=${result.code}`);
    return { ok, code: result.code, stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  async function configureServe() {
    const port = effectiveServePort();
    const target = `http://127.0.0.1:${portProvider()}`;
    const serve = await exec('tailscale', ['serve', '--bg', `--https=${port}`, target], { timeoutMs: 60_000 });
    const status = await exec('tailscale', ['serve', 'status'], { timeoutMs: 20_000 });
    const combined = `${serve.stdout}\n${serve.stderr}`.trim();
    const accessDenied = /access is denied|permission denied|requires? administrator|elevat/i.test(combined);
    cache.serve.at = 0;
    const probe = await probeServe(true);
    return {
      ok: serve.code === 0 || probe.reachable,
      code: serve.code,
      needsAdmin: accessDenied,
      message: accessDenied
        ? 'Tailscale Serve needs Administrator rights. Run the command in an elevated terminal.'
        : combined.split('\n')[0] || 'Serve configured.',
      stdout: serve.stdout.trim(),
      stderr: serve.stderr.trim(),
      status: status.code === 0 ? status.stdout.trim() : status.stderr.trim(),
      probe,
    };
  }

  /**
   * One action that gets a host from "installed" to "invite ready": install the
   * extension, make Serve reachable, apply Spicetify, then report each step.
   */
  async function goLive() {
    const steps = [];
    const record = (name, ok, message) => steps.push({ name, ok, message: String(message ?? '') });

    const install = await installExtension();
    record(
      'install',
      install.ok,
      install.ok ? (install.needsApply ? 'Extension installed (apply still needed)' : 'Extension installed') : install.message,
    );

    const before = await probeServe(true);
    if (before.reachable) {
      record('serve', true, 'Tailscale Serve is already reachable');
    } else {
      const serve = await configureServe();
      record(
        'serve',
        serve.ok,
        serve.ok ? (serve.needsAdmin ? serve.message : 'Tailscale Serve configured') : (serve.message || 'Could not configure Tailscale Serve'),
      );
    }

    const state = extensionState();
    if (state.injected && state.injectedCurrent) {
      record('apply', true, 'Spotify already patched with this build');
    } else {
      const apply = await applySpicetify();
      record('apply', apply.ok, apply.ok ? 'spicetify apply succeeded' : (apply.message || apply.stderr || 'spicetify apply failed'));
    }

    const final = await probeServe(true);
    const url = guestUrl();
    record('invite', Boolean(url), url || 'No guest link yet — set your MagicDNS name (step 4)');
    record('serve-check', final.reachable, final.reachable ? 'Guest link answers over HTTPS' : (final.error || 'Guest link not reachable yet'));

    return {
      ok: steps.every((step) => step.ok),
      steps,
      guestUrl: url,
      serveReachable: final.reachable,
      needsRestart: !extensionState().injectedCurrent,
      needsAdmin: !final.reachable,
    };
  }

  /**
   * Re-register Tailscale Serve only — the banner's action. No firewall rule, no
   * Spicetify: a Tailscale update or `serve reset` drops the mapping, and this is
   * the smallest thing that puts it back.
   */
  async function repairServe() {
    if (!serveScript || !fs.existsSync(serveScript)) {
      return { ok: false, prompted: false, message: 'The Serve helper script is missing from this build.' };
    }
    const port = portProvider();
    const servePort = effectiveServePort();
    const target = `-NoProfile -ExecutionPolicy Bypass -File "${serveScript}" -Port ${port} -ServePort ${servePort}`;
    const result = await exec(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Start-Process powershell -Verb RunAs -ArgumentList '${target}'`],
      { timeoutMs: 20_000 },
    );
    return {
      ok: result.code === 0,
      prompted: true,
      servePort,
      target: `http://127.0.0.1:${port}`,
      message: result.code === 0
        ? `Approve the Windows prompt, then press Re-check. Serve will map https…:${servePort} to ${target}.`
        : `Could not open the admin prompt: ${(result.stderr || result.stdout).trim().split('\n')[0]}`,
    };
  }

  const ROLES = new Set(['auto', 'host', 'listener']);

  /** What this PC is for: auto (infer from the extension), host, or listener. */
  function role() {
    const value = readSettings().role;
    return ROLES.has(value) ? value : 'auto';
  }

  function setRole(next) {
    if (!ROLES.has(next)) throw new Error(`Unknown role: ${next}`);
    writeSettings({ role: next });
    logger.info(`panel role set to ${next}`);
    return role();
  }

  /** Ask Windows for one elevation prompt that fixes the firewall rule and Serve. */
  async function runAdminFix() {
    if (!adminScript || !fs.existsSync(adminScript)) {
      return { ok: false, prompted: false, message: 'The admin helper script is missing from this build.' };
    }
    const port = portProvider();
    const servePort = effectiveServePort();
    const target = `-NoProfile -ExecutionPolicy Bypass -File "${adminScript}" -Port ${port} -ServePort ${servePort}`;
    const result = await exec(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `Start-Process powershell -Verb RunAs -ArgumentList '${target}'`],
      { timeoutMs: 20_000 },
    );
    return {
      ok: result.code === 0,
      prompted: true,
      message: result.code === 0
        ? 'Approve the Windows prompt, then press Re-check.'
        : `Could not open the admin prompt: ${(result.stderr || result.stdout).trim().split('\n')[0]}`,
    };
  }

  /** @returns {{enabled: boolean, path: string}} */
  function autostartState() {
    const startup = env.APPDATA ? path.join(env.APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : '';
    const linkPath = startup ? path.join(startup, 'Tailscale Local Sync.lnk') : '';
    return { enabled: Boolean(linkPath) && fileExists(linkPath), path: linkPath };
  }

  /** Create or remove the logon shortcut that starts the app hidden. */
  async function setAutostart(enabled) {
    if (!autoScript || !fs.existsSync(autoScript)) {
      return { ok: false, enabled, state: autostartState(), message: 'The autostart helper script is missing from this build.' };
    }
    const result = await exec(
      'powershell',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', autoScript, '-Enabled', enabled ? 'true' : 'false', '-ProjectRoot', path.dirname(path.dirname(autoScript))],
      { timeoutMs: 30_000 },
    );
    return {
      ok: result.code === 0,
      enabled,
      state: autostartState(),
      message: result.code === 0
        ? (enabled ? 'Will start with Windows.' : 'Autostart removed.')
        : (result.stderr || result.stdout).trim().split('\n')[0],
    };
  }

  /** Put a "Tailscale Local Sync" (start) shortcut on the Desktop. */
  async function createShortcut() {
    if (!shortcutScript || !fs.existsSync(shortcutScript)) {
      return { ok: false, message: 'The shortcut helper script is missing from this build.' };
    }
    const result = await exec('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', shortcutScript], { timeoutMs: 30_000 });
    const line = (result.stdout || '').split('\n').find((entry) => /Shortcut created/i.test(entry));
    return {
      ok: result.code === 0,
      message: result.code === 0
        ? (line || 'Desktop shortcut created.').trim()
        : (result.stderr || result.stdout || '').trim().split('\n')[0],
    };
  }

  return {
    paths,
    readSettings,
    writeSettings,
    effectiveServePort,
    effectivePublicHost,
    guestUrl,
    spotifyRunning,
    detectTailscale,
    probeServe,
    extensionState,
    inspect,
    installExtension,
    applySpicetify,
    configureServe,
    goLive,
    repairServe,
    role,
    setRole,
    runAdminFix,
    autostartState,
    setAutostart,
    createShortcut,
    updateSettings(patch) {
      const next = {};
      if (patch.publicHost !== undefined) next.publicHost = sanitizePublicHost(patch.publicHost);
      if (patch.servePort !== undefined) next.servePort = Number(patch.servePort);
      return writeSettings(next);
    },
  };
}
