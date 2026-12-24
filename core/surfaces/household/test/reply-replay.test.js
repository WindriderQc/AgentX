'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBrowserSessionControls } = require('../browser-session-controls');
const replay = require('../public/reply-replay');

const session = { sessionId: 'personal-session', voice: { language: 'en' } };
const paused = {
  sessionId: session.sessionId, clientTurnId: 'original-turn', channel: 'voice', outcome: 'completed',
  textRetention: 'full', replyText: 'Voici la réponse interrompue.', speechLanguage: 'fr',
  voiceTimings: { playbackOutcome: 'user_paused' }
};

function fixture() {
  class Element {
    constructor() { this.children = []; this.dataset = { turn: paused.clientTurnId }; this.ownerDocument = doc; }
    append(...nodes) { this.children.push(...nodes); }
    setAttribute() {}
    querySelector() { return this.children.find(node => node.className?.includes('conversation-reply-replay')); }
  }
  const doc = { createElement: () => new Element() };
  const row = new Element(), calls = [];
  const host = { querySelectorAll: () => [row], contains: node => node === row };
  let currentSession = session, micOpen = false, resolvePlayback;
  const player = {
    speak(fetch, { segments }) {
      calls.push(segments);
      return new Promise(resolve => {
        resolvePlayback = resolve;
        void fetch(new AbortController().signal, segments[0]);
      });
    },
    cancel() { calls.push('cancel'); resolvePlayback?.(); }
  };
  const controller = replay.create({
    host, base: '/sessions', getSession: () => currentSession, getLanguage: () => 'fr',
    api: async url => { calls.push(url); return { turn: paused }; },
    mayPlay: () => !micOpen, beforePlay: () => {},
    speech: { splitSpeechText: text => [text], speechText: text => text },
    makePlayer: () => player,
    synthesize: answer => { calls.push({ text: answer.text, language: answer.language }); }
  });
  return { row, calls, controller, mute: value => { micOpen = !value; },
    switchSession: () => { currentSession = { sessionId: 'another-session' }; } };
}

test('only a full saved voice answer tied to interrupted playback can be offered for replay', () => {
  assert.equal(replay.savedAnswer(paused, session).text, paused.replyText);
  for (const change of [
    { voiceTimings: { playbackOutcome: 'completed' } }, { channel: 'text' }, { outcome: 'cancelled' },
    { interrupted: true }, { textRetention: 'preview' }, { replyText: '' }, { sessionId: 'another-session' }
  ]) assert.equal(replay.savedAnswer({ ...paused, ...change }, session), null);
  assert.equal(replay.savedAnswer(paused, { ...session, ephemeral: true }), null);
});

test('the exact saved turn can be replayed once with the mic closed and stopped during playback', async () => {
  const h = fixture();
  await h.controller.refresh(session, paused.clientTurnId, paused.voiceTimings);
  h.controller.bind(h.row, paused);
  assert.equal(h.row.children.length, 1);
  const [button, status] = h.row.children[0].children;
  h.mute(false);
  await button.onclick();
  assert.match(status.textContent, /Mettez la voix en pause/);
  assert.equal(h.calls.length, 1);
  h.mute(true);
  const playing = button.onclick();
  assert.equal(button.textContent, 'Arrêter la relecture');
  await button.onclick();
  await playing;
  assert.deepEqual(h.calls, ['/sessions/personal-session/history?turnId=original-turn',
    [paused.replyText], { text: paused.replyText, language: 'fr' }, 'cancel']);
  assert.equal(status.textContent, 'Relecture arrêtée.');
  h.switchSession();
  await button.onclick();
  assert.equal(h.calls.length, 4);
});

test('exact OpenClaw history reads the retained turn in its own personal scope without native recovery', async () => {
  const routes = new Map(), lookups = [];
  const stored = { ...session, packId: 'personal_operator', scopeId: 'personal',
    modeId: 'operator', status: 'active', backend: 'openclaw' };
  const register = createBrowserSessionControls({
    personas: { get: (path, callback) => routes.set(path, callback), post() {} },
    conversations: {
      async getSession(filter) { return Object.entries(filter).every(([key, value]) => stored[key] === value) ? stored : null; },
      async getTurn(filter) { lookups.push(filter); return paused; }
    },
    envelope: (res, body, status = 200) => res.reply(status, body),
    fail: (res, status, message, code) => res.reply(status, { message, code }),
    cleanText: value => String(value || ''), validClientTurnId: value => value === paused.clientTurnId,
    reconcileConversation() { assert.fail('OpenClaw exact history must never invoke native recovery'); }
  });
  register('/private', 'personal_operator', 'personal');
  const get = sessionId => new Promise(resolve => routes.get('/private/sessions/:sessionId/history')(
    { params: { sessionId }, query: { turnId: paused.clientTurnId } },
    { set() {}, reply: (status, body) => resolve({ status, body }) }
  ));
  const received = await get(session.sessionId);
  assert.equal(received.status, 200);
  assert.equal(received.body.turn.replyText, paused.replyText);
  assert.equal((await get('another-session')).status, 404);
  assert.deepEqual(lookups, [{ sessionId: session.sessionId, packId: 'personal_operator',
    scopeId: 'personal', clientTurnId: paused.clientTurnId }]);
});

test('recovery reads only the original personal OpenCode identity, without a screen page or a second prompt', async () => {
  const calls = [], noOp = () => {};
  const turn = { sessionId: session.sessionId, clientTurnId: 'original-turn', outcome: 'completed',
    traceId: 'trace', replyText: 'Saved answer', speechLanguage: 'en' };
  const options = { session: { ...session, backend: 'opencode' }, turnId: turn.clientTurnId,
    current: () => true, sessionBase: '/sessions', signal: new AbortController().signal,
    api: async (path, init) => { calls.push(path); assert.equal(init.method, undefined); return { turn }; },
    showPageBlocks: noOp, showTools: noOp, showExecution: noOp, activity: noOp, status: {} };
  assert.deepEqual(await replay.recover(options), { text: 'Saved answer', language: 'en' });
  assert.equal(await replay.recover({ ...options, family: true }), null);
  assert.equal(await replay.recover({ ...options, session: { ...options.session, ephemeral: true } }), null);
  assert.deepEqual(calls, ['/sessions/personal-session/history?turnId=original-turn']);
});

function lostResponse(lookup) {
  const calls = [], events = [], noOp = () => {};
  const turn = { sessionId: session.sessionId, clientTurnId: 'original-turn', outcome: 'completed',
    traceId: 'trace', replyText: 'Saved answer', speechLanguage: 'en' };
  const options = { session: { ...session, backend: 'agentx' }, turnId: turn.clientTurnId,
    current: () => true, sessionBase: '/sessions', signal: new AbortController().signal, turnLanguage: 'fr',
    api: async (path, init) => {
      calls.push(path);
      assert.equal(init.method, undefined);
      assert.equal(init.body, undefined);
      return lookup(turn);
    },
    showPageBlocks: noOp, showTools: noOp, showExecution: noOp, showWritten: row => events.push(row.outcome),
    activity: state => events.push(state), status: {} };
  return { options, calls, events };
}

test('any retained personal conversation can recover a lost reply with just its exact read', async () => {
  for (const backend of ['agentx', 'openclaw', 'hermes', 'opencode']) {
    const { calls, events, options } = lostResponse(turn => ({ turn }));
    options.session.backend = backend;
    assert.deepEqual(await replay.recover(options), { text: 'Saved answer', language: 'en' }, backend);
    assert.deepEqual(events, ['done']);
    assert.deepEqual(calls, ['/sessions/personal-session/history?turnId=original-turn']);
  }
});

test('recovery only continues the missing speech after an exact streamed prefix', async () => {
  for (const [streamedText, expected] of [
    ['Saved an', [['swer', 'en']]], ['Saved answer', []], ['Saved another', []], ['', []]
  ]) {
    const deltas = [];
    const { options } = lostResponse(turn => ({ turn }));
    const answer = await replay.recover({ ...options, streamedText, onDelta: (...args) => deltas.push(args) });
    assert.deepEqual(deltas, expected, streamedText);
    assert.equal(answer.text, 'Saved answer');
  }
});

test('a mismatched or inaccessible receipt never completes the turn or invites a resend', async () => {
  for (const lookup of [
    turn => ({ turn: { ...turn, clientTurnId: 'different' } }),
    turn => ({ turn: { ...turn, sessionId: 'different' } }),
    turn => ({ turn: { ...turn, interrupted: true } }),
    turn => ({ turn: { ...turn, textRetention: 'preview' } }),
    () => { throw Object.assign(new Error('Unavailable'), { status: 404 }); }
  ]) {
    const { calls, events, options } = lostResponse(lookup);
    const answer = await replay.recover({ ...options, streamedText: 'Saved', onDelta: () => assert.fail('invalid continuation') });
    assert.equal(answer.awaitingOriginalReply, true);
    assert.match(answer.text, /historique/);
    assert.equal(events.includes('done'), false);
    assert.equal(calls.length, 1);
  }
});

test('a failed retained outcome is marked failed without speaking its body as an answer', async () => {
  const { options, events } = lostResponse(turn => ({ turn: { ...turn, outcome: 'failed' } }));
  const answer = await replay.recover(options);
  assert.equal(answer.awaitingOriginalReply, true);
  assert.doesNotMatch(answer.text, /Saved answer/);
  assert.match(answer.text, /Échec/);
  assert.ok(events.includes('failed'));
  assert.equal(events.includes('done'), false);
});

test('a confirmed Hermes cancellation closes the turn without presenting its partial answer', async () => {
  const { options, events } = lostResponse(turn => ({ turn: { ...turn, interrupted: true, outcome: 'cancelled' } }));
  options.session.backend = 'hermes';
  options.workflow = { stream: (id, event) => events.push(event.type) };
  assert.deepEqual(await replay.recover(options), {
    text: 'Demande annulée.', language: 'fr', cancelled: true, awaitingOriginalReply: true
  });
  assert.deepEqual(events, ['interrupted', 'execution-interrupted']);
});

test('changing sessions while reading a receipt discards the old result', async () => {
  let current = true;
  const { options, events, calls } = lostResponse(turn => { current = false; return { turn }; });
  assert.equal(await replay.recover({ ...options, current: () => current }), null);
  assert.equal(calls.length, 1);
  assert.deepEqual(events, []);
});

test('a transient history failure and a pending receipt retry only the original read', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { options, calls } = lostResponse(turn => {
    if (calls.length === 1) throw new Error('Disconnected');
    return calls.length === 2 ? { turn: null } : { turn };
  });
  const recovery = replay.recover(options);
  for (let attempt = 1; attempt <= 2; ++attempt) {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, attempt);
    t.mock.timers.tick(1600);
  }
  assert.equal((await recovery).text, 'Saved answer');
  assert.deepEqual(calls, Array(3).fill('/sessions/personal-session/history?turnId=original-turn'));
});

test('an explicit rejection is preserved when no retained turn exists', async () => {
  const { options, calls } = lostResponse(() => ({ turn: null }));
  assert.equal(await replay.recover({ ...options, reportedError: true }), null);
  assert.equal(calls.length, 1);
});

test('invalid, failed or unrelated 202 receipts cannot display a reply', async () => {
  const { options, calls } = lostResponse(() => assert.fail('Unexpected history lookup'));
  const reply = { text: 'Unrelated answer' };
  for (const saved of [undefined, { reply, turnId: 'different' }, { reply, sessionId: 'different' }, { reply, outcome: 'failed' }, { reply, interrupted: true }]) {
    assert.equal(await replay.savedReply({ ...options, saved }), null);
  }
  assert.deepEqual(calls, []);
});

test('an older reply receipt cannot pass off a matching interrupted history row as a completed answer', async () => {
  const { options, events, calls } = lostResponse(turn => ({ turns: [{ ...turn, interrupted: true }] }));
  const saved = { reply: { text: 'Partial text' }, traceId: 'trace' };
  assert.equal(await replay.savedReply({ ...options, saved }), null);
  assert.deepEqual(calls, ['/sessions/personal-session/history']);
  assert.deepEqual(events, []);
});
