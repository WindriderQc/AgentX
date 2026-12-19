'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { Conversation } = require('../public/browser-conversation');
const { create } = require('../public/conversation-sessions');
const retained = Object.freeze({ ephemeral: false, ephemeralExplicit: false });

function harness({ family = false, backend = 'hermes', warmup = false, beforePost } = {}) {
  const sessionBase = '/api/voice-personas/' + (family ? 'family' : 'private') + '/sessions';
  const events = [], posts = [], transcript = [], turns = [];
  const prefs = { backend, agentId: family ? 'family' : 'main', personaId: 'nestor', personaVersion: 4,
    voice: { presentation: 'masculine' }, language: 'auto', wakeWord: family, ...(!family && retained) };
  let say, policy = retained, heard;
  const sessions = create({ sessionBase, family, runtime: { defaultLanguage: 'en', openClawVoiceWarmup: warmup },
    selected: () => ({ name: 'Nestor' }), reset() { transcript.length = 0; }, onReady(session) { events.push('ready:' + session.sessionId); },
    onPrivacyChange(data) { events.push('privacy:' + data.session.sessionId); },
    async api(url, request) {
      assert.equal(request.method, 'POST');
      const input = JSON.parse(request.body);
      posts.push({ url, input });
      await beforePost?.();
      const session = { ...input, sessionId: 'saved-' + posts.length };
      return { session };
    } });
  const audio = { listen(next) { say = next; }, quiet() {}, close() {}, async play() {} };
  const conversation = new Conversation({
    openAudio: async () => audio, createSession: sessions.start, prepareTurnSession: sessions.prepare,
    requestPolicy: () => policy, wakeAckDelayMs: 0, async transcribe() { return heard; },
    localControl: text => text === 'local' ? { addressed: true } : null,
    async greet(session) { events.push('greeting:' + session.defaultLanguage); transcript.push('hello'); return new ArrayBuffer(1); },
    message(_role, text) { transcript.push(text); }, async synthesize() { return new ArrayBuffer(1); },
    async turn(session, text, _signal, _delta, metadata) {
      turns.push({ id: session.sessionId, text, channel: metadata.inputChannel, files: metadata.attachmentIds });
      return { text: 'answer' };
    }
  });
  const ctx = { window: {}, document: { hidden: false }, navigator: { permissions: { query: async () => ({ state: 'granted' }) } } };
  vm.runInNewContext(readFileSync(require.resolve('../public/conversation-settings'), 'utf8'), ctx);
  return { conversation, prefs, sessions, events, posts, transcript, turns, sessionBase, policy(next) { policy = next; },
    start() { return ctx.window.ConversationSettings.startVoiceOnArrival({ current: () => true, waitForVisible: family,
      start: () => conversation.start(prefs, { automatic: true }) }); },
    say(text) { heard = text; return say(new Blob(['audio'])); } };
}

for (const family of [false, true]) {
  const space = family ? 'family' : 'personal';
  test(space + ' can greet, listen, pause, resume and reload in silence without server history', async () => {
    for (let i = 0; i < 2; i++) {
      const h = harness({ family });
      await h.start();
      assert.equal(h.conversation.state, 'listening');
      await h.say('');
      if (family) { await h.say('ambient sound'); await h.say('Hey Nestor'); }
      await h.say('local');
      h.conversation.stop(true);
      await h.start();
      assert.deepEqual(h.events, ['greeting:en']);
      assert.deepEqual(h.posts, []);
      assert.deepEqual(h.turns, []);
      h.conversation.stop();
    }
  });

  test(space + ' creates one scoped identity at the first utterance and keeps the first message', async () => {
    const h = harness({ family });
    try {
      await h.start();
      await h.say(family ? 'Hey Nestor, bonjour' : 'bonjour');
      assert.equal(h.posts.length, 1);
      assert.equal(h.posts[0].url, h.sessionBase);
      const { input } = h.posts[0];
      assert.equal(input.packId, family ? 'kidx_nestor' : 'personal_operator');
      assert.equal(input.scopeId, space);
      assert.equal(input.backend, 'hermes');
      assert.equal(input.personaVersion, 4);
      if (family) { assert.equal(input.modeId, 'family'); assert.equal(input.ephemeral, undefined); }
      assert.deepEqual(h.transcript, ['hello', 'bonjour', 'answer']);
      await h.conversation.typed('second');
      assert.deepEqual(h.turns.map(t => [t.id, t.channel]), [['saved-1', 'voice'], ['saved-1', 'text']]);
      assert.equal(h.posts.length, 1);
    } finally { h.conversation.stop(); }
  });
}

test('a typed first turn binds its attachment to the same owner before posting the text', async () => {
  const h = harness({ backend: 'agentx' });
  try {
    await h.start();
    assert.equal(await h.conversation.typed('   '), false);
    assert.equal(h.posts.length, 0);
    h.conversation.session = await h.sessions.prepare(h.conversation.session, retained, h.conversation.abort.signal);
    const id = h.conversation.session.sessionId;
    assert.equal(id, 'saved-1');
    assert.equal(await h.conversation.typed('a document', { attachments: [{ id: 'file-1' }] }), true);
    assert.deepEqual(h.turns, [{ id, text: 'a document', channel: 'text', files: ['file-1'] }]);
    assert.equal(h.posts.length, 1);
  } finally { h.conversation.stop(); }
});

test('the first submission uses the current ephemeral choice without creating a retained predecessor', async () => {
  const h = harness();
  try {
    await h.start();
    h.policy({ ephemeral: true, ephemeralExplicit: true, backend: 'agentx' });
    await h.say('une demande');
    assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].input.ephemeral, true);
    assert.equal(h.posts[0].input.backend, 'agentx');
    h.policy({ ephemeral: false, ephemeralExplicit: true });
    await h.say('question suivante');
    assert.equal(h.posts[1].url, h.sessionBase + '/saved-1/privacy');
    assert.deepEqual(h.turns.map(row => row.id), ['saved-1', 'saved-2']);
  } finally { h.conversation.stop(); }
});

test('a saved conversation resumes without a second greeting or a new owner', async () => {
  const h = harness();
  try {
    h.conversation.session = { ...h.prefs, sessionId: 'original' };
    await h.start();
    await h.say('hello');
    assert.deepEqual(h.events, []);
    assert.deepEqual(h.posts, []);
    assert.equal(h.turns[0].id, 'original');
  } finally { h.conversation.stop(); }
});

test('only an enabled personal native warm-up gets an early session', async () => {
  for (const [backend, family, warmup, count] of [
    ['openclaw', false, true, 1], ['openclaw', true, true, 0], ['openclaw', false, false, 0],
    ['opencode', false, true, 0], ['hermes', false, true, 0], ['agentx', false, true, 0]
  ]) {
    const h = harness({ family, backend, warmup });
    await h.start();
    assert.equal(h.posts.length, count);
    assert.equal(Boolean(h.conversation.session.sessionId), count === 1);
    h.conversation.stop();
  }
});

test('concurrent first preparation shares the allocation and an aborted draft cannot follow a new owner', async () => {
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const h = harness({ beforePost: () => wait });
  const control = new AbortController();
  const draft = await h.sessions.start(h.prefs, control.signal);
  const first = h.sessions.prepare(draft, retained, control.signal), second = h.sessions.prepare(draft, retained, control.signal);
  assert.equal(h.posts.length, 1);
  release();
  assert.equal(await first, await second);
  const next = await h.sessions.start(h.prefs, control.signal);
  const late = h.sessions.prepare(next, retained, control.signal);
  control.abort();
  await assert.rejects(late, { name: 'AbortError' });
  assert.deepEqual(h.events, ['ready:saved-1']);
});

test('a typed conversation without voice starts only on submission and prepares the same identity for streaming', async () => {
  const h = harness();
  const { signal } = new AbortController();
  const draft = await h.sessions.start({ ...h.prefs, ...retained }, signal);
  assert.equal(h.posts.length, 0);
  const saved = await h.sessions.prepare(draft, retained, signal);
  assert.equal(await h.sessions.prepare(saved, retained, signal), saved);
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].url, h.sessionBase);
  assert.deepEqual(h.events, ['ready:saved-1']);
});
