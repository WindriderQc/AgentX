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

test('OpenCode speaks only after completion, retaining the code on screen', () => {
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

test('OpenCode keeps the middle, repetitions and ending of a long spoken answer in order', () => {
  const speech = [];
  const channels = createReplyChannels({ ...speechOptions('fr'), onSay: text => speech.push(text) });
  const story = 'On part ? Encore. Encore. ' + 'La route traverse ' + 'une forêt puis '.repeat(25)
    + 'un village. Le billet coûte 15 $ ; garde la monnaie. Tu me suis ? Nous voilà arrivés.';
  for (let i = 0; i < story.length; i += 7) channels.push(story.slice(i, i + 7));
  assert.deepEqual(speech, []);
  const result = channels.end({ completed: true });
  assert.equal(result.say, story);
  assert.deepEqual(speech, [story]);
  assert.equal(result.written.segments[0].text, story);
});

test('OpenCode speaks short and long prose lists while leaving technical material on screen', () => {
  const list = '- One.\n- Two.\n- Three.\n- Four.\n- Five.';
  const channels = createReplyChannels({ language: 'en', allowSecrets: true, ...speechOptions('en') });
  channels.push('## Directions\n- Take the path.\n- Turn left.\nCount the bridges.\n' + list);
  channels.push('\nUse the gate.\n- npm run check\n- `git status`\n<show kind="secret">private</show>');
  channels.push('<show kind="list">Display only</show>\nEnjoy the view.');
  const result = channels.end({ completed: true });
  assert.equal(result.say.replace(/\s+/g, ' '),
    'Directions Take the path. Turn left. Count the bridges. One. Two. Three. Four. Five. Use the gate. Enjoy the view.');
  assert.equal(result.display.find(block => block.kind === 'list').body, list);
});

test('OpenCode skips patch hunks, commands and fenced content between spoken paragraphs', () => {
  const channels = createReplyChannels({ ...speechOptions('fr') });
  channels.push('Avant.\ndiff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n- ancien\n+ nouveau\n- autre\n+ changé\n contexte\n');
  channels.push('Ensuite.\n~~~sh\nmasqué\n~~~\nAprès.\nLa fonction `foo()` marche.\nFin.');
  assert.equal(channels.end({ completed: true }).say.replace(/\s+/g, ' '), 'Avant. Ensuite. Après. La fonction marche. Fin.');
});

test('raw patches, commands and code-only answers never become a line-by-line reading', () => {
  const { projectCompletedSpeech } = speechOptions('fr');
  for (const raw of ['const id = 1;\nrun(id)', 'diff --git a/index.js b/index.js\n+ added\n- removed',
    '- removed\n+ added', '+added\n+more', 'npm run test', '$ make all', '- git status']) {
    assert.equal(projectCompletedSpeech(raw), 'Les détails sont à l’écran.');
  }
});
