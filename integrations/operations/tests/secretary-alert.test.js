'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { notify } = require('../host_jobs/secretary-alert');

test('failure notice only uses the configured topic and a fixed body', async t => {
  const fs = require('node:fs');
  t.mock.method(fs, 'readFileSync', () => '1234:' + 'x'.repeat(32));
  const settings = { tokenFile: '/private', chatId: '-1', topicId: '24', message: 'private content' };
  const calls = [];
  const send = async (url, options) => {
    calls.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 12 } }) };
  };
  await assert.rejects(notify({ ...settings, topicId: null }, send), /topic/);
  await notify(settings, send);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].message_thread_id, 24);
  assert.equal(calls[0].chat_id, '-1');
  assert.doesNotMatch(calls[0].text, /private/);
  await assert.rejects(notify(settings, async () => ({ ok: true, json: async () => ({ ok: true }) })), /Unconfirmed/);
});
