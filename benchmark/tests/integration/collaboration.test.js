'use strict';

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const express = require('express');
const request = require('supertest');
const mongoOptions = require('../../../shared/testing/mongoOptions');
const { runCampaign } = require('../../src/services/collaboration/campaign');
const { candidateKey, resolveStandaloneCampaignInferenceContracts } = require('../../src/services/benchmark/inferenceContractSnapshot');
const Run = require('../../models/CollaborationRun');
const app = express().use('/api/benchmark', require('../../routes/benchmark'));
const base = '/api/benchmark/collaboration';
const input = {
  core: 'http://core.test', host: 'http://host.test', model: 'fixture', requestId: 'trial-0001',
  suite: 'math', tasks: ['remainder-of-a-large-power'], tokens: 256
};
jest.setTimeout(30000);
let mongo;
beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri(), mongoOptions);
});
beforeEach(async () => Run.deleteMany({}));
afterAll(async () => {
  await mongoose.disconnect();
  await mongo?.stop();
});

function setup() {
  const events = [];
  const workload = {
    signal: new AbortController().signal, assertActive: jest.fn(),
    complete: jest.fn(async () => { events.push('complete'); return { released: true, proof: 'private' }; }),
    retainForRecovery: jest.fn(async () => events.push('retain'))
  };
  const admission = {
    configuredCoreOrigin: () => input.core,
    beginManagedWorkload: jest.fn(async () => { events.push('admit'); return workload; }),
    claimHostForBenchmark: jest.fn(async () => ({ claimed: true, claimGeneration: 'owned' })),
    startHeartbeat: () => ({ ready: Promise.resolve(), assertActive: jest.fn(), stop: jest.fn() }),
    heartbeatBenchmarkClaim: jest.fn(async (_, batchId) => ({ heartbeat: true, batchId, claimGeneration: 'owned' })),
    releaseBenchmarkClaim: jest.fn(async () => { events.push('restore'); return { released: true, proof: 'private' }; })
  };
  const resolve = jest.fn(async ({ executionConfig }) => ({
    rankable: true, requestFingerprint: 'request',
    candidates: [{
      key: candidateKey(input.host, input.model), artifactDigest: 'digest', contractFingerprint: 'frozen',
      contract: { artifact: { runtimeFingerprint: 'runtime' } },
      execution: { num_predict: executionConfig.response_max_tokens, num_ctx: 8192, sampling: executionConfig },
      mode: { name: 'final_only', rankable: true, think: false, sendThink: true }
    }]
  }));
  const generate = jest.fn(async () => {
    events.push('infer');
    return { model: input.model, done: true, message: { content: '1982', thinking: 'never-persist' },
      eval_count: 4, prompt_eval_count: 45 };
  });
  const checkDigest = jest.fn();
  return { admission, workload, generate, checkDigest, events, resolve };
}

test('read-only planning validates options and lists no invented measurements', async () => {
  const result = await request(app).get(base + '/plan?suite=repo&tasks=sum-sign&seats=3&tokens=512').expect(200);
  expect(result.headers['cache-control']).toBe('no-store');
  expect(result.body.data).toMatchObject({ calls: 16, armBudget: 3584, maxGeneratedTokens: 11072,
    protocol: 'agentx.collaboration/v5', editFormat: 'line-replacements/v1', draftFormat: 'check-then-replace/v1',
    publicFallback: 'first-public-passing-revision',
    fallback: 'first-applicable-revision' });
  expect(JSON.stringify(result.body)).not.toMatch(/solutionDiff|hiddenTest|unified diff/);
  for (const q of ['seats=1', 'tokens=-1', 'tasks=bad', 'host=example', 'tasks=a&tasks=b']) {
    await request(app).get(base + '/plan?' + q).expect(400);
  }
  await request(app).post(base).send(input).expect(404);
  expect((await request(app).get(base)).body.data).toEqual([]);
  expect(await Run.countDocuments()).toBe(0);
});

test('a completed comparison requires all frozen phase caps on one artifact and both native release receipts', async () => {
  const deps = setup();
  const result = await runCampaign(input, deps);
  expect(result).toMatchObject({ status: 'completed', report: { kind: 'measured', strategies: {
    solo: { passed: 1, outputTokens: 4 }, council: { passed: 1, outputTokens: 20 }
  } } });
  expect(deps.events).toEqual(['admit', ...Array(12).fill('infer'), 'restore', 'complete']);
  expect(deps.checkDigest).toHaveBeenCalledTimes(12);
  expect(deps.generate.mock.calls[0][0]).toBe('collaboration-trial-0001');
  expect(deps.generate.mock.calls[0][1]).toMatchObject({ model: 'fixture', think: false, stream: false,
    options: { num_predict: 1280, num_ctx: 8192, seed: 101 } });
  expect(deps.generate.mock.calls[6][1]).toMatchObject({ options: { num_predict: 448, num_ctx: 8192, seed: 103 } });
  expect(deps.generate.mock.calls[6][1].messages.map(m => m.role)).toEqual(['system', 'user', 'assistant', 'user']);
  const doc = await Run.findById(input.requestId).select('+rows +release +pendingCall').lean();
  expect(doc.rows).toHaveLength(4);
  expect(doc.callsStarted).toBe(12);
  expect(doc.report.execution).toMatchObject({ calls: 12, reusedDrafts: 4, outputTokens: 48 });
  expect(doc.report.bySeed).toEqual([{ seed: 101, repeat: 1, passed: { solo: 1, independent: 1, council: 1, board: 1 } }]);
  expect(doc.pendingCall).toBeUndefined();
  expect(doc.release).toEqual({ claim: { released: true, proof: 'private' }, workload: { released: true, proof: 'private' } });
  expect(JSON.stringify(doc)).not.toMatch(/never-persist|What is the remainder/);
  const list = (await request(app).get(base).expect(200)).body.data;
  expect(list).toHaveLength(1);
  expect(list[0]).not.toHaveProperty('report');
  const report = (await request(app).get(base + '/' + input.requestId).expect(200)).body.data;
  expect(report.report.comparisons).toHaveLength(6);
  expect(report.contract).toMatchObject({ digest: 'digest', context: 8192 });
  expect(JSON.stringify(report)).not.toMatch(/host.test|private|pendingCall|promptHash/);
  expect(await runCampaign(input, deps)).toMatchObject({ status: 'completed', replayed: true });
  await expect(runCampaign({ ...input, seed: 404 }, deps)).rejects.toThrow(/different plan/);
  expect(deps.admission.beginManagedWorkload).toHaveBeenCalledTimes(1);
  expect(deps.generate).toHaveBeenCalledTimes(12);
});

test('competing starts claim and generate at most once', async () => {
  const deps = setup();
  const states = await Promise.allSettled([runCampaign(input, deps), runCampaign(input, deps)]);
  expect(states.every(r => r.status === 'fulfilled')).toBe(true);
  expect(states.some(r => r.value?.status === 'completed')).toBe(true);
  expect(states.filter(r => r.value?.replayed === true)).toHaveLength(1);
  expect(deps.admission.beginManagedWorkload).toHaveBeenCalledTimes(1);
  expect(deps.generate).toHaveBeenCalledTimes(12);
});

test.each(['runtime', 'digest', 'cap', 'context'])('rejects a mismatched %s before inference', async drift => {
  const deps = setup();
  const resolve = deps.resolve.getMockImplementation();
  deps.resolve.mockImplementation(async request => {
    const campaign = await resolve(request);
    if (request.executionConfig.response_max_tokens === input.tokens) return campaign;
    const candidate = campaign.candidates[0];
    if (drift === 'digest') candidate.artifactDigest = 'different';
    if (drift === 'runtime') candidate.contract.artifact.runtimeFingerprint = 'changed';
    if (drift === 'cap') candidate.execution.num_predict--;
    if (drift === 'context') candidate.execution.num_ctx++;
    return campaign;
  });
  await expect(runCampaign(input, deps)).rejects.toThrow(/Different|exact/);
  expect(deps.events).toEqual(['admit', 'restore', 'complete']);
  expect(await Run.findById(input.requestId).select('+release').lean()).toMatchObject({
    status: 'failed', release: { claim: { released: true }, workload: { released: true } }
  });
});

test.each(['reply', 'host', 'workload'])('uncertain %s stops the matrix without relaunch or publication', async lost => {
  const deps = setup();
  if (lost === 'reply') deps.generate.mockResolvedValueOnce({ done: false, model: input.model });
  if (lost === 'host') deps.admission.releaseBenchmarkClaim.mockRejectedValueOnce(new Error('lost release'));
  if (lost === 'workload') deps.workload.complete.mockResolvedValueOnce({ released: false });
  await expect(runCampaign(input, deps)).rejects.toMatchObject({ retainAdmission: true });
  expect(deps.workload.retainForRecovery).toHaveBeenCalledTimes(1);
  expect(deps.admission.releaseBenchmarkClaim).toHaveBeenCalledTimes(lost === 'reply' ? 0 : 1);
  expect(await runCampaign(input, deps)).toMatchObject({ status: 'reconcile', replayed: true });
  const response = await request(app).get(base + '/' + input.requestId).expect(200);
  expect(response.body.data).not.toHaveProperty('report');
  expect(deps.generate).toHaveBeenCalledTimes(lost === 'reply' ? 1 : 12);
  if (lost === 'workload') {
    const record = await Run.findById(input.requestId).select('+release').lean();
    expect(record.release).toEqual({ claim: { released: true, proof: 'private' } });
  }
  if (lost === 'reply') {
    const record = await Run.findById(input.requestId).select('+pendingCall').lean();
    expect(record.pendingCall).toMatchObject({ phase: 'solo', seed: 101 });
  }
});

test('an interrupted arm retains earlier receipts and its uncertain call without raw response text', async () => {
  const deps = setup();
  const generate = deps.generate.getMockImplementation();
  deps.generate.mockResolvedValueOnce(await generate()).mockResolvedValueOnce(await generate())
    .mockRejectedValueOnce(new Error('lost during second draft'));
  await expect(runCampaign(input, deps)).rejects.toMatchObject({ retainAdmission: true });
  const run = await Run.findById(input.requestId).select('+pendingCall +pendingArm +rows').lean();
  expect(run).toMatchObject({
    status: 'reconcile', callsStarted: 3,
    pendingCall: { strategy: 'independent', phase: 'draft', seat: 2, seed: 102 },
    pendingArm: [{ phase: 'draft', seat: 1, seed: 101, tokensOut: 4 }]
  });
  expect(run.rows).toHaveLength(1);
  expect(run).not.toHaveProperty('report');
  expect(JSON.stringify(run)).not.toContain('never-persist');
  expect(deps.generate).toHaveBeenCalledTimes(3);
  expect(deps.admission.releaseBenchmarkClaim).not.toHaveBeenCalled();
});

test('a context that did not leave the planned budget cannot publish a measurement', async () => {
  const deps = setup();
  deps.generate.mockResolvedValueOnce({ model: input.model, done: true, message: { content: '1982' },
    eval_count: 4, prompt_eval_count: 8191 });
  await expect(runCampaign(input, deps)).rejects.toThrow(/full planned output budget/);
  const run = await Run.findById(input.requestId).lean();
  expect(run.status).toBe('failed');
  expect(run).not.toHaveProperty('report');
  expect(deps.workload.complete).toHaveBeenCalledTimes(1);
  expect(deps.generate).toHaveBeenCalledTimes(1);
});

test('the native standalone resolver accepts each cap and the real draft protocol on one qualified artifact', async () => {
  const deps = setup();
  const fetchImpl = jest.fn(async (url, options) => {
    expect(url).toBe(input.core + '/api/inference/contract/resolve');
    const request = JSON.parse(options.body);
    expect(request).toMatchObject({ model: input.model, host: input.host });
    const cap = request.options.num_predict;
    return { ok: true, json: async () => ({
      version: 'agentx.inference-contract.v1',
      artifact: { model: input.model, host: input.host, digest: 'test-digest',
        runtimeFingerprint: 'test-runtime', registryQualified: true, identityQualified: true },
      qualification: { qualified: true, exactArtifact: true },
      contextBudget: { windowTokens: 8192, validatedWindowTokens: 8192,
        source: 'model_context_profile', output: { reservedTokens: cap } },
      snapshot: { fingerprint: (cap === 256 ? 'a' : 'b').repeat(64) }
    }) };
  });
  deps.resolve = request => resolveStandaloneCampaignInferenceContracts(request, { fetchImpl, coreUrl: input.core });
  const result = await runCampaign(input, deps);
  expect(result.status).toBe('completed');
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  const record = await Run.findById(input.requestId).lean();
  expect(record.contract.limits.map(entry => entry.cap)).toEqual([64, 448, 256, 1280]);
  expect(record.contract.limits[0].requestFingerprint).not.toEqual(record.contract.limits[1].requestFingerprint);
  expect(record.contract).toMatchObject({ digest: 'test-digest', runtime: 'test-runtime', context: 8192 });
  expect(deps.generate.mock.calls[1][1]).toMatchObject({
    think: false, options: { seed: 101, top_p: 0.95, temperature: 0.2, repeat_penalty: 1.1, top_k: 40 }
  });
});

test('retrying the same v1 request reads the original result without admitting a new campaign', async () => {
  const deps = setup();
  const { fingerprint } = require('../../../shared/workerContract');
  const { plan } = require('../../src/services/collaboration/plan').prepareEvaluation(input);
  for (const field of ['seeds', 'caps', 'patchValidation', 'sharedDrafts', 'fingerprint']) delete plan[field];
  plan.protocol = 'agentx.collaboration/v1';
  plan.calls = 16;
  plan.maxGeneratedTokens = plan.armBudget * 4;
  plan.fingerprint = fingerprint(plan);
  const { requestId, model, host, core } = input;
  const requestFingerprint = fingerprint({ plan, model, host, core });
  await Run.create({ _id: requestId, model, host, plan, requestFingerprint, status: 'completed',
    report: { kind: 'measured', planFingerprint: plan.fingerprint } });
  const existing = await runCampaign(input, deps);
  expect(existing).toMatchObject({ replayed: true, protocol: plan.protocol, report: { planFingerprint: plan.fingerprint } });
  await expect(runCampaign({ ...input, seed: 507 }, deps)).rejects.toThrow(/different plan/);
  await expect(runCampaign({ ...input, host: 'http://another.test' }, deps)).rejects.toThrow(/different plan/);
  expect(deps.events).toEqual([]);
  expect(deps.generate).not.toHaveBeenCalled();
});

test.each(['agentx.collaboration/v1', 'agentx.collaboration/v2', 'agentx.collaboration/v3', 'agentx.collaboration/v4'])(
  'a %s repair request still replays its original diff protocol and rejects changed inputs', async protocol => {
    const deps = setup();
    const { fingerprint } = require('../../../shared/workerContract');
    const trial = { ...input, suite: 'repo', tasks: ['sum-sign'] };
    const { plan, tasks } = require('../../src/services/collaboration/plan').prepareEvaluation(trial);
    const { requestId, model, host, core } = trial;
    if (!protocol.endsWith('/v4')) {
      const previous = protocol.endsWith('/v3') ? tasks[0].v3Fingerprint : tasks[0].legacyFingerprint;
      expect(previous).toMatch(/^[a-f0-9]{64}$/);
      expect(plan.tasks[0].fingerprint).not.toEqual(previous);
      plan.tasks[0].fingerprint = previous;
      delete plan.draftFormat;
    }
    plan.protocol = protocol;
    delete plan.fingerprint;
    delete plan.publicFallback;
    if (!protocol.endsWith('/v3') && !protocol.endsWith('/v4')) {
      delete plan.fallback;
      delete plan.editFormat;
    }
    if (protocol.endsWith('/v1')) {
      for (const key of ['seeds', 'caps', 'patchValidation', 'sharedDrafts']) delete plan[key];
      plan.calls = 16;
      plan.maxGeneratedTokens = plan.armBudget * 4;
    }
    plan.fingerprint = fingerprint(plan);
    await Run.create({ _id: requestId, model, host, plan, status: 'completed',
      requestFingerprint: fingerprint({ plan, model, host, core }),
      report: { kind: 'measured', planFingerprint: plan.fingerprint } });
    expect(await runCampaign(trial, deps)).toMatchObject({
      replayed: true, protocol, report: { planFingerprint: plan.fingerprint }
    });
    for (const change of [{ seed: 102 }, { tasks: ['max-pick'] }, { model: 'other' }]) {
      await expect(runCampaign({ ...trial, ...change }, deps)).rejects.toThrow(/different plan/);
    }
    expect(deps.events).toEqual([]);
    expect(deps.generate).not.toHaveBeenCalled();
  });
