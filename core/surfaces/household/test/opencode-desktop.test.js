'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { createOpenCodeTransport } = require('../../../src/services/conversations/opencodeTransport');
const { createReplyChannels } = require('../reply-channels');
const { speechOptions } = require('../opencode-turn');

const env = { HOUSEHOLD_OPENCODE_URL: 'http://synthetic.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'test' };
const session = { backend: 'opencode', packId: 'personal_operator', openCodeRuntime: { sessionId: 'ses_target' } };
const assistant = (id, text) => ({ id, type: 'assistant', finish: 'stop',
  content: [{ type: 'reasoning', text: 'private' }, { type: 'tool', text: 'hidden' }, { type: 'text', text }] });

test('Desktop history follows native cursors and anchors repeated text by id without generating a turn', async () => {
  const localId = 'msg_' + createHash('sha256').update('ses_target/browser').digest('hex').slice(0, 24);
  const head = assistant('last', 'Native');
  const pages = [
    { data: [head] },
    { data: [head, { type: 'user', id: 'desk2', text: 'Repeat' }, assistant('browser-reply', 'Local'),
      { type: 'user', id: localId, text: 'Repeat' }, assistant('first', 'First')], cursor: { next: 'older' } },
    { data: [{ type: 'system', id: 'hidden', text: 'private' }, { type: 'user', id: 'desk1', text: 'Repeat' }] },
    { data: [head] }
  ];
  const transport = createOpenCodeTransport({ env, fetchImpl: async (url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(new URL(url).pathname, '/api/session/ses_target/message');
    if (pages.length === 2) assert.equal(new URL(url).searchParams.get('cursor'), 'older');
    return Response.json(pages.shift());
  } });
  const read = () => [{ clientTurnId: 'browser' }];
  const result = await transport.desktopHistory(session, null, read);
  assert.deepEqual(result.turns, [
    { id: 'desk1', inputText: 'Repeat', replyText: 'First', beforeTurnId: 'browser' },
    { id: 'desk2', inputText: 'Repeat', replyText: 'Native', beforeTurnId: null },
  ]);
  assert.equal((await transport.desktopHistory(session, result.revision, assert.fail)).unchanged, true);
  for (const patch of [{ ephemeral: true }, { backend: 'hermes' }, { packId: 'family' }, { openCodeRuntime: null }]) {
    assert.equal(await transport.desktopHistory({ ...session, ...patch }, null, assert.fail), null);
  }
});

test('OpenCode speaks a bounded result and question only after completion, retaining the code on screen', () => {
  const speech = [];
  const channels = createReplyChannels({ language: 'fr', ...speechOptions('fr'), onSay: text => speech.push(text) });
  channels.push('Les tests passent.\n```js\nconst secretName = 1;\n');
  channels.push('```\n+ return secretName;\nVoulez-vous continuer ?');
  assert.deepEqual(speech, []);
  const result = channels.end({ completed: true });
  assert.equal(speech.join(''), 'Les tests passent. Voulez-vous continuer ?');
  assert.equal(result.say, speech.join(''));
  assert.match(JSON.stringify(result.display), /secretName/);
  assert.equal(channels.end().say, result.say);
  assert.equal(speech.length, 1);
});

test('raw patches, commands and code-only answers never become a line-by-line reading', () => {
  const { projectCompletedSpeech } = speechOptions('fr');
  for (const raw of ['const id = 1;\nrun(id)', 'diff --git a/index.js b/index.js\n+ added\n- removed', 'npm run test']) {
    assert.equal(projectCompletedSpeech(raw), 'Les détails sont à l’écran.');
  }
});
