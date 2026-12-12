'use strict';

/**
 * Session-based authentication for a single admin user.
 *
 * - Password is verified against a bcrypt hash from ADMIN_PASSWORD_HASH.
 * - If no hash is configured, we fall back to admin/admin and log a loud
 *   warning so a first-time setup still works out of the box.
 * - A small in-memory rate limiter slows down brute-force attempts.
 */

const bcrypt = require('bcryptjs');
const config = require('./config');
const logger = require('./logger');

let passwordHash = config.adminPasswordHash;
if (!passwordHash) {
  passwordHash = bcrypt.hashSync('admin', 10);
  logger.warn('*'.repeat(72));
  logger.warn('ADMIN_PASSWORD_HASH is not set - using DEFAULT credentials admin/admin.');
  logger.warn('Generate a hash with:  npm run hash-password -- "yourPassword"');
  logger.warn('and put it in .env before exposing this dashboard to anyone.');
  logger.warn('*'.repeat(72));
}

/* --- naive per-IP login rate limiting ------------------------------- */
const WINDOW_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 15;
const attempts = new Map(); // ip -> { count, windowStart }

function tooManyAttempts(ip) {
  const entry = attempts.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.windowStart > WINDOW_MS) {
    attempts.delete(ip);
    return false;
  }
  return entry.count >= MAX_ATTEMPTS;
}

function recordFailure(ip) {
  const entry = attempts.get(ip);
  if (!entry || Date.now() - entry.windowStart > WINDOW_MS) {
    attempts.set(ip, { count: 1, windowStart: Date.now() });
  } else {
    entry.count++;
  }
}

/* --- handlers -------------------------------------------------------- */

/** POST /api/login  { username, password } */
async function login(req, res) {
  try {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || !username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    if (tooManyAttempts(req.ip)) {
      logger.warn(`Login rate limit hit for ${req.ip}`);
      return res.status(429).json({ error: 'Too many failed attempts. Try again in 15 minutes.' });
    }

    const userOk = username === config.adminUser;
    // Always run bcrypt.compare so response timing doesn't leak whether the user exists.
    const passOk = await bcrypt.compare(password, passwordHash);

    if (!userOk || !passOk) {
      recordFailure(req.ip);
      logger.warn(`Failed login attempt for user "${username}" from ${req.ip}`);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    attempts.delete(req.ip);
    // Regenerate the session id on login to prevent session fixation.
    req.session.regenerate((err) => {
      if (err) {
        logger.error('Session regenerate failed:', err.message);
        return res.status(500).json({ error: 'Login failed' });
      }
      req.session.user = { username };
      req.session.save((saveErr) => {
        if (saveErr) {
          logger.error('Session save failed:', saveErr.message);
          return res.status(500).json({ error: 'Login failed' });
        }
        logger.info(`User "${username}" logged in from ${req.ip}`);
        res.json({ ok: true, user: { username } });
      });
    });
  } catch (err) {
    logger.error('Login error:', err.message);
    res.status(500).json({ error: 'Login failed' });
  }
}

/** POST /api/logout */
function logout(req, res) {
  const username = req.session && req.session.user && req.session.user.username;
  req.session.destroy(() => {
    if (username) logger.info(`User "${username}" logged out`);
    res.clearCookie('opsdash.sid');
    res.json({ ok: true });
  });
}

/** Middleware: reject API calls without a valid session. */
function requireAuth(req, res, next) {
  if (req.session && req.session.user) return next();
  res.status(401).json({ error: 'Authentication required' });
}

module.exports = { login, logout, requireAuth };
