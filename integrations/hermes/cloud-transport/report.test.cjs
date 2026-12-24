'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdtemp, rm, readdir, readFile, writeFile, chmod } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { hermesRoutes } = require('./routes.cjs');
const { reportServer } = require('./report.cjs');
const core = require('../../../core/src/services/pipelineHermesEscalation');

const first = 'openai/fixture-one', second = 'openai/fixture-two';
const approved = { enabled: true, models: [first] };
const admitted = { escalation: { cloud_allowed: true, gate_basis: 'cloud_spend', recommendation: 'allow' } };
const pin = id => ({ model: id, agentId: 'cloudx', provider: 'openai', contextWindow: 8192,
  billing: 'included', api: 'openai-chatgpt-responses' });

function completion(model) {
  const response = { id: 'resp_complete', model, status: 'completed', usage: {
    input_tokens: 8, output_tokens: 4, total_tokens: 12, input_tokens_details: { cached_tokens: 2 }
  }, output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'fixture' }] }] };
  const events = [{ type: 'response.created', response: { id: response.id } }, { type: 'response.completed', response }];
  return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'ax-'));
  const socket = join(home, 'relay.sock'), claims = socket + '.claims', pinFile = join(home, 'pair');
  const previous = process.env.AGENTX_REPORT_CLOUDX_SOCKET;
  process.env.AGENTX_REPORT_CLOUDX_SOCKET = socket;
  const owner = { agentId: 'cloudx', runtimeVersion: 'synthetic', accountSha256: 'a'.repeat(64),
    core: 'http://localhost', models: ['fixture-one', 'fixture-two'].map(id => ({id, maxTokens: 100, contextWindow: 8192})) };
  const pair = { ...pin('fixture-two'), primary: pin('fixture-one') };
  await writeFile(pinFile, JSON.stringify(pair), {mode: 0o600});
  const state = { owner, calls: [], logged: [], gates: [], reply: () => completion('fixture-one') };
  const routes = hermesRoutes({ configPath: join(home, 'descriptor'), subscriptionFile: pinFile, report: true }, {
    describe: async () => owner, headers: async () => { state.calls.push('oauth'); return { authorization: 'fixture' }; }
  });
  const server = reportServer({ claims, routes, send: async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    if (url instanceof URL) {
      state.calls.push('gate');
      return Response.json(state.gates.shift() ?? admitted);
    }
    state.calls.push('post');
    const payload = JSON.parse(opts.body);
    assert.equal(payload.store, false);
    assert.equal(payload.tools, undefined);
    assert.equal(payload.input[0].content[0].text, 'synthetic report');
    return state.reply();
  } });
  t.after(async () => {
    if (previous === undefined) delete process.env.AGENTX_REPORT_CLOUDX_SOCKET;
    else process.env.AGENTX_REPORT_CLOUDX_SOCKET = previous;
    await new Promise(resolve => server.close(resolve));
    await rm(home, {recursive: true, force: true});
  });
  server.listen(socket);
  await once(server, 'listening');
  await chmod(socket, 0o600);
  const policy = await core.bindPolicy(approved);
  assert.equal(policy.enabled, true);
  assert.deepEqual(state.calls, []);
  const identity = { requestId: randomUUID(), callId: randomUUID(), prepareId: randomUUID() };
  const run = (overrides = {}) => core.run({ identity, fingerprint: policy.fingerprint,
    model: first, messages: [{role:'system',content:'bounded'}, {role:'user',content:'synthetic report'}],
    maxTokens: 8, ...overrides }, { recordUsage: async usage => {
      state.logged.push(usage);
      return { receiptId: 'b'.repeat(64), costSource: 'subscription' };
    } });
  return { state, run, claims, identity };
}

test('private Unix socket binds the CloudX subscription and verifies usage before a single answer', async t => {
  const { state, run, claims, identity } = await fixture(t);
  const result = await run();
  assert.deepEqual(state.calls, ['gate', 'oauth', 'gate', 'post']);
  assert.equal(result.body.message.content, 'fixture');
  assert.equal(result.metadata.receipt.cost.nanodollars, 0);
  assert.equal(state.logged[0].cachedInputTokens, 2);
  assert.equal(state.logged[0].billing, 'subscription');
  const entries = await readdir(claims);
  assert.equal(entries.length, 1);
  assert.match(await readFile(join(claims, entries[0]), 'utf8'), /^[a-f0-9]{64}$/);
  await assert.rejects(run({ model: second, identity: {callId: identity.callId.toUpperCase(), requestId: randomUUID(), prepareId: randomUUID()} }), {executionState: 'unknown'});
  assert.equal(state.calls.filter(x => x === 'post').length, 1);
});

test('unknown and over-limit completions never authorize another provider POST', async t => {
  const { state, run } = await fixture(t);
  await assert.rejects(run({maxTokens: 2}), {executionState: 'completed', code: 'CLOUDX_OUTPUT_UNUSABLE'});
  assert.equal(state.logged.length, 1);
  state.reply = () => completion('wrong-model');
  const identity = { requestId: randomUUID(), callId: randomUUID(), prepareId: randomUUID() };
  await assert.rejects(run({identity}), {executionState: 'unknown'});
  await assert.rejects(run({identity}), {executionState: 'unknown'});
  assert.equal(state.logged.length, 1);
  assert.equal(state.calls.filter(x => x === 'post').length, 2);
});

test('missing authority, account drift, unsupported tools and budget refusal fail closed', async t => {
  const { state, run } = await fixture(t);
  const policy = await core.bindPolicy({enabled:true, models:['openai/other']});
  assert.equal(policy.enabled, false);
  assert.equal(policy.availability, 'no-approved-model');
  await assert.rejects(run({messages:[{role:'tool', content:'expected refusal'}]}), {executionState: 'not-dispatched'});
  assert.equal(state.calls.length, 0);
  state.gates.push({}, admitted, {});
  await assert.rejects(run(), {code:'CLOUDX_BUDGET_DENIED', executionState:'not-dispatched'});
  await assert.rejects(run(), {code:'CLOUDX_BUDGET_DENIED', executionState:'not-dispatched'});
  assert.deepEqual(state.calls, ['gate', 'gate', 'oauth', 'gate']);
  state.owner.accountSha256 = 'c'.repeat(64);
  await assert.rejects(run(), {code:'CLOUDX_REPORT_POLICY_MISMATCH', executionState:'not-dispatched'});
  assert.ok(!state.calls.includes('post'));
  state.owner.agentId = 'other';
  assert.equal((await core.bindPolicy(approved)).availability, 'unavailable');
});
