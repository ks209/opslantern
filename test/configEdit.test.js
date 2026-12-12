'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeServiceUrl, buildService, buildProbe, relinkProbes, parseStatuses, explainCheck } = require('../src/configEdit');

test('service URLs are trimmed to the part before /actuator', () => {
  assert.equal(normalizeServiceUrl(' https://a.example.com/shop/actuator/health?x=1 '), 'https://a.example.com/shop');
  assert.equal(normalizeServiceUrl('localhost:8080/'), 'http://localhost:8080');
  assert.equal(normalizeServiceUrl('http://a.example.com/actuators'), 'http://a.example.com/actuators');
  for (const bad of ['', 'ftp://a', 'http://', 'https://user:pw@a.example.com']) {
    assert.throws(() => normalizeServiceUrl(bad), { status: 400 }, bad);
  }
});

test('names and URLs must be unique, and unknown fields survive an edit', () => {
  const others = [{ name: 'Order Service', url: 'http://orders:8080/' }];
  assert.throws(() => buildService({ name: 'order-service', url: 'http://x' }, others), { status: 409 });
  assert.throws(() => buildService({ name: 'b', url: 'http://orders:8080' }, others), { status: 409 });
  assert.throws(() => buildService({ name: '!!', url: 'http://x' }, others), { status: 400 });
  assert.deepEqual(
    buildService({ name: 'B', url: 'http://b', group: '' }, others, { name: 'A', url: 'http://a', group: 'G', owner: 'me' }),
    { name: 'B', url: 'http://b', owner: 'me' }
  );
});

test('probes stay read-only and keep their headers', () => {
  assert.throws(() => buildProbe({ name: 'p', url: 'http://a', method: 'POST' }, [], new Set()), /GET or HEAD/);
  assert.throws(() => buildProbe({ name: 'p', url: 'http://a', service: 'ghost' }, [], new Set(['kyc'])), /Unknown service/);
  const probe = buildProbe({ name: 'p', url: 'http://a' }, [], new Set(), { headers: { X: '1' }, expectBody: 'old' });
  assert.deepEqual(probe, { headers: { X: '1' }, name: 'p', url: 'http://a/', method: 'GET', expectStatus: [200] });
});

test('probes follow a renamed service', () => {
  const entries = [{ name: 'a', service: 'kyc' }, { name: 'b', service: 'kyc-2' }, { name: 'c' }, null];
  assert.deepEqual(relinkProbes(entries, 'kyc', 'identity'), [
    { name: 'a', service: 'identity' }, { name: 'b', service: 'kyc-2' }, { name: 'c' }, null,
  ]);
  assert.equal(entries[0].service, 'kyc');
  assert.equal(relinkProbes(entries, 'ghost', 'x'), null);
});

test('parseStatuses', () => {
  assert.deepEqual(parseStatuses('200, 401 200'), [200, 401]);
  assert.deepEqual(parseStatuses(''), [200]);
  assert.throws(() => parseStatuses('20x'));
});

test('a failed check says what to do about it', () => {
  const no = { ok: false };
  const explain = (health) => explainCheck({ health, info: no, metrics: no, loggers: no, scheduledtasks: no }).checks[0].detail;
  assert.match(explain({ ok: false, status: 401, message: 'HTTP 401' }), /cannot sign in/);
  assert.match(explain({ ok: false, status: 404, message: 'HTTP 404' }), /context path/);
  assert.match(explain({ ok: false, message: 'ECONNREFUSED' }), /nothing is listening/);
});
