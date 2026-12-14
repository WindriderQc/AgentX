'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { setImmediate: tick } = require('node:timers/promises');
const { registerOpenClawProtocol } = require('../openclaw/protocol');
const { serveContinuity } = require('../openclaw/conversation-continuity');

class Response extends PassThrough {
  constructor() { super(); this.statusCode = 200; this.headers = {}; this.text = ''; this.on('data', part => { this.text += part; }); }
  status(code) { this.statusCode = code; return this; }
  set(key, value) { if (typeof key === 'object') Object.assign(this.headers, key); else this.headers[key] = value; return this; }
  type(value) { this.headers['Content-Type'] = value; return this; }
  json(value) { this.jsonBody = value; this.end(JSON.stringify(value)); return this; }
}
function request(body = {}, headers = {}) {
  return Object.assign(new EventEmitter(), { body: { model: 'agentx-primary', messages: [{ role: 'user', content: 'bonjour' }], ...body },
    headers: { 'x-agentx-busy-reply': 'conversation', 'x-agentx-continuity': 'conversation', ...headers },
    get(name) { return this.headers[name.toLowerCase()] || ''; } });
}
const primary = () => ({ model: 'main', hostUrl: 'http://127.0.0.1:11434', contextSize: 32768, pinAligned: true });
function services(conversation) {
  return { inference: { conversation, execute: async () => { throw new Error('Strict path unexpected'); } },
    routing: { getEffectiveSnapshot: async () => ({ tasks: { daily_operator: primary() } }) } };
}
function protocol(runtimeServices) {
  const handlers = new Map();
  registerOpenClawProtocol({ runtimeServices, logger: {}, express: { Router: () => ({
    get: (path, fn) => handlers.set(path, fn), post: (path, fn) => handlers.set(path, fn), all() {}
  }) } });
  return path => handlers.get(path);
}

test('only an explicitly opted-in conversation invokes the shared continuity capability', async () => {
  let calls = 0;
  const runtimeServices = services(async () => { calls++; return null; });
  for (const [req, mode] of [[request({}, { 'x-agentx-continuity': '' }), 'chat'],
    [request({}, { 'x-agentx-busy-reply': '' }), 'chat'], [request(), 'embed'],
    [request({ model: 'agentx-pipeline' }), 'chat'], [request({}, { 'x-agentx-benchmark-claims': '[]' }), 'chat']]) {
    assert.equal(await serveContinuity(req, new Response(), { mode, runtimeServices }), false);
  }
  assert.equal(calls, 0);
  assert.equal(await serveContinuity(request(), new Response(), { mode: 'chat', runtimeServices }), false);
  assert.equal(calls, 1);
});

test('the real protocol delegates original text and server-selected target without client context overrides', async () => {
  let seen;
  const runtimeServices = services(async (input, options) => {
    seen = { input, options };
    return { ok: true, status: 200, body: { model: 'small', message: { content: 'Mode limité' }, done: true },
      metadata: { model: 'small', conversationContinuity: { state: 'backup', reason: 'benchmark_claim', limited: true } } };
  });
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request({ options: { num_ctx: 999999, temperature: 0.2 } }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['X-AgentX-Conversation-State'], 'backup');
  assert.equal(res.headers['X-AgentX-Degraded'], 'true');
  assert.deepEqual(seen.input.options, { temperature: 0.2 });
  assert.equal(seen.options.consumerContract, 'openclaw-runtime-v1');
  assert.deepEqual(seen.input.messages, [{ role: 'user', content: 'bonjour' }]);
});

test('a local backup sees the current request and supplied dialogue without gaining owner memory or tools', async () => {
  const { createConversationContinuity } = require('../../../src/services/routing/conversationContinuity');
  const backup = { model: 'synthetic-relay', contextSize: 4096 };
  const attempts = [];
  const runtimeServices = services(createConversationContinuity({
    readPolicy: () => JSON.stringify({ hosts: ['backup'] }),
    readSnapshot: async () => ({ tasks: { daily_operator: primary() }, hosts: { backup: 'http://127.0.0.2:11434' } }),
    readWork: async () => null, log: {},
    deps: { hostPreferenceService: { getByHost: async () => ({ pinnedModels: [backup] }) },
      modelsMatch: (left, right) => left === right, assertHostAvailableForConsumer: async () => {},
      fetch: async () => ({ ok: true, json: async () => ({ models: [{ name: backup.model, context_length: backup.contextSize }] }) }) },
    execute: async input => {
      attempts.push(input);
      if (input.model === primary().model) throw Object.assign(Error('refused'), { code: 'BENCHMARK_CLAIM_ACTIVE' });
      return { ok: true, status: 200, body: { message: { role: 'assistant', content: 'Synthetic model output' }, done: true },
        metadata: { model: input.model } };
    }
  }));
  const submit = async messages => {
    const res = new Response();
    await protocol(runtimeServices)('/api/chat')(request({ messages, tools: [{ type: 'function', function: { name: 'owner_read' } }] }), res);
    assert.equal(res.headers['X-AgentX-Conversation-State'], 'backup');
    assert.match(res.jsonBody.message.content, /^Message automatique d’AgentX .*\n\nSynthetic model output$/);
    const reduced = attempts.at(-1);
    assert.equal(reduced.tools, undefined);
    assert.doesNotMatch(JSON.stringify(reduced), /Synthetic private notes|private result|owner_read/);
    assert.match(reduced.messages[0].content, /format demandé/);
    assert.match(reduced.messages[0].content, /message actuel et du dialogue fourni/);
    assert.match(reduced.messages[0].content, /ni lire ni écrire en mémoire durable/);
    return reduced.messages.slice(1);
  };
  const first = { role: 'user', content: 'Retiens « les iris bleus » pour ce dialogue. Réponds avec cette expression uniquement.' };
  const next = { role: 'user', content: 'Quelle expression viens-je de donner ?' };
  assert.deepEqual(await submit([{ role: 'system', content: 'Synthetic private notes and tool instructions.' }, first]), [first]);
  const history = [first, { role: 'assistant', content: 'Lecture', tool_calls: [{ id: 'read' }] },
    { role: 'tool', content: 'private result' }, { role: 'assistant', content: 'Réponse récente.' }, next];
  assert.deepEqual(await submit(history), [first, history[3], next]);
  assert.deepEqual(await submit([next]), [next]); // no durable or implicit cross-request recall
  assert.equal(attempts.length, 6);
});

test('a model-free reply preserves the native stream shape with a terminal frame', async () => {
  const runtimeServices = services(async () => ({ ok: true, status: 200, body: { model: 'agentx-status',
    message: { role: 'assistant', content: 'Travail en cours, durée inconnue.' }, done: true },
    metadata: { model: 'agentx-status', conversationContinuity: { state: 'status_only', reason: 'none_active', limited: true } } }));
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request({ stream: true }), res);
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.text).done, true);
  assert.match(res.text, /durée inconnue/);
});

test('backup streaming preserves Core terminal settlement and states its limitations first', async () => {
  const stream = new PassThrough();
  let release;
  const completion = new Promise(resolve => { release = resolve; });
  const runtimeServices = services(async () => ({ ok: true, status: 200, stream, completion,
    conversationNotice: 'Mode de secours local', metadata: { model: 'small',
      conversationContinuity: { state: 'backup', reason: 'busy', limited: true } } }));
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request({ stream: true }), res);
  stream.write('{"message":{"content":"réponse"},"done":false}\n');
  stream.end('{"done":true}\n');
  await tick();
  assert.match(res.text, /Mode de secours local/);
  assert.doesNotMatch(res.text, /"done":true/);
  const ended = once(res, 'end');
  release({ completed: true });
  await ended;
  assert.match(res.text, /"done":true/);
});

test('native streaming requires a settlement receipt and a terminal frame', async () => {
  for (const completion of [undefined, Promise.resolve({})]) {
    const stream = new PassThrough();
    const runtimeServices = services(async () => ({ ok: true, status: 200, stream, completion,
      metadata: { model: 'main', conversationContinuity: { state: 'primary' } } }));
    const res = new Response();
    const ended = once(res, 'end');
    await protocol(runtimeServices)('/api/chat')(request({ stream: true }), res);
    stream.end();
    await ended;
    assert.equal(res.statusCode, 409);
    assert.equal(JSON.parse(res.text).executionState, 'unknown');
  }
});

test('a backup notice cannot commit HTTP 200 when the provider fails before a complete frame', async () => {
  const stream = new PassThrough();
  let reject;
  const completion = new Promise((_resolve, fail) => { reject = fail; });
  let calls = 0;
  const runtimeServices = services(async () => {
    calls++;
    return { ok: true, status: 200, stream, completion, conversationNotice: 'Mode de secours local',
      metadata: { model: 'small', conversationContinuity: { state: 'backup', reason: 'busy', limited: true } } };
  });
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request({ stream: true }), res);
  const ended = once(res, 'end');
  stream.write('{"message":');
  stream.destroy(new Error('provider interrupted'));
  reject(new Error('unverified'));
  await ended;
  assert.equal(calls, 1);
  assert.equal(res.statusCode, 409);
  assert.equal(res.headers['Content-Type'], 'application/json');
  assert.equal(JSON.parse(res.text).executionState, 'unknown');
  assert.doesNotMatch(res.text, /Mode de secours local|provider interrupted/);
});

test('plain providers keep the existing principal refusal instead of opting automations into a successful status reply', async () => {
  let calls = 0;
  const runtimeServices = services(async () => { calls++; });
  runtimeServices.routing.getEffectiveSnapshot = async () => ({ tasks: {}, principalTopology: { model: null,
    topology: { reason: 'none_active' } } });
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request({}, { 'x-agentx-busy-reply': '', 'x-agentx-continuity': '' }), res);
  assert.equal(res.statusCode, 409);
  assert.equal(res.jsonBody.code, 'PRINCIPAL_MODEL_UNAVAILABLE');
  assert.equal(calls, 0);
});

test('an uncertain call gets a native 409 with no successful model-free answer or replay', async () => {
  let calls = 0;
  const runtimeServices = services(async () => { calls++; throw Object.assign(new Error('unknown'), { code: 'INFERENCE_TIMEOUT', statusCode: 504 }); });
  const res = new Response();
  await protocol(runtimeServices)('/api/chat')(request(), res);
  assert.equal(calls, 1);
  assert.equal(res.statusCode, 409);
  assert.equal(res.jsonBody.executionState, 'unknown');
  assert.equal(res.jsonBody.code, 'INFERENCE_TIMEOUT');
});

test('the existing server no-thinking policy survives the opt-in transport', async () => {
  let seen;
  const runtimeServices = services(async input => { seen = input; return { ok: true, status: 200, body: { done: true } }; });
  await serveContinuity(request({ think: true }), new Response(), { mode: 'chat', runtimeServices,
    noThinkModels: new Set(['agentx-primary']) });
  assert.equal(seen.think, false);
  await serveContinuity(request({ think: false }, { 'x-agentx-think': 'on' }), new Response(), { mode: 'chat', runtimeServices,
    noThinkModels: new Set(['agentx-primary']) });
  assert.equal(seen.think, true);
});

test('a protected memory turn or tool result cannot silently invoke a legacy conversation fallback', async () => {
  const runtimeServices = services(async () => assert.fail('restricted turn must not use a conversational backup'));
  let calls = 0;
  runtimeServices.inference.execute = async () => {
    calls++;
    throw Object.assign(new Error('primary busy'), { statusCode: 409, code: 'RUNTIME_INFERENCE_ADMISSION_DENIED' });
  };
  for (const messages of [[{ role: 'user', content: 'initial' }, { role: 'tool', content: 'action receipt' }],
    [{ role: 'system', content: '[agentx:owner-memory-current-turn/v1]\nProtected' }, { role: 'user', content: 'current' }]]) {
    const res = new Response();
    await protocol(runtimeServices)('/api/chat')(request({ messages }), res);
    assert.equal(res.statusCode, 409);
    assert.equal(res.headers['X-AgentX-Conversation-State'], undefined);
  }
  assert.equal(calls, 2);
});
