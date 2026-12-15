/**
 * Minimal leveled logger. Every line is prefixed with a local timestamp and a
 * scope so a single terminal can host the daemon log and the scan output.
 */

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };

function timestamp() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
}

/**
 * @param {string} scope
 * @param {'error'|'warn'|'info'|'debug'} [level]
 * @returns {{error: Function, warn: Function, info: Function, debug: Function, child: Function}}
 */
export function createLogger(scope, level = 'info') {
  const threshold = LEVELS[level] ?? LEVELS.info;

  const emit = (kind, args) => {
    if (LEVELS[kind] > threshold) return;
    const stream = kind === 'error' || kind === 'warn' ? console.error : console.log;
    stream(`${timestamp()} [${scope}] ${kind.padEnd(5)} ${args.map(format).join(' ')}`);
  };

  const logger = {
    error: (...args) => emit('error', args),
    warn: (...args) => emit('warn', args),
    info: (...args) => emit('info', args),
    debug: (...args) => emit('debug', args),
    /** Create a logger with a nested scope, e.g. `log.child('library')`. */
    child: (subScope) => createLogger(`${scope}:${subScope}`, level),
  };
  return logger;
}

function format(value) {
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/** Silent logger used by tests and `--print-config`. */
export const nullLogger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
  child: () => nullLogger,
};
