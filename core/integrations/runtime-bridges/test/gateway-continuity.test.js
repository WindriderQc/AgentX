'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { Readable } = require('node:stream');
const test = require('node:test');
const express = require('express');
const { registerLlmGateway } = require('../llm-gateway/router');
const { parseGatewayClients } = require('../llm-gateway/clients');
const { createConversationContinuity } = require('../../../src/services/routing/conversationContinuity');

const token = 'local-test-token-interactive';
const headers = { 'x-agentx-continuity': 'conversation', 'x-agentx-busy-reply': 'conversation' };
const primary = 'http://127.0.0.1:11434', backup = 'http://127.0.0.2:11434';
const message = { role: 'user', content: 'Où est mon code ?' };
const chat = { model: 'agentx-primary', messages: [message] };

function answer(model, content) {
  return { ok: true, status: 200, metadata: { model, upstreamProtocol: 'ollama' },
    body: { model, message: { role: 'assistant', content }, done: true, eval_count: 3 } };
}

async function setup(t, { dedicated = false, policy = true, unavailable = false } = {}) {
  const calls = [];
  const pin = { taskType: 'daily_operator', model: 'local-main', pinAligned: !unavailable,
    hostUrl: primary, hostKey: 'principal', contextSize: 8192 };
  const snapshot = { hosts: { principal: primary, alternate: backup }, tasks: { daily_operator: pin } };
  const state = { busy: true, resident: true, calls, snapshots: 0 };
  const conversation = createConversationContinuity({
    readSnapshot: async () => assert.fail('must use the authorized snapshot'),
    readPolicy: () => policy ? '{"hosts":["alternate"]}' : '', readWork: async () => null,
    deps: {
      hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: 'local-spare', contextSize: 4096 }] }) },
      modelsMatch: (a, b) => a === b, assertHostAvailableForConsumer: async () => {},
      fetch: async url => {
        assert.equal(url, backup + '/api/ps');
        return { ok: true, json: async () => ({ models: state.resident ? [{ name: 'local-spare', context_length: 4096 }] : [] }) };
      }
    },
    execute: async (request, options) => {
      calls.push({ request, options });
      const target = request.model;
      if (state.failure) throw state.failure;
      if (target === 'local-main' && state.busy) throw Object.assign(new Error('before dispatch'), {
        code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure: { safeToRetry: true, cause: 'maintenance_active' }
      });
      const result = answer(target, 'Résultat 🙂');
      result.metadata.conversationContinuity = options.conversationContinuity;
      if (!request.stream) return result;
      const bytes = Buffer.from(JSON.stringify({ ...result.body, done: false }) + '\n'
        + JSON.stringify({ ...result.body, message: { role: 'assistant', content: '' } }) + '\n');
      const split = bytes.indexOf(Buffer.from('🙂')) + 1;
      return { ...result, body: undefined, stream: Readable.from([bytes.subarray(0, split), bytes.subarray(split)]),
        completion: Promise.resolve({}) };
    }
  });
  const app = express();
  const clients = parseGatewayClients(JSON.stringify({ anyclient: { token, admission: 'immediate',
    ...(dedicated && { continuity: 'conversation' }) } }));
  app.use(express.json(), registerLlmGateway({ express, clients, logger: {}, runtimeServices: {
    routing: { getEffectiveSnapshot: async () => { state.snapshots++; return snapshot; } },
    inference: { conversation: (...args) => state.override ? state.override(...args) : conversation(...args),
      execute: async (request, options) => { calls.push({ request, options, strict: true }); return answer(request.model, 'strict'); } }
  } }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  state.post = async (body = chat, extra = headers, path = 'chat/completions') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, ...extra },
      body: JSON.stringify(body), signal: AbortSignal.timeout(4000)
    });
    const text = await response.text();
    return { status: response.status, text, json: response.headers.get('content-type')?.includes('application/json') && JSON.parse(text),
      state: response.headers.get('x-agentx-conversation-state'), limited: response.headers.get('x-agentx-degraded'),
      fallback: response.headers.get('x-agentx-fallback-used') };
  };
  return state;
}

test('a local interactive client uses a resident backup and tries the principal again on the next turn', async t => {
  const w = await setup(t);
  const result = await w.post({ ...chat, messages: [{ role: 'system', content: 'private system material' }, message],
    tools: [{ type: 'function', function: { name: 'write_file' } }] });
  assert.equal(result.state, 'backup');
  assert.equal(result.limited, 'true');
  assert.equal(result.fallback, 'true');
  assert.equal(result.json.model, 'local-spare');
  assert.match(result.json.choices[0].message.content, /secours local.*\n\nRésultat 🙂/s);
  assert.deepEqual(w.calls.map(x => x.options.hostUrl), [primary, backup]);
  assert.ok(w.calls.every(x => x.options.consumerContract === 'anyclient-gateway-v1'));
  assert.equal(w.calls[0].request.callerDetail, 'llm-gateway/anyclient');
  assert.equal(w.calls[1].request.options.num_ctx, 4096);
  assert.equal(w.calls[1].request.tools, undefined);
  assert.doesNotMatch(JSON.stringify(w.calls[1].request.messages), /private system material|write_file/);
  w.busy = false;
  const next = await w.post();
  assert.equal(next.state, 'primary');
  assert.equal(next.fallback, 'false');
  assert.equal(w.calls.length, 3);
  assert.equal(w.snapshots, 2);
});

for (const endpoint of ['chat/completions', 'responses']) {
  test(endpoint + ' preserves notice, Unicode, terminal state and model-free status in SSE', async t => {
    const w = await setup(t, { dedicated: true });
    const body = { stream: true, ...(endpoint === 'responses' ? { model: chat.model, input: 'Une question' } : chat) };
    const answer = await w.post(body, {}, endpoint);
    assert.equal(answer.state, 'backup');
    assert.match(answer.text, /secours local/);
    assert.match(answer.text, /Résultat 🙂/);
    assert.ok(answer.text.indexOf('secours local') < answer.text.indexOf('Résultat'));
    const end = endpoint === 'responses' ? /event: response\.completed/g : /data: \[DONE\]/g;
    assert.equal(answer.text.match(end)?.length, 1);
    w.resident = false;
    const notice = await w.post(body, {}, endpoint);
    assert.equal(notice.state, 'status_only');
    assert.equal(notice.fallback, 'false');
    assert.match(notice.text, /agentx-status/);
    assert.equal(notice.text.match(end)?.length, 1);
    assert.equal(w.calls.length, 3);
  });
}

test('an unavailable principal can yield a limited response on the Responses API', async t => {
  const w = await setup(t, { unavailable: true });
  const result = await w.post({ model: chat.model, input: 'Bonjour' }, headers, 'responses');
  assert.equal(result.state, 'backup');
  assert.equal(result.json.model, 'local-spare');
  assert.deepEqual(w.calls.map(c => c.options.hostUrl), [backup]);
});

test('unspecified, structured, protected and tool-result requests stay strict', async t => {
  const w = await setup(t);
  for (const [body, flags] of [[chat, {}], [chat, { 'x-agentx-continuity': 'conversation' }],
    [chat, { ...headers, 'x-agentx-benchmark-claims': '[]' }],
    [{ ...chat, model: 'agentx-primary@local-main' }, headers], [{ ...chat, model: 'local-main' }, headers],
    [{ ...chat, tool_choice: 'required' }, headers], [{ ...chat, response_format: { type: 'json_object' } }, headers],
    [{ ...chat, messages: [message, { role: 'tool', content: 'action receipt', tool_call_id: 'c1' }] }, headers]]) {
    const result = await w.post(body, flags);
    assert.equal(result.state, null);
    assert.equal(result.json.choices[0].message.content, 'strict');
  }
  assert.equal(w.calls.length, 8);
  assert.ok(w.calls.every(call => call.strict));
  assert.throws(() => parseGatewayClients(JSON.stringify({ bad: { token, continuity: true } })), /continuity/);
});

test('only an explicit no-policy result permits the strict path. An uncertain call is never replayed', async t => {
  const w = await setup(t, { policy: false });
  assert.equal((await w.post()).json.choices[0].message.content, 'strict');
  w.override = () => undefined;
  const missing = await w.post();
  assert.equal(missing.status, 409);
  assert.equal(missing.json.error.executionState, 'unknown');
  w.override = () => { throw Object.assign(new Error('lost'), { code: 'INFERENCE_TIMEOUT' }); };
  assert.equal((await w.post()).status, 409);
  assert.equal(w.calls.length, 1);
});
