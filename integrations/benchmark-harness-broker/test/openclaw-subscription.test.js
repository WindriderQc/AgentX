'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { select } = require('../executors/openclaw-subscription-runtime');
const { execute, runSingle, singlePrompt } = require('../executors/openclaw-subscription');
const { fingerprint } = require('../contract');

const provider = 'openai', api = 'openai-chatgpt-responses', baseUrl = 'https://example.invalid/codex';
const model = { provider, api, id: 'test-model', baseUrl, contextWindow: 8192, maxTokens: 1024,
  name: 'Test', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
const profile = { model, fingerprint: fingerprint(model), ref: provider + '/' + model.id, runtimeVersion: 'test' };
const prompt = 'test';
const body = { store: false, stream: true, model: model.id, reasoning: { effort: 'low' },
  input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }] };
const result = { provider, model: model.id, stopReason: 'stop', content: [{ type: 'text', text: 'answer' }],
  usage: { input: 10, output: 5, cacheRead: 2, cacheWrite: 0, totalTokens: 17 } };
const request = {
  target: { adapter: { name: 'openclaw-subscription', version: '1.0.0' }, api: { name: 'openclaw-model-sdk' },
    harness: { version: 'test' }, billing: 'included', tier: 'free_cloud', pricing: { kind: 'free' }, capabilities: { judge: false },
    profile: { id: 'test', version: '1' }, provider, model: model.id, mode: 'isolated_model', available: true,
    contextWindow: model.contextWindow, catalogFingerprint: profile.fingerprint, fingerprint: fingerprint('target') },
  envelope: { task: { id: 'test' }, prompt: { reference: 'benchmark.candidate.prompt', fingerprint: fingerprint(prompt) },
    tools: { allowed: [] }, budgets: { maxDurationMs: 3000, maxCostNanodollars: 0, maxTurns: 1, maxToolCalls: 0, maxTokens: 8256 } },
  parameters: { thinking: true, maxTokens: 64, timeoutMs: 3000, responseFormat: 'text' }, input: { prompt }
};

function runtime({ message = result, repeat = false, change = false } = {}) {
  return async () => ({ profile, model, async *stream(ctx, opts) {
    const observed = opts.onPayload(body);
    const call = () => fetch(baseUrl + '/responses', { method: 'POST', body: JSON.stringify(change ? { ...observed, n: 2 } : observed) });
    await call();
    if (repeat) await call();
    yield { type: 'done', message };
  } });
}
const fake = async () => new Response('');
test('subscription requires fresh exact account discovery and no alternate provider', () => {
  const source = { outcomes: [{ provider, status: 'ready' }], providers: { [provider]: { api, baseUrl, auth: 'oauth', models: [model] } } };
  assert.equal(select(source, provider, model.id).id, model.id);
  assert.throws(() => select(source, provider, 'other'), /UNAVAILABLE/);
  for (const change of [{ api: 'openai-responses' }, { auth: 'api-key' }, { models: [model, model] }]) {
    assert.throws(() => select({ ...source, providers: { [provider]: { ...source.providers[provider], ...change } } }, provider, model.id));
  }
  source.outcomes[0].status = 'unavailable';
  assert.throws(() => select(source, provider, model.id), /DISCOVERY/);
});

test('only one clean question goes out, with usage, low effort and native limit attested', async () => {
  const before = global.fetch;
  const res = await execute(request, profile, runtime(), async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.deepEqual(JSON.parse(init.body), { ...body, instructions: '' });
    return fake();
  });
  assert.equal(global.fetch, before);
  assert.equal(res.usage.inputTokens, 12);
  assert.equal(res.usage.outputTokens, 5);
  assert.equal(res.execution.reasoningEffort, 'low');
  assert.equal(res.execution.providerMaxOutputTokens, model.maxTokens);
  assert.equal(res.execution.outputLimitMode, 'verified-usage');
  assert.equal(res.output, 'answer');
  assert.equal(res.fallbackUsed, false);
});

test('drift, extra context, paid requests, judge use and unverified controls fail closed', async () => {
  for (const change of [{ tools: [] }, { store: true }, { previous_response_id: 'old' }, { input: [...body.input, ...body.input] },
    { model: 'other' }, { reasoning: { effort: 'high' } }]) assert.throws(() => singlePrompt({ ...body, ...change }, model, prompt));
  for (const [field, value] of [['target.billing', 'paid'], ['target.model', 'other'], ['parameters.temperature', 0],
    ['parameters.seed', 3], ['parameters.thinking', false], ['parameters.topP', 0.8], ['envelope.tools.allowed', ['call']],
    ['envelope.budgets.maxTurns', 2], ['envelope.prompt.reference', 'benchmark.judge.prompt']]) {
    const r = structuredClone(request), keys = field.split('.'), final = keys.pop();
    keys.reduce((o, k) => o[k], r)[final] = value;
    await assert.rejects(execute(r, profile, async () => assert.fail('must reject before auth')), /OPENCLAW_SUBSCRIPTION/);
  }
  await assert.rejects(execute(request, profile, async () => ({ profile: { ...profile, ref: 'changed' } })), /ACCOUNT_DRIFT/);
});

test('no retry, no body drift, no acceptance on missing or excessive usage or unexpected output', async () => {
  let calls = 0;
  const send = () => { calls++; return fake(); };
  await assert.rejects(execute(request, profile, runtime({ repeat: true }), send), /CALL_UNEXPECTED/);
  await assert.rejects(execute(request, profile, runtime({ change: true }), send), /PAYLOAD_DRIFT/);
  assert.equal(calls, 1);
  for (const patch of [{ usage: {} }, { stopReason: 'length' }, { model: 'other' }, { content: [{ type: 'toolCall' }] },
    { usage: { ...result.usage, output: 65, totalTokens: 77 } }, { content: [] }]) {
    await assert.rejects(execute(request, profile, runtime({ message: { ...result, ...patch } }), fake), /OPENCLAW_SUBSCRIPTION/);
  }
});

// Optional qualification uses the exact selected SDK. No profile, socket or provider credentials.
const root = process.env.AGENTX_TEST_OPENCLAW_ROOT;
if (root) test('installed native subscription transport is single-attempt, sees the exact payload and parses usage', async () => {
  const { stream } = await import(join(root, 'dist/plugin-sdk/llm.js'));
  const account = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic' } })).toString('base64url');
  const native = { model, stream: (context, opts) => stream(model, context, { ...opts, apiKey: 'x.' + account + '.y' }) };
  const events = [
    { type: 'response.created', response: { id: 'synthetic', status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'item', role: 'assistant', content: [] } },
    { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'answer' },
    { type: 'response.output_item.done', output_index: 0, item: { type: 'message', id: 'item', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'answer' }] } },
    { type: 'response.completed', response: { id: 'synthetic', status: 'completed', model: model.id, usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } }
  ];
  const sse = events.map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
  const ok = await runSingle(native, prompt, 10000, async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }));
  assert.equal(ok.result.usage.output, 2);
  assert.equal(ok.result.content[0].text, 'answer');
  for (const status of [429, 503]) {
    let calls = 0;
    await assert.rejects(runSingle(native, prompt, 8000, async () => { calls++; return new Response('{}', { status }); }));
    assert.equal(calls, 1);
  }
});
