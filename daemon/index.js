#!/usr/bin/env node
/**
 * Entry point: `node daemon/index.js [--music <dir>] [--port 8080] ...`
 */

import { spawn } from 'node:child_process';
import { ensureConfigFile, loadConfig, configForDisplay, helpText } from './lib/config.js';
import { createLogger } from './lib/logger.js';
import { ConfigError } from './lib/errors.js';
import { SERVICE_VERSION, startDaemon } from './server.js';

const argv = process.argv.slice(2);

if (argv.includes('-h') || argv.includes('--help')) {
  console.log(helpText());
  process.exit(0);
}

/** Open the control panel in the default browser (best effort). */
function openPanel(url) {
  const platform = process.platform;
  try {
    if (platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    /* the URL is printed anyway */
  }
}

const printConfig = argv.includes('--print-config');

try {
  const hasConfigFlag = argv.some((arg) => arg === '--config' || arg === '-c' || arg.startsWith('--config='));
  const hasMusicFlag = argv.some((arg) => arg === '--music' || arg === '-m' || arg.startsWith('--music='));
  if (!printConfig && !hasConfigFlag && !hasMusicFlag) {
    ensureConfigFile(process.cwd(), { logger: { info: (message) => console.log(message), warn: (message) => console.warn(message) } });
  }

  const { config, configPath } = loadConfig({ argv, checkPaths: !printConfig });

  if (printConfig) {
    console.log(
      JSON.stringify(
        {
          source: configPath ?? '(defaults + flags)',
          config: configForDisplay(config),
        },
        null,
        2,
      ),
    );
    process.exit(0);
  }

  const logger = createLogger('daemon', config.logLevel);
  logger.info(`tailscale-local-sync daemon v${SERVICE_VERSION}`);

  const { library, port, urls, close } = await startDaemon({ config, logger, configPath });

  logger.info(`indexed ${library.size} track(s) from ${config.musicDirs.length} folder(s)`);
  logger.info(`listening on ${urls.local} (bound to ${config.bind})`);
  for (const url of urls.tailnet) logger.info(`tailnet: ${url}`);
  logger.info(`point the guest extension at  http://${config.nodeName}:${port}`);
  logger.info(`control panel: ${urls.local}/`);
  if (config.bind === '0.0.0.0') {
    logger.info('note: bound to every interface. Windows may prompt for firewall access — allow it on the Tailscale/Private profile.');
  }
  logger.info('press Ctrl+C to stop');

  if (argv.includes('--open')) openPanel(`${urls.local}/`);

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`${signal} received, shutting down`);
    close()
      .catch((error) => logger.error(`shutdown error: ${error.message}`))
      .finally(() => process.exit(0));
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error(`unhandled rejection: ${reason}`));
  process.on('uncaughtException', (error) => {
    logger.error(`uncaught exception: ${error.stack ?? error.message}`);
    shutdown('uncaughtException');
  });
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`\n✖ ${error.message}`);
    for (const hint of error.hints ?? []) console.error(`  → ${hint}`);
    console.error('');
    process.exit(1);
  }
  console.error(`\n✖ Failed to start: ${error.message}`);
  if (error.stack && !error.expected) console.error(error.stack);
  process.exit(1);
}
