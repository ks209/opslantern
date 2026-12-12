'use strict';

/**
 * Fills the demo's throwaway database with a month of invented history, so
 * charts, SLOs, deployments and alert history have something to show from the
 * first page load. Run by scripts/demo.js, never by hand.
 */

// Last line of defence: src/db.js falls back to the real database when DB_FILE
// is missing, and this file writes fake rows.
if (process.env.OPSLANTERN_DEMO !== '1' || !process.env.DB_FILE) {
  console.error('scripts/demo/seed.js only runs as part of `npm run demo`.');
  process.exit(1);
}

const Database = require('better-sqlite3');
const config = require('../../src/config');
const db = require('../../src/db');
const { buildFingerprint } = require('../../src/deployDetect');
const { DAY, FLEET, buildOf, startedAt, initialBuild } = require('./fleet');

const MINUTE = 60000;
const anchor = Number(process.env.DEMO_ANCHOR);
const fingerprint = (build) => buildFingerprint({ build, git: { commit: { id: build.commit } } });

/** Past incidents: daysAgo / minutes long. DOWN ones spend error budget. */
const INCIDENTS = [
  { service: 'notification-service', daysAgo: 8.75, minutes: 52, rule: 'service-down' },
  { service: 'payments-service', daysAgo: 5.3, minutes: 14, rule: 'service-down' },
  { service: 'search-service', daysAgo: 2.6, minutes: 31, rule: 'cpu-above-90', value: 93.4 },
  { service: 'identity-service', daysAgo: 1.4, minutes: 4, rule: 'service-down' },
  { service: 'checkout-service', daysAgo: 0.35, minutes: 18, rule: 'error-rate-above-10', value: 12.7 },
];

function seedDeploys() {
  for (const svc of FLEET) {
    const current = startedAt(svc, anchor);
    const [major, minor, patch] = svc.version.split('.').map(Number);
    // Two earlier releases, then the one running now.
    const releases = [
      { version: `${major}.${Math.max(0, minor - 1)}.${patch + 2}`, at: current - 16 * DAY },
      { version: `${major}.${minor}.${Math.max(0, patch - 1)}`, at: current - 6.5 * DAY },
    ].filter((r) => r.version !== svc.version);
    let prev = null;
    for (const r of releases) {
      const build = buildOf(svc.id, r.version, r.at - 20 * MINUTE);
      db.insertServiceEvent({ serviceId: svc.id, kind: prev ? 'deploy' : 'restart', at: r.at, version: r.version, prevVersion: prev, build: fingerprint(build) });
      prev = r.version;
    }
    db.insertServiceEvent({ serviceId: svc.id, kind: 'deploy', at: current, version: svc.version, prevVersion: prev, build: fingerprint(initialBuild(svc, anchor)) });
  }
}

function seedStatus() {
  for (const svc of FLEET) db.insertStatusEvent(svc.id, 'UP', anchor - 30 * DAY);
  for (const inc of INCIDENTS.filter((i) => i.rule === 'service-down')) {
    const from = anchor - inc.daysAgo * DAY;
    db.insertStatusEvent(inc.service, 'DOWN', from);
    db.insertStatusEvent(inc.service, 'UP', from + inc.minutes * MINUTE);
  }
}

function seedAlerts() {
  const raw = new Database(config.dbFile); // src/db.js only writes alerts stamped "now"
  const insert = raw.prepare(
    `INSERT INTO alerts (rule_id, rule_name, service_id, service_name, severity, message, value, threshold, status, started_at, resolved_at)
     VALUES (@id, @name, @service, @service, @severity, @message, @value, @threshold, 'RESOLVED', @from, @to)`
  );
  for (const inc of INCIDENTS) {
    const rule = config.alertRules.find((r) => r.id === inc.rule);
    if (!rule) continue;
    const from = anchor - inc.daysAgo * DAY;
    insert.run({
      id: rule.id, name: rule.name, service: inc.service, severity: rule.severity,
      message: inc.value == null
        ? `${inc.service} is DOWN (Health endpoint reports DOWN)`
        : `${inc.service}: ${rule.name} - current value ${inc.value} (threshold ${rule.value})`,
      value: inc.value == null ? null : inc.value,
      threshold: typeof rule.value === 'number' ? rule.value : null,
      from: new Date(from).toISOString(), to: new Date(from + inc.minutes * MINUTE).toISOString(),
    });
  }
  raw.close();
}

/** One history point. Quiet at night, busiest in the afternoon. */
function point(svc, t) {
  const hour = new Date(t).getHours() + new Date(t).getMinutes() / 60;
  const load = 0.55 + 0.45 * Math.sin(((hour - 9) / 24) * 2 * Math.PI);
  const jitter = (amount) => 1 + (Math.random() - 0.5) * amount;
  const incident = INCIDENTS.find((i) => {
    const from = anchor - i.daysAgo * DAY;
    return i.service === svc.id && t >= from && t < from + i.minutes * MINUTE;
  });
  const down = incident && incident.rule === 'service-down';
  const heapMax = 512 * 1024 * 1024;
  const heapPercent = Math.min(95, svc.heap * 100 + 10 * load * jitter(0.6));
  const cpu = incident && incident.rule === 'cpu-above-90' ? 93 * jitter(0.03) : (svc.cpu * 100 + 10 * load) * jitter(0.25);
  const active = Math.round((2 + 4 * load) * jitter(0.5));
  return {
    serviceId: svc.id, t, cpu, sysCpu: Math.min(99, cpu + 9),
    heapUsed: (heapPercent / 100) * heapMax, heapMax, heapPercent,
    nonHeapUsed: 100 * 1024 * 1024, threads: Math.round(44 + 14 * load * jitter(0.4)),
    rps: svc.rps * (0.45 + 0.65 * load) * jitter(0.12) * (down ? 0.2 : 1),
    errorRate: down ? 48 * jitter(0.3) : incident && incident.rule === 'error-rate-above-10' ? 12.7 * jitter(0.15) : 0.03 * Math.random(),
    avgMs: svc.latencyMs * jitter(0.3) * (incident ? 4 : 1),
    hikariActive: active, hikariIdle: Math.max(0, 8 - active), hikariPending: down ? 6 : 0,
    diskPercent: svc.diskUsed * 100,
  };
}

function seedMetrics() {
  const times = [];
  // Coarse for the week, then fine for the last three hours so 1h/3h look right.
  for (let t = anchor - 7 * DAY; t < anchor - 3 * 3600e3; t += 5 * MINUTE) times.push(t);
  for (let t = anchor - 3 * 3600e3; t < anchor - 10000; t += 20000) times.push(t);
  const rows = [];
  for (const t of times) {
    const points = FLEET.map((svc) => point(svc, t));
    const rps = points.reduce((sum, p) => sum + p.rps, 0);
    const weighted = (field) => points.reduce((sum, p) => sum + p[field] * p.rps, 0) / rps;
    rows.push(...points, { serviceId: db.AGGREGATE_ID, t, rps, errorRate: weighted('errorRate'), avgMs: weighted('avgMs') });
  }
  db.insertMetricPoints(rows);
}

seedDeploys();
seedStatus();
seedAlerts();
seedMetrics();
db.insertAudit({ actor: 'demo', source: 'system', action: 'demo.seed', target: null, detail: 'Invented history for the demo fleet' });
db.close();
