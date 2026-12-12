'use strict';

/**
 * Tests for the demo (npm run demo). Nothing here opens a port, reads
 * services.json or touches SQLite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { FLEET, startedAt, initialBuild } = require('../scripts/demo/fleet');
const { CYCLE_SEC, PHASES, phaseAt } = require('../scripts/demo/scenario');
const { buildEnv } = require('../scripts/demo');

const byId = new Map(FLEET.map((svc) => [svc.id, svc]));

test('the scenario only breaks services and dependencies that exist', () => {
  for (const phase of PHASES) {
    if (phase.deploy) assert.ok(byId.has(phase.deploy.service), phase.id);
    for (const [id, fault] of Object.entries(phase.faults)) {
      assert.ok(byId.has(id), `${phase.id}: ${id}`);
      for (const component of Object.keys(fault.down || {})) {
        assert.ok(component in byId.get(id).dependencies, `${phase.id}: ${id}/${component}`);
      }
    }
  }
});

test('phaseAt walks the phases in order and repeats', () => {
  assert.equal(phaseAt(0).phase.id, 'calm');
  assert.equal(phaseAt(45).phase.id, 'deploy');
  assert.equal(phaseAt(110).phase.id, 'down');
  assert.equal(phaseAt(CYCLE_SEC - 1).phase.id, 'rollback');
  assert.deepEqual([phaseAt(CYCLE_SEC).phase.id, phaseAt(CYCLE_SEC).cycle], ['calm', 1]);
});

test('the rollback returns to the version the demo started on', () => {
  const rollback = PHASES.find((p) => p.id === 'rollback').deploy;
  assert.equal(rollback.version, byId.get(rollback.service).version);
});

test('builds are stable for a given anchor, so history matches the live fleet', () => {
  const anchor = 1750000000000;
  for (const svc of FLEET) {
    assert.deepEqual(initialBuild(svc, anchor), initialBuild(svc, anchor));
    assert.ok(startedAt(svc, anchor) < anchor);
  }
});

test('the demo server never inherits a webhook, Chat app or other settings', () => {
  const before = { ...process.env };
  try {
    process.env.GCHAT_WEBHOOK_URL = 'https://chat.example.com/real';
    process.env.CHAT_PROJECT_NUMBER = '123';
    process.env.SOME_SECRET = 'x';
    const env = buildEnv('/tmp/demo', { services: 's.json', probes: 'p.json' }, 1);
    assert.equal(env.GCHAT_WEBHOOK_URL, '');
    assert.equal(env.CHAT_PROJECT_NUMBER, '');
    assert.equal(env.SOME_SECRET, undefined);
    assert.equal(env.SERVICES_FILE, 's.json');
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
  }
});

test('the single-file build cannot ship secrets or live config', () => {
  const { INCLUDE, SKIP, windowsHeader, unixHeader } = require('../scripts/build-portable');
  for (const name of ['.env', 'services.json', 'probes.json', 'data', 'dist', '.', '.claude']) {
    assert.ok(!INCLUDE.includes(name), name);
  }
  assert.ok(!SKIP.test('C:\\x\\node_modules\\better-sqlite3\\lib'));
  assert.ok(SKIP.test('/x/node_modules/better-sqlite3/build'));
  assert.ok(SKIP.test('C:\\x\\node_modules\\better-sqlite3\\deps'));
  assert.ok(SKIP.test('/x/node_modules/.bin/semver'), 'symlinks break unpacking on Windows');
  for (const header of [windowsHeader, unixHeader]) {
    assert.equal(header('abc', 0, 'Linux x86_64').length, header('abc', 12345678, 'Linux x86_64').length);
  }
  assert.ok(!unixHeader('abc', 0, 'Linux x86_64').includes('\r'), 'sh rejects CRLF');
  assert.match(unixHeader('abc', 888, 'Darwin arm64'), /tail -c \+889 /, 'macOS tail reads 0889 as octal');
});
