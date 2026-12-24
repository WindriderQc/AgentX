'use strict';

const { EventEmitter } = require('events');
const { PassThrough } = require('stream');
const { executeRoutedInference } = require('../../src/extensions/trustedRuntimeServices');
const { registerOpenClawProtocol } = require('../../integrations/runtime-bridges/openclaw/protocol');
const { handleChat, listModels } = require('../../integrations/runtime-bridges/llm-gateway/chat');
const { buildRuntimeConfigExport } = require('../../integrations/runtime-bridges/runtime-config');

const HOST = 'http://lane.test:11437';
const CLIENT = { consumerContract: 'test-gateway-v1', callerDetail: 'test-gateway', label: 'Test' };

function snapshot(role = 'conversation') {
  const principal = {
    taskType: 'daily_operator', model: 'lane-pin', hostKey: 'lane-a', hostUrl: HOST,
    contextSize: 1200, pinAligned: true,
    hostPreference: { loadedModels: ['lane-pin'], pinnedModels: [{ model: 'lane-pin', contextSize: 1200 }] },
    topology: { role, group: 'test', mode: role === 'pooled' ? 'pooled' : 'lanes', laneContext: 1200 }
  };
  return { generatedAt: '2030-01-01T00:00:00Z', principalTopology: principal,
    tasks: { daily_operator: role === 'pooled' ? { model: null } : principal } };
}

function dependencies(estimatedTokens = 1000) {
  return {
    beginInferenceAdmission: jest.fn(async ({ signal }) => ({ signal, markDispatched() {}, assertActive() {},
      complete: async () => ({ released: true }), abandon: async () => ({ released: true }) })),
    getAdvisoryModelForTask: jest.fn(), getTargetForModel: jest.fn(() => HOST), resolveHostKey: () => 'lane-a',
    validateHostUrl: host => ({ valid: true, host }), assertHostAvailableForConsumer: jest.fn(),
    hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: 'lane-pin', contextSize: 1200, keepAlive: -1 }] }) },
    modelsMatch: (a, b) => a === b,
    resolveInferenceContract: jest.fn(async () => ({ version: 1,
      contextBudget: { windowTokens: 1200, input: { estimatedTokens }, output: { reservedTokens: 200 } } })),
    applyContractOutputLimit: jest.fn(), observePromptPrefix: () => null,
    hostGate: { acquire: async () => () => {}, acquireExclusive: async () => () => {} },
    recordInference: jest.fn(async () => null),
    fetch: jest.fn(async () => ({ ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({
      model: 'lane-pin', message: { role: 'assistant', content: 'ok' }, response: 'ok', done: true
    }) }))
  };
}

function response() {
  const res = new PassThrough();
  Object.assign(res, { statusCode: 200, headers: {}, status(code) { this.statusCode = code; return this; },
    set(key, value) { if (typeof key === 'object') Object.assign(this.headers, key); else this.headers[key] = value; return this; },
    json(body) { this.jsonBody = body; this.end(JSON.stringify(body)); return this; } });
  res.resume();
  return res;
}

function bridge(current, deps, wait) {
  const calls = [];
  const services = {
    routing: { getEffectiveSnapshot: async () => current, hasFallbackLadder: () => true,
      planFallback: jest.fn(async () => { throw new Error('Role aliases must not plan a fallback'); }) },
    inference: { execute: (request, options) => {
      calls.push({ request, options });
      return executeRoutedInference(deps, request, wait ? { ...options, retry: { ...options.retry, wait } } : options);
    } }
  };
  const routes = new Map();
  registerOpenClawProtocol({ runtimeServices: services, logger: {}, express: { Router: () => ({
    get: (path, fn) => routes.set(path, fn), post: (path, fn) => routes.set(path, fn), all() {}
  }) } });
  return {
    services, calls,
    async run(transport, body = {}, headers = {}) {
      const req = Object.assign(new EventEmitter(), { headers, get: name => headers[name.toLowerCase()] || '',
        body: { model: 'agentx-primary', messages: [{ role: 'user', content: 'hello' }], prompt: 'hello', ...body } });
      const res = response();
      if (transport === 'OpenAI') await handleChat(req, res, { runtimeServices: services, logger: {}, client: CLIENT, body: req.body });
      else await routes.get(transport === 'OpenClaw generate' ? '/api/generate' : '/api/chat')(req, res);
      return res;
    },
    async discover(path) {
      const res = response();
      await routes.get(path)({}, res);
      return res.jsonBody.models;
    }
  };
}

test('only an opted-in principal automation waits, without any fallback or synthetic reply', async () => {
  const deps = dependencies();
  deps.assertHostAvailableForConsumer.mockRejectedValue(Object.assign(new Error('manual hold'), {
    code: 'BENCHMARK_CLAIM_ACTIVE', claimSource: 'manual', statusCode: 503
  }));
  const wait = jest.fn();
  const b = bridge(snapshot(), deps, wait);
  const optIn = { 'x-agentx-workload-yield': 'wait' };
  const response = await b.run('OpenClaw generate', {}, optIn);
  expect(b.calls[0].options.retry).toMatchObject({ waitForWorkload: true, interactiveWaitMs: 45000,
    workloadWaitUntil: expect.any(Number) });
  expect(response.statusCode).toBe(409);
  expect(response.jsonBody.code).toBe('BENCHMARK_CLAIM_ACTIVE');
  for (const extra of [{ 'x-agentx-report': 'bound' }, { 'x-agentx-pipeline': 'bound' },
    { 'x-agentx-benchmark-cell': 'bound' }, { 'x-agentx-workload-yield': 'other' }]) {
    await b.run('OpenClaw chat', {}, { ...optIn, ...extra });
    expect(b.calls.at(-1).options.retry).toBeUndefined();
  }
  await b.run('OpenClaw chat', { model: 'lane-pin' }, optIn);
  expect(b.calls.at(-1).request.model).toBe('lane-pin');
  expect(b.calls.at(-1).options.retry).toBeUndefined();
  expect(wait).not.toHaveBeenCalled();
  expect(deps.fetch).not.toHaveBeenCalled();
  expect(b.services.routing.planFallback).not.toHaveBeenCalled();
});

describe('scheduled OpenClaw role transitions', () => {
  const headers = { 'x-agentx-workload-yield': 'wait' };
  const unavailable = (reason, extra = {}) => ({ ...snapshot(), principalTopology: {
    model: null, topology: { role: 'conversation', group: 'test', reason, ...extra }
  } });
  const start = 2_000_000;
  let poll;
  beforeEach(() => {
    jest.useFakeTimers({ now: start, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask',
      'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    poll = jest.spyOn(require('node:timers/promises'), 'setTimeout').mockImplementation(async delay => {
      jest.setSystemTime(Date.now() + delay);
    });
  });
  afterEach(() => { jest.restoreAllMocks(); jest.useRealTimers(); });

  test.each(['none_active', 'transitional', 'topology_switch_in_progress'])('%s refreshes the principal and dispatches once', async reason => {
    const { createRoutingSnapshotCache } = require('../../src/services/routing/routingSnapshotCache');
    const build = jest.fn().mockResolvedValueOnce(unavailable(reason)).mockResolvedValueOnce(snapshot());
    const cache = createRoutingSnapshotCache({ build, ttlMs: () => 90_000, staleMs: () => 300_000 });
    const deps = dependencies();
    const b = bridge(null, deps);
    b.services.routing.getEffectiveSnapshot = cache.get;
    const res = await b.run('OpenClaw chat', { messages: [{ role: 'tool', content: 'Synthetic continuation' }] }, headers);
    expect(res.statusCode).toBe(200);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledTimes(2);
    expect(build).toHaveBeenLastCalledWith(expect.objectContaining({ principalOnly: true, includeCatalog: false }));
    expect(b.calls).toHaveLength(1);
    expect(b.calls[0].options.retry.workloadWaitUntil).toBe(start + 45_000);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test('role recovery after 40 s leaves only 5 s for a claim, then returns a real 409', async () => {
    const deps = dependencies();
    const priority = require('../../src/services/interactivePriorityService');
    jest.spyOn(priority, 'requestYield').mockResolvedValue({ requested: true });
    deps.assertHostAvailableForConsumer.mockRejectedValue(Object.assign(new Error('reserved'), {
      code: 'BENCHMARK_CLAIM_ACTIVE', claimSource: 'benchmark', statusCode: 503
    }));
    const wait = jest.fn(async delay => jest.setSystemTime(Date.now() + delay));
    const b = bridge(null, deps, wait);
    b.services.routing.getEffectiveSnapshot = async () => Date.now() - start < 40_000 ? unavailable('none_active') : snapshot();
    const res = await b.run('OpenClaw chat', {}, headers);
    expect(res.statusCode).toBe(409);
    expect(res.jsonBody.code).toBe('BENCHMARK_CLAIM_ACTIVE');
    expect(poll).toHaveBeenCalledTimes(8);
    expect(wait).toHaveBeenCalledTimes(2);
    expect(Date.now() - start).toBe(44_000);
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('a role still unavailable at the end keeps its refusal and dispatches nothing', async () => {
    const b = bridge(unavailable('none_active'), dependencies());
    const res = await b.run('OpenClaw generate', {}, headers);
    expect(res.statusCode).toBe(409);
    expect(res.jsonBody).toMatchObject({ code: 'PRINCIPAL_MODEL_UNAVAILABLE', data: { reason: 'none_active' } });
    expect(poll).toHaveBeenCalledTimes(8);
    expect(b.calls).toHaveLength(0);
  });

  test.each(['conflict', 'topology_invalid', 'unknown_group', 'endpoint_has_no_pin', 'role_not_in_active_mode',
    'none_active'])('no waiting on a known configuration error (%s)', async reason => {
    const b = bridge(unavailable(reason, reason === 'none_active' ? { configuredModeAvailable: false } : {}), dependencies());
    const res = await b.run('OpenClaw chat', {}, headers);
    expect(res.statusCode).toBe(409);
    expect(poll).not.toHaveBeenCalled();
    expect(b.calls).toHaveLength(0);
  });

  test('a role refusal after inference starts cannot reopen the resolution loop', async () => {
    const b = bridge(snapshot(), dependencies());
    const execute = jest.spyOn(b.services.inference, 'execute').mockRejectedValue(Object.assign(new Error('changed'), {
      code: 'PRINCIPAL_MODEL_UNAVAILABLE', reason: 'none_active', statusCode: 409
    }));
    const res = await b.run('OpenClaw chat', {}, headers);
    expect(res.statusCode).toBe(409);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(poll).not.toHaveBeenCalled();
  });

  test('a late snapshot cannot dispatch after the shared deadline', async () => {
    const b = bridge(null, dependencies());
    b.services.routing.getEffectiveSnapshot = async () => {
      jest.setSystemTime(start + 45_001);
      return snapshot();
    };
    const res = await b.run('OpenClaw chat', {}, headers);
    expect(res.statusCode).toBe(409);
    expect(res.jsonBody.code).toBe('PRINCIPAL_MODEL_UNAVAILABLE');
    expect(b.calls).toHaveLength(0);
  });

  test('a disconnect during a transition stops resolution before any further snapshot', async () => {
    const { servicePrincipal } = require('../../src/services/routing/servicePrincipal');
    const controller = new AbortController();
    const read = jest.fn().mockResolvedValue(unavailable('none_active'));
    await expect(servicePrincipal(read, { signal: controller.signal,
      wait: async () => controller.abort(new Error('disconnected')) })).rejects.toThrow('disconnected');
    expect(read).toHaveBeenCalledTimes(1);
  });
});

test('scheduled OpenClaw requests wait for a separate judge host and its owner resumes with the same admission', async () => {
  const coordination = require('../../src/services/runtimeCoordinationService');
  const Runtime = require('../../models/RuntimeCoordination');
  const priority = require('../../src/services/interactivePriorityService');
  const prefs = require('../../src/services/hostPreferenceService');
  const headers = { 'x-agentx-workload-yield': 'wait' };
  const principal = 'benchmark-service';
  const batchId = 'synthetic-cpu-batch';
  await Runtime.deleteMany({});
  await Runtime.create({ _id: 'runtime', workloads: [], inferences: [] });
  const admission = await coordination.acquireWorkload({ principal, requestId: batchId, workloadId: batchId,
    kind: 'benchmark', hosts: ['http://generator.test:11434', HOST], ttl: 120_000 });
  expect(admission.acquired).toBe(true);
  const proof = { principal, admissionId: admission.admissionId, generation: admission.generation };
  const claim = { batchId, source: 'benchmark', admissionId: proof.admissionId, admissionGeneration: proof.generation,
    admissionPrincipal: principal, claimGeneration: 'fixture-claim' };
  const pref = jest.spyOn(prefs, 'getByHost').mockResolvedValue({ benchmarkClaim: claim });
  const deps = dependencies();
  deps.beginInferenceAdmission = jest.fn(require('../../src/services/inferenceAdmissionService').beginInferenceAdmission);
  deps.assertHostAvailableForConsumer = jest.fn(require('../../src/services/benchmarkClaimGuard').assertHostAvailableForConsumer);
  const wait = jest.fn(async () => {
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(await priority.yieldPoint({ ...proof, inFlight: 1 })).toMatchObject({ yield: true, yielded: false });
    expect(await priority.yieldPoint({ ...proof, inFlight: 0 })).toMatchObject({ yield: true, yielded: true });
  });
  const b = bridge(snapshot(), deps, wait);
  try {
    const start = Date.now();
    jest.useFakeTimers({ now: start, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask',
      'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    const plain = await b.run('OpenClaw chat');
    expect(plain.statusCode).toBe(409);
    expect(plain.jsonBody.code).toBe('BENCHMARK_CLAIM_ACTIVE');
    expect(wait).not.toHaveBeenCalled();
    const first = await b.run('OpenClaw chat', {}, headers);
    expect(first.statusCode).toBe(200);
    expect(first.jsonBody.message.content).toBe('ok');
    expect(wait).toHaveBeenCalledTimes(1);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(priority.householdTurnActive()).toBe(false);
    jest.setSystemTime(start + 15_000);
    expect(await priority.yieldPoint(proof)).toMatchObject({ yield: true, yielded: true });
    const followUp = await b.run('OpenClaw chat', { messages: [{ role: 'tool', content: 'Synthetic result' }] }, headers);
    expect(followUp.statusCode).toBe(200);
    expect(wait).toHaveBeenCalledTimes(1);
    expect(deps.beginInferenceAdmission).toHaveBeenCalledTimes(2);
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    expect(b.services.routing.planFallback).not.toHaveBeenCalled();
    jest.setSystemTime(start + 25_000);
    expect(await priority.yieldPoint(proof)).toMatchObject({ yield: true, yielded: true });
    jest.setSystemTime(start + 36_000);
    expect(await priority.yieldPoint(proof)).toMatchObject({ yield: false, yielded: false });
    expect(await priority.claimYielded(claim)).toBe(false);
    const resumed = await coordination.acquireInference({ principal, host: HOST, model: 'judge', requestId: 'next-judge',
      workloadAdmissionId: proof.admissionId, workloadGeneration: proof.generation });
    expect(resumed.acquired).toBe(true);
  } finally {
    jest.useRealTimers();
    pref.mockRestore();
    await Runtime.deleteMany({});
  }
});

describe.each(['OpenAI', 'OpenClaw chat', 'OpenClaw generate'])('%s principal alias', transport => {
  it('dispatches an exact fit on the resolved host and records its role', async () => {
    const deps = dependencies();
    const current = snapshot();
    const b = bridge(current, deps);
    const res = await b.run(transport, {}, { 'x-agentx-busy-reply': 'conversation' });
    expect(res.statusCode).toBe(200);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.fetch.mock.calls[0][0]).toMatch(new RegExp(`^${HOST}/api/`));
    expect(deps.beginInferenceAdmission).toHaveBeenCalledTimes(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ routingTrace: expect.objectContaining({
      selected: { routingSource: 'topology_role' }, topology: current.principalTopology.topology
    }) }));
    expect(b.services.routing.planFallback).not.toHaveBeenCalled();
  });

  it.each([false, true])('refuses one token over before admission, including stream=%s', async stream => {
    const deps = dependencies(1001);
    const b = bridge(snapshot(), deps);
    const res = await b.run(transport, { stream }, { 'x-agentx-busy-reply': 'conversation' });
    expect(res.statusCode).toBe(413);
    const error = transport === 'OpenAI' ? res.jsonBody.error : res.jsonBody;
    expect(error).toMatchObject({ code: 'LANE_CONTEXT_EXCEEDED', data: {
      estimatedInputTokens: 1001, outputBudget: 200, laneContext: 1200, role: 'conversation', suggestion: 'queue_for_pooled'
    } });
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.beginInferenceAdmission).not.toHaveBeenCalled();
    expect(b.services.routing.planFallback).not.toHaveBeenCalled();
  });

  it('uses the pooled endpoint when conversation has no endpoint and suggests reducing pooled overflow', async () => {
    const deps = dependencies();
    const b = bridge(snapshot('pooled'), deps);
    expect((await b.run(transport)).statusCode).toBe(200);
    expect(b.calls[0].request.model).toBe('lane-pin');
    expect(b.calls[0].options.hostUrl).toBe(HOST);
    deps.resolveInferenceContract.mockResolvedValueOnce({ contextBudget: { input: { estimatedTokens: 1001 }, output: { reservedTokens: 200 } } });
    const res = await b.run(transport);
    expect(res.statusCode).toBe(413);
    const error = transport === 'OpenAI' ? res.jsonBody.error : res.jsonBody;
    expect(error.data).toMatchObject({ role: 'pooled', suggestion: 'reduce_input' });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['transitional', 'none_active', 'conflict'])('preserves the unresolved reason %s', async reason => {
    const deps = dependencies();
    const current = snapshot();
    current.principalTopology = { model: null, topology: { role: 'conversation', reason } };
    const b = bridge(current, deps);
    const res = await b.run(transport);
    expect(res.statusCode).toBe(409);
    expect(transport === 'OpenAI' ? res.jsonBody.error : res.jsonBody).toMatchObject({
      code: 'PRINCIPAL_MODEL_UNAVAILABLE', data: { reason }
    });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  it('keeps explicit model calls and host-routed aliases outside the role budget policy', async () => {
    const deps = dependencies(1001);
    const b = bridge(snapshot(), deps);
    expect((await b.run(transport, { model: 'lane-pin', topology: { role: 'conversation', laneContext: 1 } })).statusCode).toBe(200);
    expect(b.calls[0].options).not.toHaveProperty('topology');
    const current = snapshot();
    delete current.principalTopology;
    delete current.tasks.daily_operator.topology;
    const hostBridge = bridge(current, deps);
    expect((await hostBridge.run(transport)).statusCode).toBe(200);
    expect(hostBridge.calls[0].options).not.toHaveProperty('topology');
  });
});

it('keeps the pooled principal in both discovery protocols, resident models and runtime exports', async () => {
  const b = bridge(snapshot('pooled'), dependencies());
  const tags = await b.discover('/api/tags');
  expect(tags.map(row => row.name)).toEqual(['lane-pin', 'agentx-primary']);
  expect((await b.discover('/api/ps')).map(row => row.model)).toEqual(['lane-pin']);
  const res = response();
  await listModels(res, { runtimeServices: b.services, client: CLIENT, logger: {} });
  expect(res.jsonBody.data.map(row => row.id)).toEqual(expect.arrayContaining(['lane-pin', 'agentx-primary']));
  const exported = await buildRuntimeConfigExport(b.services, { coreBaseUrl: 'http://core.test:3180' });
  expect(exported.lanes.daily).toMatchObject({ model: 'lane-pin', hostUrl: HOST, contextSize: 1200 });
  expect(exported.openclaw.provider.models[0]).toMatchObject({ id: 'agentx-primary', contextWindow: 1200 });
});

it('settles a coding call refused by the lane budget as not dispatched', async () => {
  const coding = require('../../src/services/pipelineCodingInferenceService');
  const finish = jest.fn(async () => null);
  const prepare = jest.spyOn(coding, 'prepare').mockResolvedValueOnce({ options: {}, finish });
  try {
    const deps = dependencies(1001);
    const res = await bridge(snapshot(), deps).run('OpenAI');
    expect(res.statusCode).toBe(413);
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledWith('refused');
  } finally {
    prepare.mockRestore();
  }
});
