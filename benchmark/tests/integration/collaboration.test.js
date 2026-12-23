'use strict';

jest.mock('../../../shared/sandboxVerify', () => ({
  sandboxVerify: () => ({ pass: true, code: 'PASSED', output: '' })
}));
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
    protocol: 'agentx.collaboration/v6', editFormat: 'line-replacements/v1', draftFormat: 'check-then-replace/v1',
    revisionPriority: 'first-public-passing-revision',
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
    delete plan.revisionPriority;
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

const { requestStop, status } = require('../../src/services/collaboration/control');

function withReleases() {
  const deps = setup();
  deps.admission.releaseBenchmarkClaim.mockImplementation(async (hostUrl, batchId) => {
    deps.events.push('restore');
    return { released: true, releaseReceipt: { hostUrl, batchId,
      state: { claimCleared: true, finalizerCleared: true },
      verification: { verified: true, ready: true, degraded: false } } };
  });
  deps.workload.complete.mockImplementation(async () => {
    deps.events.push('complete');
    const [workloadId] = deps.admission.beginManagedWorkload.mock.calls.at(-1);
    return { released: true, workloadId, requestId: workloadId, recoveryState: 'RESTORED' };
  });
  return deps;
}

const resumed = { ...input, repeats: 2, requestId: 'trial-0002', resumeFrom: input.requestId };

async function stopDuringCall(number, onStop, job = { ...input, repeats: 2 }) {
  const deps = withReleases();
  const generate = deps.generate.getMockImplementation();
  deps.generate.mockImplementation(async () => {
    if (deps.generate.mock.calls.length !== number) return generate();
    const stop = await requestStop(job.requestId);
    expect(stop).toMatchObject({ status: 'stopping', released: false, callsStarted: number });
    expect((await requestStop(job.requestId)).stopRequestedAt).toEqual(stop.stopRequestedAt);
    expect(deps.admission.releaseBenchmarkClaim).not.toHaveBeenCalled();
    expect(deps.workload.signal.aborted).toBe(false);
    if (onStop) return onStop(deps);
    deps.events.push('terminal');
    // Terminal proof is sufficient. This answer would fail token validation
    // if it ever reached the grader.
    return { done: true, model: input.model, response: 'discard-me' };
  });
  const result = await runCampaign(job, deps);
  expect(deps.events.slice(-3)).toEqual(['terminal', 'restore', 'complete']);
  expect(deps.generate).toHaveBeenCalledTimes(number);
  return result;
}

test('stop drains one call, retains only whole trials and resumes with the same rotated seed and shared drafts', async () => {
  const stopped = await stopDuringCall(18);
  expect(stopped).toMatchObject({ status: 'stopped', released: true, checkpoint: {
    keptTrials: 1, totalTrials: 2, carriedCalls: 12, remainingCalls: 12, discardedRows: 1, discardedCalls: 6,
    next: { taskId: input.tasks[0], repeat: 2, seed: 1101 }
  } });
  const original = () => Run.findById(input.requestId).select('+rows +release +pendingCall').lean();
  const before = await original();
  expect(before.rows).toHaveLength(5);
  expect(before.report).toBeUndefined();
  expect(JSON.stringify(before)).not.toContain('discard-me');
  expect(await requestStop(input.requestId)).toEqual(stopped);
  const visible = (await request(app).get(base + '/' + input.requestId).expect(200)).body.data;
  expect(visible.status).toBe('stopped');
  expect(JSON.stringify(visible)).not.toMatch(/pendingCall|host.test|releaseReceipt|promptHash|report/);
  await request(app).post(base + '/' + input.requestId + '/stop').expect(404);

  const deps = withReleases();
  const result = await runCampaign(resumed, deps);
  expect(result.report.execution).toMatchObject({ calls: 24, reusedDrafts: 8, outputTokens: 96 });
  expect(result.report.trials).toHaveLength(2);
  expect(deps.generate).toHaveBeenCalledTimes(12);
  expect(deps.generate.mock.calls[0][1].options.seed).toBe(1101);
  const child = await Run.findById(resumed.requestId).select('+rows').lean();
  expect(child).toMatchObject({ status: 'completed', callsStarted: 12, carriedCalls: 12, resumeFrom: input.requestId });
  expect(child.rows.slice(0, 4)).toEqual(before.rows.slice(0, 4));
  expect(await original()).toEqual(before);
  expect(await status(input.requestId)).toMatchObject({ successor: resumed.requestId });
  expect(await runCampaign(resumed, deps)).toMatchObject({ replayed: true, status: 'completed' });
  await expect(runCampaign({ ...resumed, resumeFrom: undefined }, deps)).rejects.toThrow(/different plan/);
  await expect(runCampaign({ ...resumed, requestId: 'trial-0003' }, deps)).rejects.toThrow(/successor/);
  expect(deps.admission.beginManagedWorkload).toHaveBeenCalledTimes(1);
});

test('stop wins during preflight before dispatch, even on a second stop after resume', async () => {
  await stopDuringCall(13);
  const deps = withReleases();
  deps.checkDigest.mockImplementationOnce(() => requestStop(resumed.requestId));
  const result = await runCampaign(resumed, deps);
  expect(result).toMatchObject({ status: 'stopped', callsStarted: 0,
    checkpoint: { keptTrials: 1, carriedCalls: 12, discardedCalls: 0, remainingCalls: 12 } });
  expect(deps.generate).not.toHaveBeenCalled();
  const next = withReleases();
  const done = await runCampaign({ ...resumed, resumeFrom: resumed.requestId, requestId: 'trial-0003' }, next);
  expect(done.report.execution.calls).toBe(24);
  expect(next.generate).toHaveBeenCalledTimes(12);
});

test('stopping on the last outstanding call leaves the entire last trial unscored', async () => {
  expect(await stopDuringCall(24)).toMatchObject({
    status: 'stopped', checkpoint: { keptTrials: 1, discardedRows: 3, remainingCalls: 12, discardedCalls: 12 }
  });
});

test('a stop during admission releases without a first generation', async () => {
  const deps = withReleases();
  const begin = deps.admission.beginManagedWorkload.getMockImplementation();
  deps.admission.beginManagedWorkload.mockImplementationOnce(async () => {
    expect((await requestStop(input.requestId)).status).toBe('stopping');
    return begin();
  });
  const result = await runCampaign(input, deps);
  expect(result).toMatchObject({ status: 'stopped', released: true, callsStarted: 0,
    checkpoint: { keptTrials: 0, discardedRows: 0, remainingCalls: 12 } });
  expect(deps.generate).not.toHaveBeenCalled();
  expect(deps.resolve).not.toHaveBeenCalled();
});

test('two separately named resumes cannot both acquire the same checkpoint', async () => {
  await stopDuringCall(13);
  const deps = withReleases();
  const attempts = await Promise.allSettled([runCampaign(resumed, deps),
    runCampaign({ ...resumed, requestId: 'trial-0003' }, deps)]);
  expect(attempts.filter(r => r.value?.status === 'completed')).toHaveLength(1);
  expect(attempts.find(r => r.status === 'rejected').reason.message).toMatch(/successor/);
  expect(deps.admission.beginManagedWorkload).toHaveBeenCalledTimes(1);
  expect(deps.generate).toHaveBeenCalledTimes(12);
});

test('recover an attested failed resume under its original fence and retain only fully matched trials', async () => {
  const initial = { ...input, repeats: 3 };
  await stopDuringCall(13, null, initial);
  const second = { ...resumed, repeats: 3 };
  await stopDuringCall(15, null, second);
  const third = { ...second, requestId: 'trial-0003', recoverAttempt: second.requestId };
  const deps = withReleases();
  const id = second.requestId;
  const update = fields => Run.updateOne({ _id: id }, { $set: fields, $unset: { stopRequestedAt: 1 } });
  const receiptSha256 = 'c'.repeat(64);
  const dispatchId = 'dispatch';
  const op = { state: 'failed', receiptSha256, dispatchId, queueRequestId: id, finishedAt: '2026-01-01T12:04:00Z',
    runtime: { authority: 'core.runtime-coordination', contract: 'agentx.operator-release/v1', dispatchId,
      queueRequestId: id, observedAt: '2026-01-01T12:03:00Z', runtimeReleased: true },
    terminal: { state: 'failed', receiptSha256, operationId: dispatchId, authority: 'operator-attestation',
      confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED' } };
  await update({ status: 'reconcile', 'release.operator': op,
    'release.claim.releaseReceipt.releasedAt': '2026-01-01T12:01:00Z',
    'release.claim.releaseReceipt.contract': 'agentx.benchmark-claim-release/v1',
    'release.workload.kind': 'benchmark', 'release.workload.principal': 'benchmark-service',
    'release.workload.hosts': [input.host], 'release.workload.releasedAt': '2026-01-01T12:02:00Z',
    'release.workload.recoveryReceipt': { contract: 'agentx.workload-recovery/v1' } });
  await expect(runCampaign(third, deps)).rejects.toThrow(/verified failed/);
  for (const change of [{ runtime: undefined }, { receiptSha256: 'a'.repeat(64) },
    { dispatchId: 'different' }, { finishedAt: '2026-01-01T12:00:00Z' }]) {
    await update({ status: 'failed', 'release.operator': { ...op, ...change } });
    await expect(runCampaign(third, deps)).rejects.toThrow(/verified failed/);
  }
  await update({ 'release.operator': op });
  expect(deps.generate).not.toHaveBeenCalled();
  expect(deps.admission.beginManagedWorkload).not.toHaveBeenCalled();
  expect((await status(id)).recoverable).toMatchObject({ keptTrials: 2, carriedCalls: 24, remainingCalls: 12 });
  expect((await runCampaign(third, deps)).report.execution.calls).toBe(36);
  expect(deps.generate).toHaveBeenCalledTimes(12);
  expect((await status(third.requestId)).recoverAttempt).toBe(id);
  expect((await runCampaign(third, deps)).replayed).toBe(true);
  await expect(runCampaign({ ...third, recoverAttempt: undefined }, deps)).rejects.toThrow(/different plan/);
  await expect(runCampaign({ ...second, requestId: 'trial-0004' }, deps)).rejects.toThrow(/successor/);
  expect(deps.admission.beginManagedWorkload).toHaveBeenCalledTimes(1);
});

test.each(['missing', 'changed', 'transient'])('verify a %s model digest before dispatch', async kind => {
  const deps = withReleases();
  delete deps.checkDigest;
  deps.lookupDigest = jest.fn(async () => kind === 'missing' ? null : 'digest')
    .mockResolvedValueOnce(kind === 'changed' ? 'foreign' : null);
  if (kind === 'transient') {
    expect((await runCampaign(input, deps)).status).toBe('completed');
    expect(deps.generate).toHaveBeenCalledTimes(12);
    expect(deps.lookupDigest).toHaveBeenCalledTimes(13);
  } else {
    await expect(runCampaign(input, deps)).rejects.toThrow(/artifact/);
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.lookupDigest).toHaveBeenCalledTimes(kind === 'missing' ? 2 : 1);
  }
  expect(deps.lookupDigest.mock.calls.every(([, , options]) => options.refresh)).toBe(true);
});

test.each(['lost', 'wrong-model', 'release'])('stop does not override uncertain proof (%s)', async fault => {
  let deps;
  await expect(stopDuringCall(1, async context => {
    deps = context;
    if (fault === 'lost') throw new Error('transport lost');
    if (fault === 'release') deps.workload.complete.mockResolvedValueOnce({ released: false });
    return { done: true, model: fault === 'wrong-model' ? 'other' : input.model };
  })).rejects.toThrow(/lost|terminal result|release not confirmed/);
  expect(deps.admission.releaseBenchmarkClaim).toHaveBeenCalledTimes(fault === 'release' ? 1 : 0);
  expect(deps.workload.retainForRecovery).toHaveBeenCalled();
  expect(await status(input.requestId)).toMatchObject({ status: 'reconcile', released: false });
  await expect(runCampaign(resumed, deps)).rejects.toThrow(/owner stop/);
});

test('resume refuses changed inputs, runtime drift, a corrupt prefix or a foreign receipt', async () => {
  await stopDuringCall(13);
  const deps = withReleases();
  for (const changes of [{ seed: 19 }, { requestId: input.requestId }, { model: 'other' }, { host: 'http://other.test' }]) {
    await expect(runCampaign({ ...resumed, ...changes }, deps)).rejects.toThrow(/original plan|new approved/);
  }
  expect(deps.admission.beginManagedWorkload).not.toHaveBeenCalled();
  const resolve = deps.resolve.getMockImplementation();
  deps.resolve.mockImplementation(async config => {
    const candidate = await resolve(config);
    candidate.candidates[0].contract.artifact.runtimeFingerprint = 'changed';
    return candidate;
  });
  await expect(runCampaign(resumed, deps)).rejects.toThrow(/original frozen/);
  expect(deps.generate).not.toHaveBeenCalled();
  expect(deps.workload.complete).toHaveBeenCalledTimes(1);
  await Run.updateOne({ _id: input.requestId }, { $set: { 'rows.1.calls.0.seed': 0 } });
  await expect(runCampaign({ ...resumed, requestId: 'trial-0003' }, deps)).rejects.toThrow(/Mismatched/);
  await Run.updateOne({ _id: input.requestId }, { $set: { 'release.workload.workloadId': 'unrelated' } });
  await expect(runCampaign({ ...resumed, requestId: 'trial-0003' }, deps)).rejects.toThrow(/exact releases/);
});

test('an older failed journal requires a matching terminal operator cancellation and restored claim', async () => {
  await stopDuringCall(14);
  const update = change => Run.updateOne({ _id: input.requestId }, change);
  await update({ $unset: { controlVersion: 1, stopRequestedAt: 1 }, $set: { status: 'failed',
    'release.operator': { state: 'cancelled', queueRequestId: 'someone-else', dispatchId: 'dispatch',
      receiptSha256: 'a'.repeat(64), finishedAt: new Date() } } });
  const deps = withReleases();
  await expect(runCampaign(resumed, deps)).rejects.toThrow(/owner stop/);
  await update({ $set: { 'release.operator.queueRequestId': input.requestId } });
  expect((await status(input.requestId)).checkpoint.keptTrials).toBe(1);
  expect((await runCampaign(resumed, deps)).status).toBe('completed');
  expect(deps.generate).toHaveBeenCalledTimes(12);
});

test('owner stop requires the exact, stop-aware job and cannot race a committed final arm', async () => {
  const deps = withReleases();
  deps.admission.releaseBenchmarkClaim.mockImplementationOnce(async () => {
    expect((await status(input.requestId)).status).toBe('finishing');
    await expect(requestStop(input.requestId)).rejects.toThrow(/cannot accept/);
    return { released: true };
  });
  await expect(requestStop('unknown-job')).rejects.toThrow(/Unknown/);
  await expect(requestStop({})).rejects.toThrow(/stable/);
  expect((await runCampaign(input, deps)).status).toBe('completed');
  await expect(requestStop(input.requestId)).rejects.toThrow(/cannot accept/);
  await Run.updateOne({ _id: input.requestId }, { $set: { status: 'running' }, $unset: { controlVersion: 1 } });
  await expect(requestStop(input.requestId)).rejects.toThrow(/cannot accept/);
});

test('a variable-cost repair checkpoint carries actual calls and reserves only the remaining ceiling', async () => {
  const job = { ...input, suite: 'repo', tasks: ['sum-sign'], repeats: 2 };
  const answer = require('../../src/services/collaboration/plan').prepareEvaluation(job).tasks[0].reference;
  const deps = withReleases();
  const generate = deps.generate.getMockImplementation();
  deps.generate.mockImplementation(async () => {
    if (deps.generate.mock.calls.length === 11) await requestStop(job.requestId);
    return { ...await generate(), message: { content: answer } };
  });
  const stopped = await runCampaign(job, deps);
  expect(stopped).toMatchObject({ status: 'stopped', released: true, checkpoint: {
    keptTrials: 1, carriedCalls: 9, skippedSyntheses: 3, remainingCalls: 12,
    remainingCallsAreMaximum: true, discardedCalls: 2, next: { seed: 1101 }
  } });
  const next = { ...job, requestId: 'repair-0002', resumeFrom: job.requestId };
  const done = await runCampaign(next, deps);
  expect(done.report.execution).toMatchObject({ calls: 18, skippedSyntheses: 6, reusedDrafts: 8 });
  expect(deps.generate).toHaveBeenCalledTimes(20);
  expect(await Run.findById(next.requestId).lean()).toMatchObject({ carriedCalls: 9, callsStarted: 9 });
});

test('existing v5 repair receipts and checkpoints retain their original protocol and request identity', async () => {
  const { prepareEvaluation, V5 } = require('../../src/services/collaboration/plan');
  const { requestHash } = require('../../src/services/collaboration/control');
  const job = { ...input, suite: 'repo', tasks: ['sum-sign'] };
  const { plan, tasks } = prepareEvaluation(job, V5);
  const deps = withReleases();
  const workloadId = 'collaboration-' + job.requestId;
  await Run.create({ ...job, _id: job.requestId, plan, requestFingerprint: requestHash({ ...job, plan }),
    status: 'stopped', stopRequestedAt: new Date(), controlVersion: 1, release: {
      claim: { released: true, releaseReceipt: { batchId: workloadId, hostUrl: job.host,
        state: { claimCleared: true, finalizerCleared: true },
        verification: { verified: true, ready: true, degraded: false } } },
      workload: { released: true, workloadId, requestId: workloadId, recoveryState: 'RESTORED' }
    } });
  const generate = deps.generate.getMockImplementation();
  deps.generate.mockImplementation(async () => ({ ...await generate(), message: { content: tasks[0].reference } }));
  const next = { ...job, requestId: 'repair-0002', resumeFrom: job.requestId };
  const done = await runCampaign(next, deps);
  expect(done).toMatchObject({ protocol: V5, report: { execution: { calls: 12 } } });
  expect(await runCampaign(next, deps)).toMatchObject({ replayed: true, protocol: V5 });
  await expect(runCampaign({ ...next, resumeFrom: undefined }, deps)).rejects.toThrow(/different plan/);
  expect(deps.generate).toHaveBeenCalledTimes(12);
});
