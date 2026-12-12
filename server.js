'use strict';

/**
 * OpsLantern - entry point.
 *
 * Express serves:
 *   - session-protected static pages from /public
 *   - Chart.js from node_modules (no CDN dependency)
 *   - the JSON API under /api
 * and starts the background actuator poller.
 */

require('dotenv').config();

const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');

const config = require('./src/config');
const logger = require('./src/logger');
const db = require('./src/db');
const poller = require('./src/poller');
const janitor = require('./src/janitor');
const digest = require('./src/digest');
const sslMonitor = require('./src/sslMonitor');
const probes = require('./src/probes');
const domainMonitor = require('./src/domainMonitor');
const { cleanupOrphanedAlerts } = require('./src/reload');
const apiRouter = require('./src/routes/api');
const chatRouter = require('./src/chat/router');
const loggerGuard = require('./src/loggerGuard');

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) app.set('trust proxy', 1);

/* ------------------------------------------------------------------ */
/* Core middleware                                                     */
/* ------------------------------------------------------------------ */

app.use(express.json({ limit: '100kb' }));

let sessionSecret = config.sessionSecret;
if (!sessionSecret) {
  sessionSecret = crypto.randomBytes(32).toString('hex');
  logger.warn('SESSION_SECRET is not set - generated a random one (all sessions reset on restart).');
}

app.use(
  session({
    name: 'opsdash.sid',
    secret: sessionSecret,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: config.cookieSecure,
      maxAge: 8 * 60 * 60 * 1000, // 8 hour sessions
    },
  })
);

// Minimal security headers (self-contained; no external resources are loaded).
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'DENY');
  res.set('Referrer-Policy', 'same-origin');
  res.set(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'"
  );
  next();
});

/* ------------------------------------------------------------------ */
/* Unauthenticated utility endpoints                                   */
/* ------------------------------------------------------------------ */

// Liveness probe for load balancers / PM2 health checks.
app.get('/healthz', (req, res) => res.json({ status: 'UP', uptime: process.uptime() }));

/*
 * Google Chat app endpoint. Unauthenticated by session on purpose - Google
 * cannot hold a cookie - but every request must carry a valid Chat-signed JWT
 * for this app (src/chat/verify.js). This is the only route that needs to be
 * reachable from outside the VPN; expose just this path in the proxy.
 */
app.use('/chat', chatRouter);

// Chart.js served from node_modules so the dashboard has zero CDN dependencies.
app.get('/vendor/chart.umd.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js'))
);
app.get('/vendor/chart.umd.js.map', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js.map'))
);

/* ------------------------------------------------------------------ */
/* Page gate: HTML pages redirect to the login page without a session  */
/* (static assets like CSS/JS stay public - they contain no data).     */
/* ------------------------------------------------------------------ */

const PUBLIC_PAGES = new Set(['/login.html']);

app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const wantsPage = req.path === '/' || req.path.endsWith('.html');
  if (!wantsPage || PUBLIC_PAGES.has(req.path)) return next();
  if (req.session && req.session.user) return next();
  return res.redirect('/login.html');
});

app.use(express.static(path.join(__dirname, 'public')));

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

app.use('/api', apiRouter);

// Unknown API routes -> JSON 404 (not the static 404 page).
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// Central error handler: log the real error, return a generic message.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  logger.error(`Unhandled error on ${req.method} ${req.originalUrl}:`, err.stack || err.message);
  if (res.headersSent) return;
  if (req.path.startsWith('/api')) {
    res.status(500).json({ error: 'Internal server error' });
  } else {
    res.status(500).send('Internal server error');
  }
});

/* ------------------------------------------------------------------ */
/* Startup / shutdown                                                  */
/* ------------------------------------------------------------------ */

// Resolve alerts for services that were removed from services.json.
cleanupOrphanedAlerts();

// Seed alert rules from alert-rules.json (inserts only ids that don't exist
// yet - rules edited in the UI are never overwritten).
db.seedRules(config.alertRules);

const server = app.listen(config.port, () => {
  logger.info(`Dashboard listening on http://localhost:${config.port}`);
  logger.info(`Monitoring ${config.services.length} service(s): ${config.services.map((s) => s.name).join(', ')}`);
  if (config.chatEnabled) {
    logger.info(
      `Google Chat commands enabled at POST /chat (project ${config.chatAudience}, ` +
      `${config.chatAdminEmails.size} admin(s), ` +
      `${config.chatAllowedSpaces.size ? `${config.chatAllowedSpaces.size} allowed space(s)` : 'any space'})`
    );
    if (!config.chatAdminEmails.size) {
      logger.warn('CHAT_ADMIN_EMAILS is empty - Chat write commands (/ack, /mute, /log) are disabled');
    }
  }
});

poller.start();
janitor.start();
digest.start();
sslMonitor.start();
probes.start();
domainMonitor.start();

function shutdown(signal) {
  logger.info(`${signal} received - shutting down`);
  poller.stop();
  janitor.stop();
  digest.stop();
  sslMonitor.stop();
  probes.stop();
  domainMonitor.stop();
  loggerGuard.stop();
  server.close(() => {
    db.close();
    process.exit(0);
  });
  // Force-exit if connections refuse to drain.
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection:', reason instanceof Error ? reason.stack : reason);
});
