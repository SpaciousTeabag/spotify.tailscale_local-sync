/** Daemon bootstrap: builds the library, the HTTP server and the sync hub. */

import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { Library } from './lib/library.js';
import { SyncHub } from './lib/ws-hub.js';
import { createRequestHandler } from './lib/routes.js';
import { createSetupService } from './lib/setup.js';

export const SERVICE_VERSION = '2.1.1';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** extension/local-sync.js, served to guests at /extension.js. */
export const EXTENSION_FILE = path.resolve(HERE, '..', 'extension', 'local-sync.js');

/**
 * Relaunch the daemon with the same arguments after this process exits, so
 * config.json changes can be applied from the panel.
 * @param {object} logger
 * @returns {boolean}
 */
export function restartDaemon(logger) {
  const helper = path.join(HERE, 'restart-helper.js');
  const script = process.argv[1];
  const forwarded = process.argv.slice(2);
  if (!script) return false;
  try {
    const child = spawn(process.execPath, [helper, '1500', process.cwd(), script, ...forwarded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    logger?.info?.('restart scheduled');
    setTimeout(() => process.exit(0), 400);
    return true;
  } catch (error) {
    logger?.error?.(`could not schedule restart: ${error.message}`);
    return false;
  }
}

/**
 * Tailscale hands every node an address in the 100.64.0.0/10 CGNAT range.
 * Detecting it lets the daemon print a copy-pasteable tailnet URL.
 * @param {ReturnType<typeof networkInterfaces>} [interfaces]
 * @returns {string[]}
 */
export function detectTailscaleIps(interfaces = networkInterfaces()) {
  const found = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const isIpv4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isIpv4) continue;
      const [first, second] = entry.address.split('.').map(Number);
      if (first === 100 && second >= 64 && second <= 127) found.push(entry.address);
    }
  }
  return found;
}

/**
 * @param {{config: object, logger: object, hubOptions?: object, setupOptions?: object,
 *          configPath?: string|null, quitDaemon?: (() => void)|null}} options
 * @returns {Promise<{server: import('node:http').Server, library: Library, hub: SyncHub,
 *          setup: object, port: number, urls: {local: string, tailnet: string[]}, close: () => Promise<void>}>}
 */
export async function startDaemon({
  config,
  logger,
  hubOptions = {},
  setupOptions = {},
  configPath = null,
  quitDaemon = null,
}) {
  const startedAt = Date.now();
  const tailscaleIps = detectTailscaleIps();

  const library = new Library({
    musicDirs: config.musicDirs,
    cacheDir: config.cacheDir,
    extensions: config.extensions,
    logger: logger.child?.('library') ?? logger,
    watch: config.watch,
    scanConcurrency: config.scanConcurrency,
  });
  await library.init();

  let hub = null;
  let actualPort = config.port;
  // Replaced with a real shutdown once `close` exists; the panel's Stop button
  // needs to work even though the daemon has no terminal.
  let requestQuit = () => process.exit(0);

  const setup = createSetupService({
    config,
    extensionFile: EXTENSION_FILE,
    logger: logger.child?.('setup') ?? logger,
    portProvider: () => actualPort,
    adminScript: path.join(HERE, '..', 'scripts', 'admin-fix.ps1'),
    autoScript: path.join(HERE, '..', 'scripts', 'set-autostart.ps1'),
    shortcutScript: path.join(HERE, '..', 'scripts', 'create-shortcut.ps1'),
    serveScript: path.join(HERE, '..', 'scripts', 'serve-repair.ps1'),
    ...setupOptions,
  });

  const server = http.createServer(
    createRequestHandler({
      config,
      library,
      hubProvider: () => hub,
      portProvider: () => actualPort,
      startedAt,
      version: SERVICE_VERSION,
      tailscaleIps,
      logger,
      extensionFile: EXTENSION_FILE,
      setup,
      restartDaemon: () => restartDaemon(logger),
      quitDaemon: () => (quitDaemon ? quitDaemon() : requestQuit()),
      configPath,
    }),
  );
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  server.on('clientError', (error, socket) => {
    if (error.code === 'ECONNRESET' || !socket.writable) {
      socket.destroy();
      return;
    }
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });

  hub = new SyncHub({
    server,
    logger: logger.child?.('sync') ?? logger,
    nodeName: config.nodeName,
    version: SERVICE_VERSION,
    libraryCount: library.size,
    libraryCountProvider: () => library.size,
    wsPath: config.wsPath,
    ...hubOptions,
  }).attach();

  const address = await listenWithFallback(server, config.port, config.bind, logger);
  actualPort = address.port;

  const urls = {
    local: `http://127.0.0.1:${actualPort}`,
    tailnet: tailscaleIps.map((ip) => `http://${ip}:${actualPort}`),
  };

  const close = async () => {
    hub.shutdown();
    library.close();
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      server.close(done);
      server.closeAllConnections?.();
      const timer = setTimeout(done, 2000);
      timer.unref?.();
    });
  };

  requestQuit = () => {
    logger.info('stop requested from the control panel');
    close().finally(() => process.exit(0));
  };

  return { server, library, hub, setup, port: actualPort, urls, close };
}

/**
 * Bind the port, and if it is busy walk forward a few ports instead of dying.
 * A gaming PC often has something on 8080 (Steam's CEF debug server is a common
 * culprit), and failing there is a terrible first-run experience.
 * @param {import('node:http').Server} server
 * @param {number} desired
 * @param {string} host
 * @param {object} logger
 */
async function listenWithFallback(server, desired, host, logger) {
  const maxAttempts = desired === 0 ? 1 : 11;
  let lastError = null;
  for (let offset = 0; offset < maxAttempts; offset += 1) {
    const candidate = desired + offset;
    try {
      const address = await listen(server, candidate, host);
      if (offset > 0) {
        logger.warn(`port ${desired} is already in use by another program — using ${candidate} instead`);
      }
      return address;
    } catch (error) {
      lastError = error;
      if (error.code !== 'EADDRINUSE') throw error;
    }
  }
  throw new Error(
    `Ports ${desired}-${desired + maxAttempts - 1} are all in use. Start with --port <free port>. (${lastError?.message ?? ''})`,
  );
}

/**
 * @param {import('node:http').Server} server
 * @param {number} port
 * @param {string} host
 */
function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      const fail = (message) => {
        const wrapped = new Error(message);
        wrapped.expected = true; // a clean one-line message, not a stack trace
        wrapped.code = error.code;
        reject(wrapped);
      };
      if (error.code === 'EADDRINUSE') {
        fail(`Port ${port} is already in use. Stop the other process or start with --port <other>.`);
        return;
      }
      if (error.code === 'EADDRNOTAVAIL') {
        fail(`Cannot bind to ${host}. Run \`tailscale ip -4\` and use one of the returned addresses.`);
        return;
      }
      if (error.code === 'EACCES') {
        fail(`Permission denied binding to ${host}:${port}. Try a port above 1024.`);
        return;
      }
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve(server.address());
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}
