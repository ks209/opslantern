'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWebhookUrl, maskWebhook, parseSeverities, explainSendError } = require('../src/webhook');

const URL_OK = 'https://chat.googleapis.com/v1/spaces/AAAAexample/messages?key=k1&token=s3cret';

test('only complete Google Chat webhook links are accepted', () => {
  assert.equal(parseWebhookUrl(` ${URL_OK} `), URL_OK);
  for (const bad of [
    '', 'nonsense', URL_OK.replace('https', 'http'), URL_OK.replace('&token=s3cret', ''),
    URL_OK.replace('chat.googleapis.com', 'chat.googleapis.com.evil.example'),
    URL_OK.replace('chat.googleapis.com', 'chat.googleapis.com:8443'),
    URL_OK.replace('https://', 'https://user:pw@'), 'http://169.254.169.254/v1/spaces/a/messages?key=k&token=t',
    URL_OK.replace('/messages', '/messages/../../x'),
  ]) assert.throws(() => parseWebhookUrl(bad), { status: 400 }, bad);
});

test('nothing shown or logged contains the key or token', () => {
  assert.equal(maskWebhook(URL_OK), 'Google Chat space AAAA…');
  assert.equal(maskWebhook('https://hooks.example.com/s3cret'), 'a custom webhook');
  assert.equal(maskWebhook(''), '');
  const errors = [400, 401, 403, 404, 429, 500].map((status) => Object.assign(new Error(`HTTP ${status} from ${URL_OK}`), { status }));
  errors.push(new Error(`Timeout after 5000ms calling ${URL_OK}`), new Error(`Invalid JSON from ${URL_OK}`));
  errors.push(Object.assign(new Error('fetch failed'), { cause: { code: 'ENOTFOUND' } }));
  for (const err of errors) assert.doesNotMatch(explainSendError(err), /s3cret|k1|https?:/);
});

test('parseSeverities keeps known ones in order', () => {
  assert.deepEqual(parseSeverities('warning, CRITICAL,bogus'), ['critical', 'warning']);
  assert.deepEqual(parseSeverities(['serious']), ['serious']);
  assert.deepEqual(parseSeverities(undefined), []);
});
