'use strict';

/*
 * Unit tests for the side-effect-free modules. None of these require
 * config.js or db.js, so they never read services.json or open SQLite -
 * safe to run anywhere: `npm test`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { slugify, registrableDomain, groupFromUrl } = require('../src/hostnames');
const scope = require('../src/scope');
const { detectStart, buildFingerprint, describeRecent, RESTART_TOLERANCE_MS } = require('../src/deployDetect');
const { availability, errorBudget } = require('../src/sloMath');
const { parse, parseDuration, parseClock, parseMuteArgs } = require('../src/chat/parse');

/* ---------- hostnames ------------------------------------------------------ */

test('slugify makes stable ids', () => {
  assert.equal(slugify('Wallet Service'), 'wallet-service');
  assert.equal(slugify('  --KYC__v2-- '), 'kyc-v2');
  assert.equal(slugify('!!!'), '');
});

test('registrableDomain handles plain, multi-part and IP hosts', () => {
  assert.equal(registrableDomain('shop-pay.example.com'), 'example.com');
  assert.equal(registrableDomain('a.b.example.co.in'), 'example.co.in');
  assert.equal(registrableDomain('co.in'), null);
  assert.equal(registrableDomain('10.0.0.5'), null);
  assert.equal(registrableDomain('localhost'), null);
});

test('groupFromUrl picks the subdomain label nearest the domain', () => {
  assert.equal(groupFromUrl('https://mainapi.example.com/app/fleet'), 'mainapi');
  assert.equal(groupFromUrl('https://mainapi.logistics.example.com/app/partner/kyc'), 'logistics');
  assert.equal(groupFromUrl('https://example.com/x'), 'example.com');
  assert.equal(groupFromUrl('http://10.0.0.5:8080'), '10.0.0.5');
  assert.equal(groupFromUrl('http://localhost:8081'), 'localhost');
  assert.equal(groupFromUrl('not a url'), 'other');
});

/* ---------- mute scopes ---------------------------------------------------- */

const services = [
  { id: 'fleet', name: 'fleet', group: 'mainapi', groupId: 'mainapi' },
  { id: 'kyc', name: 'KYC', group: 'mainapi', groupId: 'mainapi' },
  { id: 'partner-kyc', name: 'partner-kyc', group: 'logistics', groupId: 'logistics' },
];
const ctx = scope.buildContext(services, [
  { id: 'kyc-via-lb', service: 'kyc' },
  { id: 'homepage', service: null },
]);

test('bare tokens keep their segment semantics', () => {
  assert.ok(scope.matches('kyc', 'kyc', ctx));
  assert.ok(scope.matches('kyc', 'health:kyc:redis', ctx));
  assert.ok(!scope.matches('kyc', 'partner-kyc', ctx), 'a token never matches a substring');
  assert.ok(scope.matches('ssl:api.example.com', 'ssl:api.example.com', ctx));
  assert.ok(!scope.matches('ssl:api.example.com', 'ssl:other.example.com', ctx));
  assert.ok(scope.matches('*', 'anything:at:all', ctx));
});

test('group scopes cover services, their dependencies and linked probes', () => {
  assert.ok(scope.matches('group:mainapi', 'fleet', ctx));
  assert.ok(scope.matches('group:mainapi', 'health:kyc:db', ctx));
  assert.ok(scope.matches('group:mainapi', 'probe:kyc-via-lb', ctx));
  assert.ok(!scope.matches('group:mainapi', 'partner-kyc', ctx));
  assert.ok(!scope.matches('group:mainapi', 'probe:homepage', ctx));
  assert.ok(!scope.matches('group:mainapi', 'ssl:api.example.com', ctx));
  assert.ok(!scope.matches('group:nope', 'fleet', ctx));
});

test('a service named like a group stays a service', () => {
  const clash = scope.buildContext([
    { id: 'fleet', name: 'fleet', group: 'fleet', groupId: 'fleet' },
    { id: 'tracker', name: 'tracker', group: 'fleet', groupId: 'fleet' },
  ]);
  assert.ok(!scope.matches('fleet', 'tracker', clash), 'bare "fleet" is the service, not the group');
  assert.ok(scope.matches('group:fleet', 'tracker', clash));
});

test('normalize accepts display names and group names', () => {
  assert.equal(scope.normalize('KYC', ctx, slugify), 'kyc');
  assert.equal(scope.normalize(' * ', ctx, slugify), '*');
  assert.equal(scope.normalize('group:Fleet Ease', ctx, slugify), 'group:fleet-ease');
  assert.equal(scope.normalize('GROUP:mainapi', ctx, slugify), 'group:mainapi');
  assert.equal(scope.normalize('ssl:api.example.com', ctx, slugify), 'ssl:api.example.com');
});

test('describe reports coverage and active alerts', () => {
  const alerts = [
    { id: 1, service_id: 'kyc' },
    { id: 2, service_id: 'health:fleet:redis' },
    { id: 3, service_id: 'partner-kyc' },
  ];
  const group = scope.describe('group:mainapi', ctx, alerts);
  assert.equal(group.kind, 'group');
  assert.deepEqual(group.serviceIds, ['fleet', 'kyc']);
  assert.deepEqual(group.alerts.map((a) => a.id), [1, 2]);

  assert.equal(scope.describe('kyc', ctx, alerts).kind, 'service');
  assert.equal(scope.describe('*', ctx, alerts).alerts.length, 3);
  assert.equal(scope.describe('group:nope', ctx, alerts).kind, 'unknown');
  assert.equal(scope.describe('typo', ctx, alerts).kind, 'unknown');
  assert.deepEqual(scope.describe('health:kyc:redis', ctx, alerts).serviceIds, ['kyc']);
});

/* ---------- restart / deploy detection ------------------------------------ */

test('first sighting records the process start', () => {
  const now = 1_700_000_000_000;
  const ev = detectStart({ uptimeSec: 3600, now, build: 'v1||', version: '1', last: null });
  assert.equal(ev.kind, 'restart');
  assert.equal(ev.at, now - 3600e3);
});

test('poll jitter is not a restart', () => {
  const now = 1_700_000_000_000;
  const last = { at: now - 3600e3, build: 'b1', version: '1' };
  assert.equal(detectStart({ uptimeSec: 3599, now, build: 'b1', version: '1', last }), null);
  assert.equal(detectStart({ uptimeSec: 3600 - RESTART_TOLERANCE_MS / 1000 + 1, now, build: 'b1', version: '1', last }), null);
});

test('uptime going backwards is a restart even seconds after the last one', () => {
  const now = 1_700_000_000_000;
  const last = { at: now - 20e3, build: 'b1', version: '1' };
  const ev = detectStart({ uptimeSec: 5, now, build: 'b1', version: '1', last, prevUptimeSec: 14 });
  assert.equal(ev.kind, 'restart');
  assert.equal(detectStart({ uptimeSec: 15, now, build: 'b1', version: '1', last, prevUptimeSec: 14 }), null);
});

test('a new start with a new build is a deploy, same build a restart', () => {
  const now = 1_700_000_000_000;
  const last = { at: now - 86400e3, build: '1.0||', version: '1.0' };
  const deploy = detectStart({ uptimeSec: 60, now, build: '1.1||', version: '1.1', last });
  assert.equal(deploy.kind, 'deploy');
  assert.equal(deploy.prevVersion, '1.0');
  assert.equal(detectStart({ uptimeSec: 60, now, build: '1.0||', version: '1.0', last }).kind, 'restart');
  assert.equal(detectStart({ uptimeSec: 60, now, build: '', version: null, last }).kind, 'restart',
    'no build info -> cannot claim a deploy');
  assert.equal(detectStart({ uptimeSec: null, now, build: '', version: null, last }), null);
});

test('buildFingerprint reads the common /actuator/info shapes', () => {
  assert.equal(buildFingerprint(null), '');
  assert.equal(buildFingerprint({}), '');
  assert.equal(buildFingerprint({ build: { version: '2.1', time: 't' } }), '2.1||t');
  assert.equal(buildFingerprint({ git: { commit: { id: { abbrev: 'abc', full: 'abcdef' } } } }), '|abcdef|');
  assert.equal(buildFingerprint({ app: { version: '3' }, git: { commit: { id: 'deadbeef' } } }), '3|deadbeef|');
});

test('describeRecent phrases the alert note', () => {
  const at = 1_000_000;
  assert.equal(describeRecent({ kind: 'deploy', at, version: '1.2' }, at + 6 * 60000), 'deployed v1.2 6m before');
  assert.equal(describeRecent({ kind: 'restart', at }, at + 60000), 'restarted 1m before');
  assert.equal(describeRecent(null, at), '');
});

/* ---------- SLO arithmetic ------------------------------------------------- */

const H = 3600e3;

test('availability clips intervals to the window', () => {
  const events = [
    { status: 'UP', at: -10 * H },  // state carried into the window
    { status: 'DOWN', at: 2 * H },
    { status: 'UP', at: 3 * H },
  ];
  const a = availability(events, 0, 10 * H);
  assert.equal(a.coveredMs, 10 * H);
  assert.equal(a.downMs, 1 * H);
  assert.equal(a.downtimes, 1);
  assert.ok(Math.abs(a.availability - 90) < 1e-9);
});

test('time before the first event is not covered', () => {
  const a = availability([{ status: 'UP', at: 5 * H }], 0, 10 * H);
  assert.equal(a.coveredMs, 5 * H);
  assert.equal(a.availability, 100);
  assert.equal(availability([], 0, 10 * H).availability, null);
});

test('DOWN carried into the window counts as an outage; DEGRADED is available', () => {
  const a = availability([
    { status: 'DOWN', at: -1 * H },
    { status: 'DEGRADED', at: 1 * H },
    { status: 'UP', at: 2 * H },
  ], 0, 4 * H);
  assert.equal(a.downMs, 1 * H);
  assert.equal(a.degradedMs, 1 * H);
  assert.equal(a.downtimes, 1);
  assert.equal(a.availability, 75);
});

test('errorBudget for 99.9% over 30 days is ~43 minutes', () => {
  const covered = 30 * 24 * H;
  const b = errorBudget(99.9, covered, 10 * 60000);
  assert.ok(Math.abs(b.allowedMs / 60000 - 43.2) < 1e-6);
  assert.ok(b.remainingPercent > 76 && b.remainingPercent < 77);
  assert.ok(errorBudget(99.9, covered, 60 * 60000).remainingPercent < 0, 'overspent budget goes negative');
  assert.equal(errorBudget(99.9, 0, 0).remainingPercent, null);
});

/* ---------- chat parsing --------------------------------------------------- */

test('parse strips mentions and slashes', () => {
  assert.deepEqual(parse('@OpsBot /status kyc'), { name: 'status', args: ['kyc'] });
  assert.deepEqual(parse('STATUS'), { name: 'status', args: [] });
  assert.deepEqual(parse('   '), { name: 'help', args: [] });
});

test('parseDuration', () => {
  assert.equal(parseDuration('30m'), 30);
  assert.equal(parseDuration('2h'), 120);
  assert.equal(parseDuration('1d'), 1440);
  assert.equal(parseDuration('0m'), null);
  assert.equal(parseDuration('soon'), null);
});

test('parseClock returns the next occurrence', () => {
  const now = new Date(2026, 0, 10, 21, 0, 0);
  assert.equal(parseClock('22:30', now).getTime(), new Date(2026, 0, 10, 22, 30).getTime());
  assert.equal(parseClock('20:00', now).getTime(), new Date(2026, 0, 11, 20, 0).getTime());
  assert.equal(parseClock('25:00', now), null);
});

test('parseMuteArgs handles optional "at HH:MM" and a reason', () => {
  const now = new Date(2026, 0, 10, 21, 0, 0);
  const plain = parseMuteArgs(['1h', 'deploying', 'kyc'], now);
  assert.equal(plain.minutes, 60);
  assert.equal(plain.startsAt, null);
  assert.equal(plain.reason, 'deploying kyc');

  const scheduled = parseMuteArgs(['2h', 'at', '23:00', 'db', 'upgrade'], now);
  assert.equal(scheduled.minutes, 120);
  assert.equal(scheduled.startsAt.getHours(), 23);
  assert.equal(scheduled.reason, 'db upgrade');

  assert.ok(parseMuteArgs(['2h', 'at', 'midnight'], now).error);
});
