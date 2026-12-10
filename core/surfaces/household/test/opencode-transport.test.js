'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenCodeTransport, assistantText, basicHeader } = require('../../../src/services/conversations/opencodeTransport');
const { conversationBackend } = require('../conversation-executor');

const env = { HOUSEHOLD_OPENCODE_URL: 'http://opencode.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'synthetic-only' };
const reply = value => Response.json(value);
const messages = rows => reply({ data: rows });
const assistant = text => ({ id: 'msg_synthetic', type: 'assistant', agent: 'build',
  content: [{ type: 'reasoning', text: 'Never speak this internal text' }, { type: 'text', text }] });

function fixture(options = {}) {
  const calls = [], writes = [], deltas = [];
  let saved;
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname;
    calls.push({ path, method: init.method, headers: init.headers, body: init.body && JSON.parse(init.body) });
    if (options.fetch) return options.fetch(path, init, calls);
    if (path === '/api/session' && init.method === 'POST') return reply({ data: [{ id: 'ses_synthetic' }] });
    if (path.endsWith('/message')) return messages([
      { id: 'msg_user', type: 'user', text: 'Salut' },
      assistant(options.replyText ?? 'Bonjour!'),
    ]);
    return reply({});
  };
  const request = { backend: 'opencode', turnId: 'synthetic-turn',
    session: { sessionId: 'synthetic-session', packId: 'personal_operator', scopeId: 'personal' },
    pack: { id: 'personal_operator' }, text: 'Salut', history: [],
    turnContext: 'Synthetic selected personal fact', signal: new AbortController().signal,
    onDelta: value => deltas.push(value) };
  const run = createOpenCodeTransport({ env, fetchImpl, pollMs: 1, timeoutMs: 200,
    persist: async (_id, value) => { if (options.persistFailure) throw new Error('Synthetic write failure'); saved = value; writes.push(value); } });
  return { run, request, calls, writes, deltas, saved: () => saved };
}

test('OpenCode posts the user text and reads back only the assistant reply', async () => {
  const f = fixture();
  const result = await f.run(f.request);
  assert.equal(result.text, 'Bonjour!');
  assert.deepEqual(f.deltas, ['Bonjour!']);
  assert.equal(f.saved().state, 'completed');
  assert.equal(f.saved().sessionId, 'ses_synthetic');
  const prompt = f.calls.find(call => call.path.endsWith('/prompt'));
  assert.equal(prompt.method, 'POST');
  assert.deepEqual(prompt.body, { text: 'Salut' });
  // Reasoning parts never become the reply.
  assert.ok(!JSON.stringify(result).includes('Never speak'));
});

test('OpenCode authenticates with HTTP Basic and never leaks the password into the result', async () => {
  const f = fixture();
  await f.run(f.request);
  const expected = basicHeader('synthetic-only');
  assert.equal(f.calls[0].headers.Authorization, expected);
  assert.ok(!JSON.stringify(f.calls.map(c => c.headers)).includes('synthetic-only'));
});

test('OpenCode reuses one native session across turns and never creates a second', async () => {
  const f = fixture();
  await f.run(f.request);
  await f.run({ ...f.request, text: 'Encore', turnId: 'synthetic-turn-2' });
  assert.equal(f.calls.filter(call => call.path === '/api/session' && call.method === 'POST').length, 1);
  assert.equal(f.writes.at(-1).sessionId, 'ses_synthetic');
});

test('conversationBackend rejects opencode when it is not configured', () => {
  assert.throws(() => conversationBackend('opencode', {}), /OpenCode is not configured/);
  assert.equal(conversationBackend('opencode', env), 'opencode');
});

test('a running OpenCode turn is never replayed through a second native turn', async () => {
  const f = fixture();
  const session = { sessionId: 'synthetic-session', packId: 'personal_operator', scopeId: 'personal',
    openCodeRuntime: { sessionId: 'ses_synthetic', state: 'running' } };
  await assert.rejects(f.run({ ...f.request, session }), /has not finished/);
});

test('assistantText reads the OpenCode message shape and ignores reasoning', () => {
  const rows = [{ type: 'user', text: 'Salut' }, assistant('Bonjour!')];
  assert.equal(assistantText(rows), 'Bonjour!');
  assert.equal(assistantText([]), '');
});