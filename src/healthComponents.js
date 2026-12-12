'use strict';

/**
 * Dependency health (the components inside /actuator/health).
 *
 * The poller already fetches each service's health document every cycle; it
 * only ever read the top-level status from it. That document also lists the
 * things the service depends on - db, redis, kafka, mail, diskSpace, custom
 * indicators - and those are what actually break. This module flattens them,
 * keeps the current state per (service, component), and feeds the alert engine
 * so a dead dependency says what died instead of only "service is DOWN".
 *
 * Snapshots use id "health:<serviceId>:<component>" and carry only
 * componentUp, the same arrangement as src/sslMonitor.js, src/probes.js and
 * src/domainMonitor.js. UNKNOWN maps to null ("don't know", no alert churn);
 * UP to 1; DOWN, OUT_OF_SERVICE and anything custom to 0.
 *
 * A component that disappears from the document (removed from the service's
 * config) is reported as UP once, so its alert closes instead of hanging
 * ACTIVE forever.
 */

const config = require('./config');
const logger = require('./logger');
const alertEngine = require('./alertEngine');

const MAX_DEPTH = 3;
/* Detail keys worth showing next to a component, in display order. */
const DETAIL_KEYS = ['error', 'database', 'version', 'validationQuery', 'free', 'total', 'threshold', 'path', 'exists'];

/* Current state per "<serviceId>|<componentPath>". */
const state = new Map();

/* Services whose health endpoint exposes no components at all. */
const noDetails = new Map();

function key(serviceId, path) {
  return `${serviceId}|${path}`;
}

/** UP -> 1, UNKNOWN -> null (unknown), everything else -> 0. */
function upValue(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'UP') return 1;
  if (s === 'UNKNOWN' || s === '') return null;
  return 0;
}

/** Child health indicators of a node, or null when it has none. */
function childrenOf(node) {
  const container = node && (node.components || node.details);
  if (!container || typeof container !== 'object' || Array.isArray(container)) return null;
  const entries = Object.entries(container).filter(
    ([, value]) => value && typeof value === 'object' && typeof value.status === 'string'
  );
  return entries.length ? entries : null;
}

/** "error: Connection refused" / "PostgreSQL · free 12.4 GB" style one-liner. */
const BYTE_KEYS = new Set(['free', 'total', 'threshold']);

/** 120000000000 -> "111.8 GB" - disk details are raw bytes otherwise. */
function humanBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
}

function detailText(node) {
  const details = node && node.details;
  if (!details || typeof details !== 'object') return null;
  if (typeof details.error === 'string' && details.error) return details.error;
  const parts = [];
  for (const k of DETAIL_KEYS) {
    if (k === 'error') continue;
    const v = details[k];
    if (v == null || typeof v === 'object') continue;
    parts.push(`${k}=${BYTE_KEYS.has(k) && Number.isFinite(Number(v)) ? humanBytes(v) : v}`);
    if (parts.length === 3) break;
  }
  return parts.length ? parts.join(' · ') : null;
}

/** Flatten a health document into [{ path, status, detail }]. */
function flatten(health) {
  const out = [];
  const walk = (node, prefix, depth) => {
    const children = childrenOf(node);
    if (!children || depth > MAX_DEPTH) return;
    for (const [name, child] of children) {
      const path = prefix ? `${prefix}.${name}` : name;
      const grandChildren = childrenOf(child);
      if (grandChildren && depth + 1 <= MAX_DEPTH) {
        // A group (e.g. several datasources): report the leaves, not the group.
        walk(child, path, depth + 1);
      } else {
        out.push({ path, status: String(child.status || 'UNKNOWN').toUpperCase(), detail: detailText(child) });
      }
    }
  };
  walk(health, '', 1);
  return out.filter((c) => !config.healthIgnoreComponents.has(c.path.split('.')[0].toLowerCase()));
}

function toSnapshot(service, component) {
  return {
    id: `health:${service.id}:${component.path}`,
    name: `${service.name} / ${component.path}`,
    componentUp: upValue(component.status),
    componentStatus: component.status,
    componentDetail: component.detail,
    componentPath: component.path,
    serviceId: service.id,
    serviceName: service.name,
  };
}

/**
 * Called once per poll with the service's health document (null when the
 * service is DOWN - then nothing is evaluated, because the dependencies are
 * genuinely unknown and the Service DOWN alert already covers it).
 */
function record(service, health) {
  if (!health) return;

  const components = flatten(health);
  const seen = new Set();
  const now = new Date().toISOString();

  // A service with management.endpoint.health.show-details off returns just
  // {"status":"UP"} - there is nothing to monitor, and saying so beats an
  // empty page that looks broken.
  if (!components.length) noDetails.set(service.id, { serviceId: service.id, serviceName: service.name, at: now });
  else noDetails.delete(service.id);

  for (const component of components) {
    seen.add(component.path);
    const k = key(service.id, component.path);
    const previous = state.get(k);
    const changed = !previous || previous.status !== component.status;
    state.set(k, {
      serviceId: service.id,
      serviceName: service.name,
      path: component.path,
      status: component.status,
      up: upValue(component.status),
      detail: component.detail,
      since: changed ? now : previous.since,
      lastSeen: now,
      gone: false,
    });
    if (changed && upValue(component.status) === 0) {
      logger.warn(`Dependency ${component.path} on ${service.id} is ${component.status}${component.detail ? ` (${component.detail})` : ''}`);
    }
    alertEngine.evaluate(toSnapshot(service, component));
  }

  // Components that vanished from the document: close their alerts once.
  for (const [k, entry] of state) {
    if (entry.serviceId !== service.id || seen.has(entry.path) || entry.gone) continue;
    entry.gone = true;
    logger.info(`Dependency ${entry.path} on ${service.id} is no longer reported - closing its alerts`);
    alertEngine.evaluate({
      ...toSnapshot(service, { path: entry.path, status: 'UP', detail: null }),
      componentUp: 1,
    });
    state.delete(k);
  }
}

function getStatus() {
  const components = [...state.values()]
    .map(({ gone, ...row }) => row)
    .sort((a, b) => {
      const rank = (r) => (r.up === 0 ? 0 : r.up == null ? 1 : 2);
      return rank(a) - rank(b) || a.path.localeCompare(b.path) || a.serviceName.localeCompare(b.serviceName);
    });

  /* Grouped by dependency type - "redis died, who is affected?" */
  const byType = new Map();
  for (const row of components) {
    const type = row.path.split('.')[0];
    if (!byType.has(type)) byType.set(type, { type, up: [], down: [], unknown: [] });
    const bucket = byType.get(type);
    (row.up === 1 ? bucket.up : row.up === 0 ? bucket.down : bucket.unknown).push({
      serviceId: row.serviceId,
      serviceName: row.serviceName,
      path: row.path,
      status: row.status,
      detail: row.detail,
    });
  }

  return {
    components,
    servicesWithoutDetails: [...noDetails.values()].sort((x, y) => x.serviceName.localeCompare(y.serviceName)),
    types: [...byType.values()].sort((a, b) => b.down.length - a.down.length || a.type.localeCompare(b.type)),
    downCount: components.filter((c) => c.up === 0).length,
    servicesAffected: new Set(components.filter((c) => c.up === 0).map((c) => c.serviceId)).size,
  };
}

/** "health:<serviceId>:" prefixes that orphan cleanup must keep at boot. */
function alertPrefixes(services) {
  return services.map((s) => `health:${s.id}:`);
}

/** Forget services that a configuration reload removed. */
function sync() {
  const ids = new Set(config.services.map((s) => s.id));
  for (const [k, entry] of state) if (!ids.has(entry.serviceId)) state.delete(k);
  for (const id of noDetails.keys()) if (!ids.has(id)) noDetails.delete(id);
}

module.exports = { sync, record, getStatus, alertPrefixes, flatten };
