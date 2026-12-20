'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, mkdir, rm, writeFile, readFile, stat } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { normalizeWorkerEnvelope } = require('../../../shared/workerContract');
const { normalizeHarnessExecutionResponse, normalizeBenchmarkTarget } = require('../../../shared/benchmarkTargetContract');
const { createBroker, loadCatalog, verifyEnvelope } = require('../broker');
const { normalizeTarget, fingerprint } = require('../contract');
const { execute, projectProfile, targetId } = require('../executors/hermes-subscription');
const { materialize, validateSubscription, restore } = require('../materialize-hermes-subscription');
const { materialize: refresh } = require('../materialize-openclaw-model-catalog');
const { sha256 } = require('../subscriptionFiles');
const client = require('../../hermes/subscription/client.cjs');

const model = { id: 'fixture', name: 'Synthetic', contextWindow: 8192, maxTokens: 1024 };
const ref = 'openai/' + model.id;
const descriptor = { agentId: 'test', core: 'http://127.0.0.1:9999', accountSha256: sha256('account'),
  runtimeVersion: 'a'.repeat(40), models: [model] };
const settings = { ref, configPath: path.resolve('fixture.json'), agentId: descriptor.agentId };
const profile = projectProfile(settings, descriptor);
const auth = { authorization: 'Bearer synthetic', 'chatgpt-account-id': 'account' };
const credentials = { describe: async () => descriptor, headers: async () => auth, allowed: client.allowed };
const gate = cloud_allowed => Response.json({ escalation: { gate_basis: 'cloud_spend', cloud_allowed, recommendation: 'allow' } });
const message = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'réponse' }] };
const usage = { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 2 } };
const completed = { status: 'completed', model: model.id, output: [message], usage };
const terminal = response => ({ type: 'response.completed', response });
const stream = (...events) => new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''),
  { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });

function request(target) {
  const batchId = randomUUID(), prompt = 'synthetic prompt';
  const parameters = { thinking: true, maxTokens: 64, timeoutMs: 10000, responseFormat: 'text', temperature: null, seed: null, topP: null };
  const invocation = fingerprint({ schema: 'agentx.benchmark-harness-invocation/v1', parameters });
  const envelope = normalizeWorkerEnvelope({
    schema: 'agentx.worker-envelope/v1', schemaVersion: 1, executionProfile: 'portable',
    task: { id: 'benchmark-' + fingerprint(batchId).slice(0, 24), correlationId: batchId },
    workspace: { id: 'ephemeral-' + batchId, kind: 'ephemeral' },
    dataClassification: 'internal', work: { reference: 'benchmark.candidate.cell' },
    selection: { harness: { id: 'hermes', version: descriptor.runtimeVersion },
      model: { provider: 'openai', id: model.id, version: 'unknown', constraints: ['isolated-model', 'no-fallback', 'inference-contract:' + invocation] } },
    prompt: { reference: 'benchmark.candidate.prompt', fingerprint: fingerprint(prompt) },
    tools: { allowed: [] },
    budgets: { maxDurationMs: 10000, maxCostNanodollars: 0, maxTurns: 1, maxToolCalls: 0, maxTokens: model.contextWindow + 64 },
    policies: { filesystem: { mode: 'none', workspaceOnly: true, allowedOperations: [] },
      network: { mode: 'allowlist', allowedDestinations: ['openai'] },
      output: { mode: 'result_only', maxBytes: 2_000_000, publicProjection: 'allowlist_only' } },
    resultContract: { format: 'text', requiredEvidence: [] }
  });
  verifyEnvelope(envelope, target, 'candidate', { prompt });
  return { schema: 'agentx.harness-execution/v1', schemaVersion: 1, requestId: envelope.task.id,
    batchId, batchFingerprint: fingerprint({ batchId, target: target.fingerprint, envelope: envelope.fingerprint }),
    role: 'candidate', target, envelope, input: { prompt }, parameters };
}

const target = normalizeTarget({
  id: targetId(ref), adapter: { name: 'hermes-subscription', version: '1.0.0' },
  api: { name: 'hermes-codex-responses', version: descriptor.runtimeVersion },
  harness: { name: 'hermes', version: descriptor.runtimeVersion }, billing: 'included', tier: 'free_cloud',
  pricing: { kind: 'free', source: 'subscription' }, capabilities: { candidate: true, judge: false },
  profile: { id: 'test', version: '1', fingerprint: fingerprint(profile) }, provider: 'openai', model: model.id,
  mode: 'isolated_model', available: true, contextWindow: model.contextWindow, catalogFingerprint: profile.fingerprint
});

test('Hermes checks Core around credential resolution, sends only one prompt, and counts cached input once', async () => {
  const order = [];
  const req = request(target);
  const result = await execute(req, profile, { ...credentials, headers: async (file, expected) => {
    assert.equal(file, settings.configPath);
    assert.deepEqual(expected, descriptor);
    order.push('refresh');
    return { ...auth, extra: 'not-forwarded' };
  } }, async (url, init) => {
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    if (url instanceof URL) {
      assert.equal(url.href, descriptor.core + '/api/budget/escalation-recommendation');
      assert.equal(init.headers, undefined);
      order.push('gate');
      return gate(true);
    }
    order.push('post');
    assert.equal(url, 'https://chatgpt.com/backend-api/codex/responses');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers.authorization, auth.authorization);
    assert.equal(init.headers.extra, undefined);
    assert.deepEqual(JSON.parse(init.body), { model: model.id, instructions: '', store: false, stream: true, reasoning: { effort: 'low' },
      input: [{ role: 'user', content: [{ type: 'input_text', text: req.input.prompt }] }] });
    return stream({ type: 'response.output_item.done', output_index: 0, item: message }, terminal({ ...completed, output: [] }));
  });
  assert.deepEqual(order, ['gate', 'refresh', 'gate', 'post']);
  assert.equal(result.execution.source, 'hermes');
  assert.equal(result.usage.inputTokens, 10);
  assert.equal(result.usage.cacheReadTokens, 2);
  assert.equal(result.usage.outputTokens, 4);
  assert.equal(result.output, 'réponse');
  assert.equal(JSON.stringify(result).includes(auth.authorization), false);
});

test('Hermes refuses budget and identity drift, including a denial while refreshing', async () => {
  for (const gates of [[false], [true, false]]) {
    let resolved = false;
    const expectedRefresh = gates[0];
    await assert.rejects(execute(request(target), profile, { ...credentials,
      headers: async () => { resolved = true; return auth; } }, async url => {
      assert.ok(url instanceof URL);
      return gate(gates.shift());
    }), /BUDGET_DENIED/);
    assert.equal(resolved, expectedRefresh);
    assert.deepEqual(gates, []);
  }
  await assert.rejects(execute(request(target), profile, { ...credentials,
    describe: async () => ({ ...descriptor, accountSha256: sha256('other') }) }, assert.fail), /ACCOUNT_DRIFT/);
  await assert.rejects(execute(request(target), profile, { ...credentials,
    headers: async () => ({ ...auth, 'chatgpt-account-id': 'other' }) }, async () => gate(true)), /ACCOUNT_DRIFT/);
  for (const [key, value] of [['target.billing', 'paid'], ['target.capabilities.judge', true], ['target.api.name', 'openclaw-model-sdk'],
    ['parameters.thinking', false], ['parameters.temperature', 0], ['parameters.maxTokens', 32], ['input.prompt', 'tampered'],
    ['envelope.budgets.maxCostNanodollars', 1], ['envelope.tools.allowed', ['shell']], ['envelope.budgets.maxTurns', 2],
    ['envelope.prompt.reference', 'benchmark.judge.prompt']]) {
    const req = request(structuredClone(target)), parts = key.split('.'), last = parts.pop();
    parts.reduce((obj, k) => obj[k], req)[last] = value;
    await assert.rejects(execute(req, profile, { describe: assert.fail }, assert.fail), /HERMES_SUBSCRIPTION/);
  }
});

test('generic HTTP metadata requires explicit SSE events for the same response', async () => {
  const start = { type: 'response.created', response: { id: 'one' } };
  const end = terminal({ ...completed, id: 'one' });
  const frame = event => 'event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n';
  const call = body => execute(request(target), profile, credentials,
    async url => url instanceof URL ? gate(true) : new Response(body));
  assert.equal((await call(frame(start) + frame(end))).output, 'réponse');
  for (const body of [frame(end), frame(start) + frame(terminal({ ...completed, id: 'two' })),
    frame(start) + frame(start) + frame(end), frame(start) + frame(end).replace('event: response.completed', 'event: wrong'),
    'data: ' + JSON.stringify(end) + '\n\n', '<html>error</html>\n\n' + frame(start) + frame(end)]) {
    await assert.rejects(call(body), /HERMES_SUBSCRIPTION/);
  }
});

test('the native stream must prove one final answer, model, and bounded usage without retries', async () => {
  for (const reply of [
    new Response('', { status: 429 }), new Response('', { status: 503 }), stream(),
    stream(terminal(completed), terminal(completed)), stream({ type: 'response.failed' }, terminal(completed)),
    stream({ type: 'response.output_item.added', item: { type: 'function_call' } }, terminal(completed)),
    ...[{ status: 'incomplete' }, { model: 'other' }, { output: [] }, { output: [{ type: 'tool_call' }] },
      { usage: null }, { usage: { ...usage, total_tokens: 11 } }, { usage: { ...usage, output_tokens: 65, total_tokens: 75 } }]
      .map(change => stream(terminal({ ...completed, ...change })))
  ]) {
    let calls = 0;
    await assert.rejects(execute(request(target), profile, credentials, async url => {
      if (url instanceof URL) return gate(true);
      calls++;
      return reply;
    }), /HERMES_SUBSCRIPTION/);
    assert.equal(calls, 1);
  }
});

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-subscription-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'settings.json'), catalogPath = path.join(root, 'targets.json');
  const { agentId, core, accountSha256, runtimeVersion: revision, models } = descriptor;
  for (const file of ['venv/bin/python', 'workspace/hermes_cli/auth_codex.py', 'workspace/hermes_cli/auth.py', 'revision']) {
    const dest = path.join(root, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, file === 'revision' ? revision : 'synthetic fixture', { mode: 0o700 });
  }
  await writeFile(configPath, JSON.stringify({ schema: 'agentx.hermes-subscription/v1', agentId, core, accountSha256,
    runtimeRoot: root, home: root, revision, models }), { mode: 0o600 });
  const gateway = { runtimeVersion: 'fixture', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString(),
    models: [{ model: 'example/free', name: 'Example', contextWindow: 5120, maxTokens: 1024,
      fingerprint: 'a'.repeat(64), origin: 'cloud', billing: { kind: 'free', source: 'fixture' },
      isolation: { singleCallQualified: true, providerRouting: true } }] };
  const catalog = async () => gateway;
  await refresh({ output: catalogPath, client: { catalog } });
  return { root, gateway, input: { configPath, catalogPath, agentId, ref },
    read: async () => JSON.parse(await readFile(catalogPath)),
    refresh: () => refresh({ output: catalogPath, existingCatalogPath: catalogPath, client: { catalog } }) };
}

test('publish and restore the exact selected subscription while preserving unrelated entries and clocks', async t => {
  const { input, read } = await fixture(t);
  const before = await read();
  const previous = structuredClone(before.targets[0]);
  previous.target = normalizeTarget({ ...previous.target, provider: 'openai', billing: 'included', model: model.id,
    id: 'openclaw-subscription-fixture', adapter: { name: 'openclaw-subscription', version: '1.0.0' } });
  before.targets.push(previous);
  const original = JSON.stringify(before);
  await writeFile(input.catalogPath, original);
  await assert.rejects(materialize(input), /COLLISION/);
  await assert.rejects(materialize({ ...input, replaceFingerprint: '0'.repeat(64) }), /MISMATCH/);
  const result = await materialize({ ...input, replaceFingerprint: previous.target.fingerprint });
  const after = await read(), entry = after.targets.at(-1);
  assert.equal(result.changed, true);
  assert.equal(result.targetId, targetId(ref));
  assert.notEqual(result.fingerprint, previous.target.fingerprint);
  assert.equal(normalizeBenchmarkTarget(entry.target).fingerprint, result.fingerprint);
  assert.deepEqual(after.catalog, before.catalog);
  assert.deepEqual(after.targets[0], before.targets[0]);
  assert.equal(after.targets.length, 2);
  assert.equal(entry.target.capabilities.judge, false);
  assert.equal(entry.target.billing, 'included');
  assert.deepEqual(entry.executor.envAllowlist, []);
  const pin = entry.executor.pins.profile[0];
  assert.equal((await stat(pin.path)).mode & 0o777, 0o600);
  assert.equal((await readFile(pin.path, 'utf8')).includes(descriptor.accountSha256), false);
  assert.ok(entry.executor.pins.runtime.every(p => !p.name.includes('openclaw') && !p.path.endsWith('auth.json')));
  await validateSubscription(entry);
  assert.equal((await materialize(input)).changed, false);
  await assert.rejects(restore(input.catalogPath, result.priorSha256, result.priorSha256), /CATALOG_CHANGED/);
  await restore(input.catalogPath, result.priorSha256, result.publishedSha256);
  assert.equal(await readFile(input.catalogPath, 'utf8'), original);
});

test('publication keeps a concurrent catalogue revision and refuses stale cloud observations', async t => {
  const { input, read } = await fixture(t);
  const raced = { ...await read(), revision: 2 };
  await assert.rejects(materialize(input, { describe: async file => {
    await writeFile(input.catalogPath, JSON.stringify(raced));
    return client.describe(file);
  } }), /CATALOG_CHANGED/);
  assert.deepEqual(await read(), raced);
  raced.catalog.expiresAt = new Date(0).toISOString();
  await writeFile(input.catalogPath, JSON.stringify(raced));
  await assert.rejects(materialize(input), { code: 'CATALOG_STALE' });
  assert.deepEqual(await read(), raced);
});

test('independent gateway refresh never substitutes a paid model, including after a Hermes pin changes', async t => {
  const { root, input, read, refresh, gateway } = await fixture(t);
  await materialize(input);
  const entry = (await read()).targets.at(-1);
  gateway.models.push({ ...gateway.models[0], model: ref, billing: { kind: 'paid' } });
  await refresh();
  assert.deepEqual((await read()).targets.at(-1), entry);
  await writeFile(path.join(root, 'workspace/hermes_cli/auth.py'), 'changed');
  await assert.rejects(loadCatalog(input.catalogPath), { code: 'PIN_DRIFT' });
  await assert.rejects(materialize(input), /PROFILE_DRIFT/);
  assert.ok((await refresh()).skipped.some(item => item.reason === 'subscription-profile-drift'));
  assert.deepEqual((await read()).reservedSubscriptionRefs, [ref]);
  await refresh();
  assert.deepEqual((await read()).targets.map(e => e.target.provider), ['example']);
});

// Substitute both OAuth and fetch in the ephemeral child, before loading the
// executor. No network, live runtime, or installed model is used by this test.
test('the broker accepts an isolated Hermes receipt with observed pins and zero marginal cost', async t => {
  const { input, read, root } = await fixture(t);
  await materialize(input);
  const mapped = await read(), entry = mapped.targets.at(-1);
  const preload = path.join(root, 'fixture.cjs');
  const source = [
    'const client = require(' + JSON.stringify(require.resolve('../../hermes/subscription/client.cjs')) + ');',
    'client.headers = async () => (' + JSON.stringify(auth) + ');',
    'global.fetch = async url => url instanceof URL ? Response.json({escalation:{gate_basis:"cloud_spend",cloud_allowed:true,recommendation:"allow"}})',
    '  : new Response(' + JSON.stringify('data: ' + JSON.stringify(terminal(completed)) + '\n\n') + ', {headers:{"content-type":"text/event-stream"}});'
  ].join('\n');
  await writeFile(preload, source);
  entry.executor.args.unshift('--require', preload);
  entry.executor.pins.runtime.push({ name: 'synthetic-transport', path: preload, sha256: sha256(source) });
  await writeFile(input.catalogPath, JSON.stringify(mapped));
  const broker = createBroker({ configPath: input.catalogPath, auditPath: path.join(root, 'audit'), ledgerPath: path.join(root, 'ledger') });
  const req = request(entry.target);
  const response = normalizeHarnessExecutionResponse(await broker.execute(req), req);
  assert.equal(response.receipt.execution.source, 'hermes');
  assert.equal(response.receipt.usage.costNanodollars, 0);
  assert.equal(response.receipt.usage.toolCalls, 0);
  assert.equal(response.receipt.usage.turns, 1);
  assert.equal(response.receipt.identity.harness.name, 'hermes');
  assert.equal(response.receipt.identity.environment.fingerprint, entry.target.profile.fingerprint);
  assert.equal(response.receipt.execution.targetFingerprint, entry.target.catalogFingerprint);
  assert.equal(response.output, 'réponse');
});
