'use strict';

/**
 * Notification mute windows.
 *
 * A mute never hides anything: alerts still open and resolve in SQLite and
 * still show on the Alerts page, so the history stays honest. What a mute
 * stops is the Google Chat message - which is what people actually want during
 * a deploy, a known outage or a noisy night.
 *
 * A window may be scheduled ahead (starts_at in the future) for planned
 * maintenance; it only silences anything once it has started.
 *
 * Scope grammar lives in src/scope.js:
 *   '*'                  mutes every alert
 *   'group:<groupId>'    mutes every service in that group (plus their
 *                        dependency alerts and linked probes)
 *   'kyc'                mutes alerts whose id is "kyc", and any synthetic id
 *                        with "kyc" as a ':'-separated segment, so dependency
 *                        alerts ("health:kyc:redis") follow their service
 *   'ssl:api.foo.com'    mutes exactly that id
 */

const config = require('./config');
const db = require('./db');
const scope = require('./scope');
const { slugify } = require('./hostnames');

/** Built per use: services and probes can change while running. */
const context = () => scope.buildContext(config.services, config.probes);

/* The engine asks on every alert transition; a short cache keeps that cheap. */
const CACHE_TTL_MS = 5000;
let cache = null;
let cachedAt = 0;

function openWindows() {
  if (!cache || Date.now() - cachedAt > CACHE_TTL_MS) {
    cache = db.listMutes();
    cachedAt = Date.now();
  }
  return cache;
}

/** True once a window has started (scheduled windows wait for starts_at). */
function hasStarted(mute, nowMs = Date.now()) {
  return !mute.starts_at || new Date(mute.starts_at).getTime() <= nowMs;
}

/** Windows silencing notifications right now. */
function activeMutes() {
  const now = Date.now();
  return openWindows().filter((m) => hasStarted(m, now));
}

/** Called after any mute is created or removed. */
function invalidate() {
  cache = null;
}

function matches(muteScope, alertId) {
  return scope.matches(muteScope, alertId, context());
}

/** The started mute window covering this alert id, or null. */
function mutedBy(alertId) {
  return activeMutes().find((m) => matches(m.scope, alertId)) || null;
}

function isMuted(alertId) {
  return !!mutedBy(alertId);
}

/** Typed text -> stored scope (service display names and group names accepted). */
function normalize(raw) {
  return scope.normalize(raw, context(), slugify);
}

/** What a scope would cover right now: services and currently active alerts. */
function preview(rawScope) {
  const normalized = normalize(rawScope);
  const ctx = context();
  const result = scope.describe(normalized, ctx, db.listActive());
  return {
    scope: normalized,
    kind: result.kind,
    label: result.label,
    services: result.serviceIds.map((id) => ({ id, name: ctx.serviceById.get(id).name })),
    alerts: result.alerts.map((a) => ({ id: a.id, severity: a.severity, message: a.message })),
  };
}

/** One-line summary of a preview, for chat replies and logs. */
function summarize(p) {
  const services = p.kind === 'all'
    ? 'every service'
    : `${p.services.length} service(s)`;
  return `${p.label}: covers ${services}, ${p.alerts.length} active alert(s)`;
}

module.exports = { isMuted, mutedBy, invalidate, matches, hasStarted, normalize, preview, summarize };
