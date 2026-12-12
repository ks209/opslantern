'use strict';

/**
 * Minimal leveled console logger with ISO timestamps.
 * Level is controlled by the LOG_LEVEL environment variable
 * (debug | info | warn | error), defaulting to "info".
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

const configured = String(process.env.LOG_LEVEL || 'info').toLowerCase();
const threshold = LEVELS[configured] !== undefined ? LEVELS[configured] : LEVELS.info;

function write(level, args) {
  if (LEVELS[level] < threshold) return;
  const prefix = `[${new Date().toISOString()}] [${level.toUpperCase().padEnd(5)}]`;
  const fn = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  fn(prefix, ...args);
}

module.exports = {
  debug: (...args) => write('debug', args),
  info: (...args) => write('info', args),
  warn: (...args) => write('warn', args),
  error: (...args) => write('error', args),
};
