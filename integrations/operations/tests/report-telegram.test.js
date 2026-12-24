'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { deliver } = require('../host_jobs/report-telegram');

const topic = { tokenFile: '/private', chatId: '-42', topicId: 14 };
const dm = { tokenFile: '/private', chatId: '42' };
const token = () => '1234:' + 'x'.repeat(32);
const answer = result => ({ ok: true, json: async () => ({ ok: true, result }) });

test('preview validates the credential locally and never sends', async t => {
  t.mock.method(fs, 'readFileSync', token);
  const send = t.mock.fn();
  for (const settings of [topic, dm]) {
    assert.deepEqual(await deliver({ settings, preview: true, text: 'check' }, send), { checked: true });
  }
  for (const settings of [{ ...topic, topicId: null }, { ...dm, topicId: 4 }, { ...topic, topicId: 0 }]) {
    await assert.rejects(deliver({ settings, preview: false, text: 'check' }, send));
  }
  assert.equal(send.mock.callCount(), 0);
});

test('one confirmed plain-text delivery per part, scoped to the original conversation', async t => {
  t.mock.method(fs, 'readFileSync', token);
  const text = 'Texte *simple* <avec un lien>';
  for (const settings of [topic, dm]) {
    const submit = t.mock.fn(async (url, request) => {
      const body = JSON.parse(request.body);
      assert.deepEqual(body, { chat_id: settings.chatId, text, ...(settings.topicId ? { message_thread_id: 14 } : {}) });
      return answer({ chat: { id: Number(body.chat_id) }, message_thread_id: body.message_thread_id, message_id: 43 });
    });
    assert.deepEqual(await deliver({ settings, preview: false, text }, submit), { messageId: 43 });
    assert.equal(submit.mock.callCount(), 1);
  }
});

test('a proven Telegram rejection differs from a missing response', async t => {
  t.mock.method(fs, 'readFileSync', token);
  const send = t.mock.fn(async () => ({ ok: false, status: 429, json: async () => ({ ok: false, error_code: 429 }) }));
  assert.deepEqual(await deliver({ settings: topic, text: 'x', preview: false }, send), { refused: true });
  assert.equal(send.mock.callCount(), 1);
});

test('unproven acknowledgement, wrong thread and timeouts never trigger a second send', async t => {
  t.mock.method(fs, 'readFileSync', token);
  for (const response of [
    async () => answer({ message_id: 3, chat: { id: -3 }, message_thread_id: 14 }),
    async () => answer({ message_id: 3, chat: { id: -42 }, message_thread_id: 1 }),
    async () => answer({ chat: { id: -42 }, message_thread_id: 14 }),
    async () => { throw new Error('timeout'); }
  ]) {
    const send = t.mock.fn(response);
    await assert.rejects(deliver({ settings: topic, text: 'x', preview: false }, send));
    assert.equal(send.mock.callCount(), 1);
  }
});
