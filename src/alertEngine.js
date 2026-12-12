'use strict';

/**
 * Alert rule engine.
 *
 * Rules live in SQLite (seeded from alert-rules.json on first boot) and are
 * editable from the Alerts page. The enabled set is cached in memory; the
 * rules API calls invalidateRules() after any change so edits apply on the
 * very next poll - no restart needed.
 *
 * After every poll the engine evaluates each enabled rule against the
 * service's latest snapshot:
 *   - rule breached + no ACTIVE alert  -> open a new alert (+ notify)
 *   - rule recovered + ACTIVE alert    -> resolve it (+ notify)
 *   - metric value unknown (null)      -> leave state untouched (no flapping
 *     on missing data); the "status" metric always has a value
 */

const db = require('./db');
const logger = require('./logger');
const notifier = require('./notifier');
const mutes = require('./mutes');
const config = require('./config');
const scope = require('./scope');
const deployDetect = require('./deployDetect');


/**
 * " (kyc deployed v1.4.2 6m before)" when a service behind this alert
 * restarted or was deployed within DEPLOY_CORRELATION_MINUTES - the first
 * question anyone asks about a fresh alert. '' otherwise.
 */
function recentStartNote(alertId) {
  const scopeCtx = scope.buildContext(config.services, config.probes);
  const now = Date.now();
  const since = now - config.deployCorrelationMinutes * 60000;
  const notes = [];
  for (const serviceId of scope.serviceIdsOf(alertId, scopeCtx)) {
    const [event] = db.listServiceEvents(since, serviceId, 1);
    if (!event) continue;
    const name = scopeCtx.serviceById.get(serviceId).name;
    const self = alertId === serviceId;
    notes.push(`${self ? '' : `${name} `}${deployDetect.describeRecent(event, now)}`);
  }
  return notes.length ? ` (${notes.join('; ')})` : '';
}

const OPERATORS = {
  '>': (a, b) => a > b,
  '>=': (a, b) => a >= b,
  '<': (a, b) => a < b,
  '<=': (a, b) => a <= b,
  '==': (a, b) => a === b,
  '!=': (a, b) => a !== b,
};

/* Enabled rules, cached between polls. */
let cachedRules = null;

function enabledRules() {
  if (!cachedRules) cachedRules = db.listEnabledRules();
  return cachedRules;
}

/** Called by the rules API after create/update/delete. */
function invalidateRules() {
  cachedRules = null;
}

function formatValue(value) {
  if (value == null) return 'n/a';
  if (typeof value === 'number') return Math.round(value * 100) / 100;
  return String(value);
}

/** "a, b, c +4 more" - the services behind a certificate's host. */
function serviceList(names) {
  if (!names || !names.length) return 'no services';
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `${shown} +${names.length - 3} more` : shown;
}

function buildMessage(rule, snapshot, value) {
  if (rule.metric === 'status') {
    return `${snapshot.name} is ${snapshot.status}${snapshot.lastError ? ` (${snapshot.lastError})` : ''}`;
  }
  // SSL snapshots are per host (src/sslMonitor.js), so name the affected services.
  if (rule.metric === 'sslDaysLeft') {
    const date = snapshot.sslValidTo ? snapshot.sslValidTo.slice(0, 10) : 'unknown date';
    const when = value <= 0 ? `EXPIRED on ${date}` : `expires in ${Math.floor(value)} day(s) on ${date}`;
    return `SSL certificate for ${snapshot.name} ${when} - used by ${serviceList(snapshot.serviceNames)}`;
  }
  if (rule.metric === 'sslTrusted') {
    return `SSL certificate for ${snapshot.name} is not trusted (${snapshot.sslAuthError || 'verification failed'})` +
      ` - used by ${serviceList(snapshot.serviceNames)}`;
  }
  // Dependency snapshots are one /actuator/health component (src/healthComponents.js).
  if (rule.metric === 'componentUp') {
    return `Dependency "${snapshot.componentPath}" on ${snapshot.serviceName} is ${snapshot.componentStatus}` +
      (snapshot.componentDetail ? ` (${snapshot.componentDetail})` : '');
  }

  // Domain snapshots are per registration (src/domainMonitor.js): one lapse
  // takes every host under the name offline, so say how much is at stake.
  if (rule.metric === 'domainDaysLeft') {
    const date = snapshot.domainExpiresAt ? snapshot.domainExpiresAt.slice(0, 10) : 'unknown date';
    const when = value <= 0 ? `EXPIRED on ${date}` : `expires in ${Math.floor(value)} day(s) on ${date}`;
    return `Domain registration for ${snapshot.name} ${when}` +
      ` - ${snapshot.domainHostCount} host(s) / ${snapshot.domainServiceCount} service(s) depend on it`;
  }

  // Probe snapshots are per endpoint (src/probes.js), so lead with the URL.
  if (rule.metric === 'probeOk') {
    return `Endpoint probe "${snapshot.name}" is failing: ${snapshot.probeReason || 'request failed'}` +
      ` (${snapshot.probeFailures} consecutive failures) - ${snapshot.probeUrl}`;
  }
  if (rule.metric === 'probeMs' || rule.metric === 'probeTtfbMs') {
    const label = rule.metric === 'probeMs' ? 'took' : 'first byte after';
    return `Endpoint probe "${snapshot.name}" ${label} ${Math.round(value)} ms` +
      ` (threshold ${formatValue(rule.value)} ms) - ${snapshot.probeUrl}`;
  }
  return `${snapshot.name}: ${rule.name} - current value ${formatValue(value)} (threshold ${formatValue(rule.value)})`;
}

/** Evaluate all enabled rules against one service (or SSL host) snapshot. */
function evaluate(snapshot) {
  if (!snapshot) return;

  for (const rule of enabledRules()) {
    try {
      evaluateRule(rule, snapshot);
    } catch (err) {
      logger.error(`Alert rule "${rule.id}" failed for ${snapshot.id}:`, err.message);
    }
  }
}

function evaluateRule(rule, snapshot) {
  const value = rule.metric === 'status' ? snapshot.status : snapshot[rule.metric];
  const compare = OPERATORS[rule.operator];
  if (!compare) return;
  const active = db.findActive(rule.id, snapshot.id);

  // Unknown value: don't open OR resolve anything - we simply don't know.
  if (value == null) return;

  const breached = compare(value, rule.value);

  if (breached && !active) {
    let message = buildMessage(rule, snapshot, value);
    try {
      // An uptime rule already says "restarted"; everything else gets the context.
      if (rule.metric !== 'uptimeSec') message += recentStartNote(snapshot.id);
    } catch (err) {
      logger.debug(`Deploy correlation failed for ${snapshot.id}: ${err.message}`);
    }

    const alert = {
      ruleId: rule.id,
      ruleName: rule.name,
      serviceId: snapshot.id,
      serviceName: snapshot.name,
      severity: rule.severity,
      message,
      value: typeof value === 'number' ? value : null,
      threshold: typeof rule.value === 'number' ? rule.value : null,
    };
    db.openAlert(alert);
    logger.warn(`ALERT OPENED [${rule.severity}] ${message}`);
    // A mute window silences Chat only - the alert is still opened and shown.
    const mute = mutes.mutedBy(snapshot.id);
    if (mute) {
      logger.info(`Notification suppressed: "${mute.scope}" is muted until ${mute.until}`);
    } else {
      notifier.notifyOpened(alert);
    }
  } else if (!breached && active) {
    db.resolveAlert(active.id);
    logger.info(`ALERT RESOLVED [${rule.severity}] ${snapshot.name}: ${rule.name}`);
    if (!mutes.isMuted(snapshot.id)) notifier.notifyResolved(active);
  }
}

module.exports = { evaluate, invalidateRules };
