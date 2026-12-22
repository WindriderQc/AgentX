'use strict';
const express = require('express');
const request = require('supertest');
const Task = require('../../models/PipelineTask');
const Settings = require('../../models/PipelineCodingAutonomy');
const Slots = require('../../models/PipelineAutomationSlot');
const service = require('../../src/services/pipelineCodingAutonomyService');
const policy = require('../../src/services/pipelineCodingAutonomyPolicy');
const { normalizePipelineAutomationIntent } = require('../../../shared/pipelineAutomationContract');
const { claimEligibleTask } = require('../../src/services/pipelineTaskService');
jest.mock('../../src/services/heavyWorkQueueService', () => ({ get: jest.fn() }));
const queue = require('../../src/services/heavyWorkQueueService');
const QUEUE = '11111111-2222-4333-8444-555555555555';
const HEAD = 'a'.repeat(40);
const PR = { repository: 'example/project', number: 42, branch: 'agentx/coding-task-0001', base: 'main',
  url: 'https://github.com/example/project/pull/42', head: HEAD };
let control;
let receipts;
let observations;
const app = express().use(express.json()).use('/api/pipeline', require('../../routes/pipeline-feedback'));
function intent(scope = ['integrations/coding/source.py']) {
  return normalizePipelineAutomationIntent({ schema: 'agentx.pipeline-automation/v1', mode: 'review_only',
    policyRef: 'reviewed/v1', dataClassification: 'public', operations: ['update'], scope,
    lockKeys: ['file:integrations/coding/source.py'], executionProfile: 'coding-sandbox/v1', verificationProfile: 'agentx-dispatcher-tests/v1',
    budgets: { maxDurationMs: 14400000, maxAttempts: 3, maxCostNanodollars: 0 }, humanGates: ['review', 'merge', 'deploy'] });
}
async function task(id = '0001', extra = {}) {
  return Task.create({ pipelineId: id, title: `Synthetic coding task ${id}`, spec: 'Synthetic fixture only',
    service: 'agentx-coding', status: 'queued', risk: 'low', assignee: null, automation: intent(), ...extra });
}
async function authorize(id = '0001', limits, qualification = {}, selection = {}) {
  return service.authorize(id, { authorized: true, confirm: true, expectedRevision: 0, queueRequestId: QUEUE, limits,
    qualification: { acceptanceCriteria: ['The fixture behavior passes independent checks.'], requiredCapabilities: ['source_read', 'source_write', 'cpu_tests'],
      estimate: { modelCalls: 1, workSeconds: 10 }, ...qualification }, ...selection });
}
async function enable() { const state = await service.settings(); return service.configure({ enabled: true, confirm: true, expectedRevision: state.revision }); }
async function selected() { return (await service.status()).active; }
async function launch() { await service.tick(); const active = await selected(); await service.tick(); return active; }
async function recordNativeVerdict(active, claimed) {
  claimed ||= await claimEligibleTask(active.pipelineId, 'coding-team', new Date(), { automated: true, dispatchRequestId: active.requestId });
  const leaseId = claimed.automationLease.leaseId;
  const response = await request(app).post(`/api/pipeline/tasks/${active.pipelineId}/feedback`).send({
    by: 'coding-team', assignee: 'coding-team', leaseId, text: 'Synthetic native verdict', status: 'done',
    attemptEvidence: { schema: 'agentx.pipeline-automation-evidence/v1', verification: { status: 'passed' }, changes: {}, usage: {}, failureCodes: [],
      workerReceiptFingerprint: 'b'.repeat(64), routing: { status: 'verified', provider: 'ollama', effectiveModel: 'synthetic-model',
        requestCount: 1, sessionCallCount: 1, evidenceFingerprint: 'c'.repeat(64) } } });
  expect(response.status).toBe(200);
}
function terminalProgress(active, extra = {}) {
  return { pipelineId: active.pipelineId, requestId: active.requestId, phase: 'finished', stage: 'publishing',
    coreRecorded: true, result: 'review', checkpoint: HEAD, pr: { ...PR },
    usage: { workSeconds: 10, testSeconds: 3, modelSeconds: 4, modelCalls: 1 },
    seenStates: ['d'.repeat(64)], seenTests: ['e'.repeat(64)], ...extra };
}
async function complete(active, head = HEAD, usage = { workSeconds: 10, testSeconds: 3, modelSeconds: 4, modelCalls: 1 }, phase = 'finished') {
  await recordNativeVerdict(active);
  receipts.set(active.requestId, { pipelineId: active.pipelineId, requestId: active.requestId, phase,
    progress: terminalProgress(active, { checkpoint: head, pr: { ...PR, head }, usage }) });
  await service.tick();
  await Task.updateOne({ pipelineId: active.pipelineId }, { $set: { 'codingAutonomy.nextObservationAt': new Date(0).toISOString() } });
}
beforeEach(async () => {
  await Promise.all([Task.deleteMany({}), Settings.deleteMany({}), Slots.deleteMany({})]);
  receipts = new Map(); observations = new Map();
  queue.get.mockResolvedValue({ state: 'dispatching', dispatchId: QUEUE, dispatchedAt: new Date(Date.now() - 5000).toISOString(), executor: { mode: 'operator' }, source: { type: 'coding', ref: 'synthetic-session' },
    hosts: ['http://127.0.0.1:9'], reservation: { start: new Date(Date.now() - 10000).toISOString(), end: new Date(Date.now() + 600000).toISOString() } });
  control = {
    status: jest.fn(async ({ requestId }) => ({ busy: false, run: receipts.get(requestId) || { requestId, phase: 'not_received' } })),
    launch: jest.fn(async input => { receipts.set(input.requestId, { pipelineId: input.pipelineId, requestId: input.requestId, phase: 'running' }); }),
    observe: jest.fn(async input => observations.get(input.requestId) || { ...PR, state: 'open', mergeable: 'unknown', checks: [] }),
    reconcile: jest.fn(), stop: jest.fn(),
  };
  service.configureControl(control);
});
afterEach(() => service.configureControl(null));

test('projection binds bounded archived DAG evidence to its historical autonomous run', async () => {
  await task(); await authorize();
  const graphId = '22222222-3333-4444-8555-666666666666';
  const graph = { schema: 'agentx.code-step-graph-summary/v1', graphId, state: 'blocked' };
  await Task.updateOne({ pipelineId: '0001' }, { $set: {
    'codingAutonomy.runs': [{ requestId: graphId, startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(), result: 'blocked', pendingInferences: [] }],
    codeStepDagHistory: [{ graphId, archivedAt: new Date().toISOString(), codeStepGraph: graph }],
  } });
  const projected = service.projection(await Task.findOne({ pipelineId: '0001' }).lean());
  expect(projected.runs[0].codeStepGraph).toEqual(graph);
});

test.each(['merged', 'failed', 'changed-head'])('finished PR observation sees %s while paused without resuming, accepting or rewriting costs', async outcome => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  observations.set(first.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await service.tick();
  await service.configure({ enabled: false, confirm: true, expectedRevision: (await service.settings()).revision });
  await service.authorize('0001', { authorized: false, confirm: true,
    expectedRevision: (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy.revision });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.deliveryNextObservationAt': new Date(0).toISOString() } });
  const before = await Task.findOne({ pipelineId: '0001' }).lean();
  const remoteHead = outcome === 'changed-head' ? 'f'.repeat(40) : HEAD;
  observations.set(first.requestId, { ...PR, head: remoteHead, state: outcome === 'merged' ? 'closed' : 'open',
    merged: outcome === 'merged', mergeable: 'unknown',
    checks: policy.CHECKS.map(name => ({ name, head: remoteHead, state: name === 'tests (core)' ? 'failure' : 'success' })) });
  await service.tick(); const after = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(after.status).toBe('review'); expect(after.codingAutonomy.state).toBe('stopped'); expect(after.codingAutonomy.authorized).toBe(false);
  expect(after.codingAutonomy.delivery).toMatchObject({ merged: outcome === 'merged', ci: 'failure', headMatches: outcome !== 'changed-head', acceptance: 'not_recorded' });
  expect(after.automationAttempts).toEqual(before.automationAttempts); expect(after.codingAutonomy.runs).toEqual(before.codingAutonomy.runs);
  expect(after.codingAutonomy.spent).toEqual(before.codingAutonomy.spent); expect(after.codingAutonomy.pr).toEqual(before.codingAutonomy.pr);
  expect(control.launch).toHaveBeenCalledTimes(1); expect(await selected()).toBeNull();
  const reads = control.observe.mock.calls.length; await service.tick(); expect(control.observe).toHaveBeenCalledTimes(reads);
});
test('late PR observation cannot overwrite a concurrent stop or task decision', async () => {
  const delivery = require('../../src/services/pipelineCodingDelivery');
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.state': 'ready_for_review' } });
  const before = await Task.findOne({ pipelineId: '0001' }).lean();
  control.observe.mockImplementationOnce(async () => {
    await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.state': 'stopped', 'codingAutonomy.authorized': false }, $inc: { 'codingAutonomy.revision': 1 } });
    return { ...PR, state: 'closed', merged: true, checks: [] };
  });
  await expect(delivery.refresh(before, control, service.save)).rejects.toThrow('changed');
  expect((await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy).toMatchObject({ state: 'stopped', authorized: false });
});
test.each(['merged', 'changed-head', 'ownership-race'])('fresh review observation refuses %s before another coding turn', async kind => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  const before = await Task.findOne({ pipelineId: '0001' }).lean();
  control.observe.mockImplementationOnce(async () => {
    if (kind === 'ownership-race') await Task.updateOne({ pipelineId: '0001' }, { $set: { status: 'in_progress', assignee: 'other-owner' } });
    return { ...PR, state: kind === 'merged' ? 'closed' : 'open', merged: kind === 'merged',
      head: kind === 'changed-head' ? 'f'.repeat(40) : HEAD, checks: [] };
  });
  await expect(service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic exact-head correction' })).rejects.toThrow();
  const after = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(after.codingAutonomy).toEqual(before.codingAutonomy); expect(after.automationAttempts).toEqual(before.automationAttempts);
  if (kind === 'ownership-race') expect(after.assignee).toBe('other-owner');
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test.each([
  ['waiting_ci', true, null, true], ['correction', true, 'failure', true], ['blocked', true, 'failure', true],
  ['ready_for_review', true, null, false], ['stopped', false, 'failure', false], ['closed', false, null, false],
  ['correction', true, 'human_review', false], ['correction', true, 'conflict', false],
])('CI campaign watch projection follows native ownership and state %s/%s/%s', async (state, authorized, correction, expected) => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.state': state, 'codingAutonomy.authorized': authorized,
    'codingAutonomy.reason': 'resume_limit', 'codingAutonomy.ciWatchStartedAt': new Date().toISOString(),
    'codingAutonomy.correction': correction ? { kind: correction } : null } });
  const record = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(service.projection(record).ciObservationActive).toBe(expected);
  expect(service.projection({ ...record, automationLease: { expiresAt: new Date() } }).ciObservationActive).toBe(false);
  expect(service.projection({ ...record, codingCapacity: { requestId: first.requestId } }).ciObservationActive).toBe(false);
  const unfinished = structuredClone(record); delete unfinished.codingAutonomy.runs.at(-1).finishedAt;
  expect(service.projection(unfinished).ciObservationActive).toBe(false);
});

test('routing and idea intake grant no autonomous execution; switch defaults off', async () => {
  await task(); await enable(); await service.tick(); expect(control.launch).not.toHaveBeenCalled(); expect(await selected()).toBeNull();
  await Settings.deleteMany({}); expect((await service.status()).enabled).toBe(false);
});

test('reviewed Schedule UI profile can be authorized without dispatch or widening its files', async () => {
  await task('0001', { automation: undefined });
  const scope = ['core/public/js/cluster-schedule-upcoming.js', 'core/tests/unit/clusterScheduleUpcomingUi.test.js'];
  const before = await Settings.findOne({ _id: 'coding-autonomy' }).lean();
  await service.authorize('0001', { authorized: true, confirm: true, expectedRevision: 0, lowRisk: true,
    scope, verificationProfile: 'agentx-cluster-schedule-ui-tests/v1', queueRequestId: QUEUE,
    qualification: { acceptanceCriteria: ['A planned occurrence is never reported as proven execution.'],
      requiredCapabilities: ['source_read', 'source_write', 'cpu_tests'], estimate: { workSeconds: 600, modelCalls: 10 } } });
  const saved = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(saved.automation.scope).toEqual(scope);
  expect(saved.automation.verificationProfile).toBe('agentx-cluster-schedule-ui-tests/v1');
  expect(saved.codingAutonomy).toMatchObject({ authorized: true, state: 'queued' });
  expect(await Settings.findOne({ _id: 'coding-autonomy' }).lean()).toEqual(before);
  expect(control.launch).not.toHaveBeenCalled();
});
test('budgets below the native minimum lease refuse authorization before dispatch', async () => {
  await task();
  await expect(authorize('0001', { workSeconds: 9 })).rejects.toMatchObject({ code: 'CODING_AUTONOMY_INVALID' });
  const tiny = intent(); tiny.budgets.maxDurationMs = 9999; delete tiny.fingerprint;
  await task('0002', { automation: normalizePipelineAutomationIntent(tiny) });
  await expect(authorize('0002')).rejects.toMatchObject({ code: 'CODING_AUTONOMY_SCOPE' });
  expect(policy.limits({ workSeconds: 10 }).workSeconds).toBe(10);
  expect(await selected()).toBeNull(); expect(control.launch).not.toHaveBeenCalled();
});
test.each([{ service: 'personal' }, { service: 'Family' }, { service: 'Household' }, { source: 'idea-drop' }, { source: 'household-tasks' }, { profileId: 'child' }])('private workflows refuse authorization: %j', async extra => {
  await task('0001', extra); await expect(authorize()).rejects.toThrow(); expect(await selected()).toBeNull();
});
test('double selection and launch retain one durable request', async () => {
  await task(); await authorize(); await enable(); await Promise.all([service.tick(), service.tick()]);
  const first = await selected(); await Promise.all([service.tick(), service.tick()]);
  expect(control.launch).toHaveBeenCalledTimes(1); expect((await selected()).requestId).toBe(first.requestId);
  expect((await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy.runs).toHaveLength(1);
});
test('selection journals the executor before an autonomous launch', async () => {
  control.select = jest.fn(async () => ({ id: 'alien-local', harness: 'opencode' }));
  await task(); await authorize(); await enable(); await service.tick();
  const active = await selected();
  expect(active).toMatchObject({ executorId: 'alien-local', harness: 'opencode' });
  const durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.codingAutonomy.runs[0]).toMatchObject({ executorId: 'alien-local', harness: 'opencode' });
  await service.tick();
  expect(control.launch).toHaveBeenCalledWith(expect.objectContaining({ executorId: 'alien-local', autonomous: true }));
  expect(control.status).toHaveBeenCalledWith(expect.objectContaining({ executorId: 'alien-local', requestId: active.requestId }));
});
test('task-scoped executor selection preserves the default pool and pins the first native run', async () => {
  control.executor = jest.fn(id => ({ id, profiles: ['code', 'autonomous'] }));
  control.select = jest.fn(async () => ({ id: 'candidate-open', harness: 'opencode' }));
  await task(); await authorize('0001', undefined, {}, { executorId: 'candidate-open' });
  expect((await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy.preferredExecutorId).toBe('candidate-open');
  await enable(); await service.tick();
  expect(control.select).toHaveBeenCalledWith({ profile: 'autonomous', executorId: 'candidate-open' });
  expect(await selected()).toMatchObject({ executorId: 'candidate-open', harness: 'opencode' });
});
test('task-scoped executor selection refuses a missing autonomous profile before recording authorization', async () => {
  control.executor = jest.fn(id => ({ id, profiles: ['code'] }));
  await task();
  await expect(authorize('0001', undefined, {}, { executorId: 'code-only' })).rejects.toMatchObject({ code: 'CODING_EXECUTOR_PROFILE_UNAVAILABLE' });
  expect((await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy).toBeUndefined();
});
test('lost launch response reconciles the original identity without another launch or attempt', async () => {
  await task(); await authorize(); await enable(); await service.tick(); const first = await selected();
  control.launch.mockImplementationOnce(async input => {
    receipts.set(input.requestId, { pipelineId: input.pipelineId, requestId: input.requestId, phase: 'running' });
    throw new Error('Synthetic lost HTTP/SSH reply');
  });
  await expect(service.tick()).rejects.toThrow('lost'); await service.tick();
  expect(control.launch).toHaveBeenCalledTimes(1); expect((await selected()).requestId).toBe(first.requestId);
});
test('an accepted distributed root resumes the exact request after its coordinator process stops', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  await claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: first.requestId });
  await Task.updateOne({ pipelineId: '0001' }, { $set: {
    codingCapacity: { requestId: first.requestId, model: 'synthetic-model' },
    codeStepDag: { rootRequestId: first.requestId, state: 'executing' },
  } });
  receipts.set(first.requestId, { pipelineId: '0001', requestId: first.requestId,
    phase: 'resumable', canResume: true });
  const coordinator = require('../../src/services/pipelineCodeDagCoordinator');
  const tick = jest.spyOn(coordinator, 'tick').mockResolvedValue(null);
  try { await service.tick(); } finally { tick.mockRestore(); }
  expect(control.launch).toHaveBeenCalledTimes(2);
  expect(control.launch.mock.calls[1][0]).toEqual(expect.objectContaining({
    pipelineId: '0001', requestId: first.requestId, autonomous: true, confirm: true,
  }));
});
test.each(['uncertain', 'unknown'])('lost accepted launch with recorded native feedback resolves %s terminal proof', async phase => {
  await task(); await authorize(); await enable(); await service.tick(); const first = await selected();
  control.launch.mockImplementationOnce(async input => {
    receipts.set(input.requestId, { pipelineId: input.pipelineId, requestId: input.requestId, phase });
    throw new Error('Synthetic systemd acceptance with lost reply');
  });
  await expect(service.tick()).rejects.toThrow('lost reply');
  await recordNativeVerdict(first);
  await service.tick(); expect((await service.status()).tasks[0].reason).toBe('runner_outcome_unknown');
  receipts.get(first.requestId).progress = terminalProgress(first);
  service.configureControl(null); service.configureControl(control); await service.tick(); await service.tick();
  const durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.codingAutonomy).toMatchObject({ state: 'waiting_ci', reason: null, spent: { workSeconds: 10, modelCalls: 1 } });
  expect(durable.codingAutonomy.runs).toHaveLength(1); expect(durable.codingAutonomy.runs[0].finishedAt).toBeTruthy();
  expect(durable.automationAttempts).toHaveLength(1); expect(durable.automationAttempts[0].dispatchRequestId).toBe(first.requestId);
  expect(durable.automationLease).toBeFalsy(); expect(durable.codingCapacity).toBeFalsy(); expect(await selected()).toBeNull();
  expect(control.launch).toHaveBeenCalledTimes(1); expect(control.reconcile).not.toHaveBeenCalled();
});
test('uncertain terminal worker replays exact native feedback before releasing the original slot', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  const claimed = await claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: first.requestId });
  receipts.set(first.requestId, { ...first, phase: 'uncertain', progress: terminalProgress(first, { coreRecorded: false }) });
  control.reconcile.mockImplementationOnce(async input => {
    expect(input).toEqual({ pipelineId: '0001', requestId: first.requestId });
    await recordNativeVerdict(first, claimed);
    receipts.get(first.requestId).progress.coreRecorded = true;
  });
  await service.tick();
  expect((await selected()).requestId).toBe(first.requestId);
  expect((await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy.runs[0].finishedAt).toBeFalsy();
  await service.tick(); await service.tick();
  const durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.codingAutonomy.state).toBe('waiting_ci'); expect(durable.automationAttempts).toHaveLength(1);
  expect(durable.automationAttempts[0].dispatchRequestId).toBe(first.requestId);
  expect(await selected()).toBeNull(); expect(control.reconcile).toHaveBeenCalledTimes(1); expect(control.launch).toHaveBeenCalledTimes(1);
});
test.each(['running', 'uncertain'])('an active host unit with %s phase cannot complete from terminal progress', async phase => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const first = await launch();
  await recordNativeVerdict(first);
  receipts.set(first.requestId, { ...first, phase, progress: terminalProgress(first) });
  control.status.mockImplementation(async ({ requestId }) => ({ busy: true, run: receipts.get(requestId) }));
  await service.tick(); await service.tick();
  const durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.codingAutonomy.runs[0].finishedAt).toBeFalsy(); expect((await selected()).requestId).toBe(first.requestId);
  expect(control.launch).toHaveBeenCalledTimes(1); expect(control.reconcile).not.toHaveBeenCalled();
  expect((await Task.findOne({ pipelineId: '0002' }).lean()).codingAutonomy.runs).toHaveLength(0);
});
test.each(['automationLease', 'codingCapacity', 'pendingInferences'])('uncertain terminal progress preserves native %s until verified release', async held => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const first = await launch();
  if (held === 'automationLease') await claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: first.requestId });
  else await Task.updateOne({ pipelineId: '0001' }, { $set: { status: 'review', [held === 'pendingInferences'
    ? 'codingAutonomy.runs.0.pendingInferences' : held]: held === 'pendingInferences'
    ? ['10000000-0000-4000-8000-000000000001'] : { requestId: first.requestId, admissionId: 'synthetic-held', host: 'http://127.0.0.1:9' } } });
  const before = await Task.findOne({ pipelineId: '0001' }).lean();
  receipts.set(first.requestId, { ...first, phase: 'uncertain', progress: terminalProgress(first) });
  await service.tick(); await service.tick();
  const after = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(after.codingAutonomy.reason).toBe('native_completion_unverified'); expect(after.codingAutonomy.runs[0].finishedAt).toBeFalsy();
  expect(after.automationLease).toEqual(before.automationLease); expect(after.codingCapacity).toEqual(before.codingCapacity);
  expect(after.codingAutonomy.runs[0].pendingInferences).toEqual(before.codingAutonomy.runs[0].pendingInferences);
  expect((await selected()).requestId).toBe(first.requestId); expect(control.launch).toHaveBeenCalledTimes(1);
  expect(control.reconcile).not.toHaveBeenCalled(); expect((await Task.findOne({ pipelineId: '0002' }).lean()).codingAutonomy.runs).toHaveLength(0);
});
test.each([
  ['absent', null], ['malformed', { result: 'invalid' }], ['nonterminal', { phase: 'invalid' }],
  ['another task', { pipelineId: '0002' }], ['another request', { requestId: QUEUE }], ['missing identity', { requestId: undefined }],
])('%s terminal proof leaves the original selection unknown without another job', async (name, extra) => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const first = await launch();
  for (const phase of ['uncertain', 'finished']) {
    receipts.set(first.requestId, { ...first, phase, progress: extra === null ? null : terminalProgress(first, extra) });
    await service.tick();
    const durable = await Task.findOne({ pipelineId: '0001' }).lean();
    expect(durable.codingAutonomy.reason).toBe('runner_outcome_unknown'); expect(durable.codingAutonomy.runs[0].finishedAt).toBeFalsy();
    expect((await selected()).requestId).toBe(first.requestId);
  }
  expect(control.launch).toHaveBeenCalledTimes(1); expect(control.reconcile).not.toHaveBeenCalled();
  expect((await Task.findOne({ pipelineId: '0002' }).lean()).codingAutonomy.runs).toHaveLength(0);
});
test('a stale terminal receipt cannot release another task selected after reconciliation', async () => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const first = await launch();
  await complete(first, HEAD, undefined, 'uncertain'); const second = await selected();
  expect(second.pipelineId).toBe('0002'); await service.tick();
  const claimed = await claimEligibleTask('0002', 'coding-team', new Date(), { automated: true, dispatchRequestId: second.requestId });
  const before = await Task.findOne({ pipelineId: '0002' }).lean();
  control.status.mockResolvedValueOnce({ busy: true, run: receipts.get(first.requestId) });
  await expect(service.tick()).rejects.toThrow('identity mismatch');
  expect(await Task.findOne({ pipelineId: '0002' }).lean()).toEqual(before);
  expect((await selected()).requestId).toBe(second.requestId);
  expect(before.automationLease.leaseId).toBe(claimed.automationLease.leaseId);
  expect(control.launch).toHaveBeenCalledTimes(2); expect(control.reconcile).not.toHaveBeenCalled(); expect(control.stop).not.toHaveBeenCalled();
});
test('Core restart after selection resumes only durable dispatch identity', async () => {
  await task(); await authorize(); await enable(); await service.tick(); const first = await selected();
  service.configureControl(null); await service.tick(); service.configureControl(control); await service.tick();
  expect(control.launch.mock.calls[0][0].requestId).toBe(first.requestId);
});
test('missing runner after crash is unknown and prevents selecting another job', async () => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const active = await launch();
  receipts.set(active.requestId, { ...active, phase: 'unknown' }); await service.tick(); await service.tick();
  expect((await selected()).requestId).toBe(active.requestId); expect(control.launch).toHaveBeenCalledTimes(1);
  expect((await service.status()).tasks[0].reason).toBe('runner_outcome_unknown');
});
test('dependencies, availability and ownership are retained', async () => {
  await task('0001', { dependsOn: ['0099'] }); await task('0002', { notBefore: new Date(Date.now() + 3600000) });
  await task('0003'); await authorize(); await authorize('0002'); await authorize('0003');
  await Task.updateOne({ pipelineId: '0003' }, { $set: { assignee: 'other-job' } }); await enable(); await service.tick();
  expect(await selected()).toBeNull(); expect(control.launch).not.toHaveBeenCalled();
});
test('expired or unstarted heavy-work campaign prevents launch', async () => {
  await task(); await authorize(); await enable(); queue.get.mockResolvedValue({ state: 'reserved' });
  await service.tick(); expect(await selected()).toBeNull();
});
test('runner preflight completion after window closes clears only the autonomous slot without a native attempt', async () => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); const active = await launch();
  receipts.set(active.requestId, { ...active, phase: 'finished', progress: { pipelineId: active.pipelineId, requestId: active.requestId, phase: 'finished', coreRecorded: true,
    preflight: true, result: 'blocked', stopReason: 'queue_window_closed', usage: { workSeconds: 2 } } });
  queue.get.mockResolvedValue({ state: 'completed' }); await service.tick();
  expect(await selected()).toBeNull(); const closed = await Task.findOne({ pipelineId: active.pipelineId }).lean();
  expect(closed.codingAutonomy.state).toBe('blocked'); expect(closed.codingAutonomy.reason).toBe('queue_window_closed');
  expect(closed.automationAttemptCount).toBe(0); expect(closed.codingAutonomy.runs[0].finishedAt).toBeTruthy();
  expect((await Task.findOne({ pipelineId: '0002' }).lean()).codingAutonomy.runs).toHaveLength(0);
});
test('aging prevents starvation and selection uses a stable tie break', () => {
  const old = { priority: 5, pipelineId: '0001', codingAutonomy: { authorizedAt: '2026-01-01T00:00:00Z' } };
  const fresh = { priority: 1, pipelineId: '0002', codingAutonomy: { authorizedAt: '2026-01-10T00:00:00Z' } };
  expect(policy.compare(old, fresh, Date.parse('2026-01-10T00:00:00Z'))).toBeLessThan(0);
});
test('CI from an old commit cannot finish or start a correction', async () => {
  await task(); await authorize(); await enable(); const active = await launch(); await complete(active);
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean', checks: policy.CHECKS.map(name => ({ name, head: 'f'.repeat(40), state: 'success' })) });
  await service.tick(); expect((await service.status()).tasks[0].state).toBe('waiting_ci'); expect(control.launch).toHaveBeenCalledTimes(1);
});
test('green exact-head CI ends at human review without merge, deploy or task completion', async () => {
  await task(); await authorize(); await enable(); const active = await launch(); await complete(active);
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean', checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await service.tick(); const state = (await service.status()).tasks[0];
  expect(state.state).toBe('ready_for_review'); expect(state.taskStatus).toBe('review'); expect(await selected()).toBeNull();
});
async function pausedFailedCI(limits) {
  await task(); await authorize('0001', limits); await enable();
  const active = await launch(); await complete(active);
  const config = await service.settings();
  await service.configure({ enabled: false, confirm: true, expectedRevision: config.revision });
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: name === 'tests (core)' ? 'failure' : 'success',
      diagnostics: name === 'tests (core)' ? ['Synthetic check failure'] : [] })) });
  await service.tick();
  expect((await service.status()).tasks[0].state).toBe('correction');
  return active;
}
async function observeNow() {
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.nextObservationAt': new Date(0).toISOString() } });
  await service.tick();
}
test('paused CI failure observes a successful rerun on the same commit without another worker', async () => {
  const active = await pausedFailedCI();
  const before = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  const after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.state).toBe('ready_for_review'); expect(after.correction).toBeUndefined();
  expect(after.runs).toEqual(before.runs); expect(after.seenDiagnostics).toEqual(before.seenDiagnostics);
  expect(after.spent.modelCalls).toBe(before.spent.modelCalls);
  expect(control.launch).toHaveBeenCalledTimes(1); expect(await selected()).toBeNull();
});
test('repeated CI failure reads and pending reruns retain correction without inventing a repeated worker diagnostic', async () => {
  const active = await pausedFailedCI();
  const before = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  await observeNow(); await observeNow();
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'pending' })) });
  await observeNow();
  const after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.state).toBe('correction'); expect(after.correction).toEqual(before.correction);
  expect(after.seenDiagnostics).toEqual(before.seenDiagnostics); expect(after.runs).toEqual(before.runs);
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test('resume-limited failure can reach review from green exact-head CI without extending execution authority', async () => {
  const active = await pausedFailedCI({ maxResumes: 0 });
  await enable(); await service.tick();
  expect((await service.status()).tasks[0].reason).toBe('resume_limit');
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  const after = (await service.status()).tasks[0];
  expect(after.state).toBe('ready_for_review'); expect(after.reason).toBeNull();
  expect(after.limits.maxResumes).toBe(0); expect(control.launch).toHaveBeenCalledTimes(1);
});
test('failed CI watch charges elapsed wait once and closes at its cumulative CI budget', async () => {
  await pausedFailedCI({ ciSeconds: 10 });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.ciSeconds': 3,
    'codingAutonomy.ciStartedAt': new Date(Date.now() - 10000).toISOString(),
    'codingAutonomy.ciWatchStartedAt': new Date(Date.now() - 4000).toISOString() } });
  await observeNow(); await observeNow();
  let after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.spent.ciSeconds).toBe(3);
  expect((await service.status()).tasks[0].remaining.ciSeconds).toBeLessThanOrEqual(3);
  await Task.updateOne({ pipelineId: '0001' }, { $set: {
    'codingAutonomy.ciStartedAt': new Date(Date.now() - 10000).toISOString(),
    'codingAutonomy.ciWatchStartedAt': new Date(Date.now() - 8000).toISOString() } });
  await observeNow();
  after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.reason).toBe('ci_timeout'); expect(after.spent.ciSeconds).toBeGreaterThanOrEqual(11);
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test('failure watch rejects old-head green checks and preserves external-head reconciliation', async () => {
  const active = await pausedFailedCI();
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: 'f'.repeat(40), state: 'success' })) });
  await observeNow(); expect((await service.status()).tasks[0].state).toBe('correction');
  observations.set(active.requestId, { ...PR, head: 'f'.repeat(40), state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: 'f'.repeat(40), state: 'success' })) });
  await observeNow();
  const after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.state).toBe('correction'); expect(after.correction.kind).toBe('remote_head_changed');
  expect(after.manualInterventions.at(-1).kind).toBe('remote_branch_update');
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test('resuming correction freezes the paused CI wait once before the next worker resets its clock', async () => {
  await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.ciSeconds': 3,
    'codingAutonomy.ciStartedAt': new Date(Date.now() - 10000).toISOString(),
    'codingAutonomy.ciWatchStartedAt': new Date(Date.now() - 4000).toISOString(),
    'codingAutonomy.nextObservationAt': new Date(Date.now() + 300000).toISOString() } });
  await enable(); await service.tick();
  const next = await selected(); expect(next).not.toBeNull();
  let state = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(state.spent.ciSeconds).toBeGreaterThanOrEqual(7);
  const charged = state.spent.ciSeconds;
  await service.tick(); await complete(next);
  state = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(state.spent.ciSeconds).toBe(charged); expect(state.runs).toHaveLength(2);
});
test('a deferred CI observation cannot launch a correction past its cumulative waiting budget', async () => {
  await pausedFailedCI({ ciSeconds: 10 });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.ciSeconds': 3,
    'codingAutonomy.ciStartedAt': new Date(Date.now() - 10000).toISOString(),
    'codingAutonomy.ciWatchStartedAt': new Date(Date.now() - 8000).toISOString(),
    'codingAutonomy.nextObservationAt': new Date(Date.now() + 300000).toISOString() } });
  await enable(); await service.tick();
  const state = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(state.reason).toBe('cumulative_ciSeconds'); expect(state.spent.ciSeconds).toBeGreaterThanOrEqual(11);
  expect(await selected()).toBeNull(); expect(control.launch).toHaveBeenCalledTimes(1);
});
test('withdrawing authorization preserves charged CI wait and fences later green checks', async () => {
  const active = await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.ciSeconds': 3,
    'codingAutonomy.ciStartedAt': new Date(Date.now() - 10000).toISOString(),
    'codingAutonomy.ciWatchStartedAt': new Date(Date.now() - 4000).toISOString() } });
  const before = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  await service.authorize('0001', { authorized: false, confirm: true, expectedRevision: before.revision });
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  const after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.state).toBe('stopped'); expect(after.authorized).toBe(false);
  expect(after.spent.ciSeconds).toBeGreaterThanOrEqual(7); expect(after.runs).toEqual(before.runs);
});
test('failure observation cannot overwrite a task with another native owner', async () => {
  const active = await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { codingCapacity: { requestId: 'foreign-request' } } });
  const count = control.observe.mock.calls.length;
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  expect(control.observe).toHaveBeenCalledTimes(count);
  expect((await service.status()).tasks[0].state).toBe('correction');
});
test('an owner acquired during the CI read vetoes the final observation write atomically', async () => {
  const active = await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.nextObservationAt': new Date(0).toISOString() } });
  const before = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  control.observe.mockImplementationOnce(async () => {
    await Task.updateOne({ pipelineId: '0001' }, { $set: { status: 'in_progress', assignee: 'foreign-owner',
      'automationLease.leaseId': 'foreign-lease', 'codingCapacity.requestId': 'foreign-request' } });
    return { ...PR, state: 'open', mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) };
  });
  await expect(service.tick()).rejects.toThrow('Autonomy state changed');
  const after = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(after.status).toBe('in_progress'); expect(after.assignee).toBe('foreign-owner');
  expect(after.automationLease.leaseId).toBe('foreign-lease');
  expect(after.codingCapacity.requestId).toBe('foreign-request'); expect(after.codingAutonomy).toEqual(before);
  expect(receipts.get(active.requestId).phase).toBe('finished');
});
test('legacy failed CI resumes from the already charged boundary and persists its cursor through backoff', async () => {
  const active = await pausedFailedCI();
  const original = '2026-01-01T19:19:00.763Z';
  const boundary = '2026-01-01T19:28:30.371Z';
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.ciSeconds': 639,
    'codingAutonomy.ciStartedAt': original, 'codingAutonomy.nextObservationAt': '2026-01-01T19:29:00.371Z' },
    $unset: { 'codingAutonomy.ciWatchStartedAt': 1 } });
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T19:31:42.553Z'));
  try {
    expect((await service.status()).tasks[0].remaining.ciSeconds).toBe(3600 - 831);
    control.observe.mockRejectedValueOnce(new Error('Synthetic read unavailable'));
    await service.tick();
    let after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
    expect(after.ciWatchStartedAt).toBe(boundary); expect(after.spent.ciSeconds).toBe(639);
    clock.mockReturnValue(Date.parse('2026-01-01T19:32:42.553Z'));
    observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
    await service.tick();
    after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
    expect(after.state).toBe('ready_for_review'); expect(after.spent.ciSeconds).toBe(891);
    expect(after.ciStartedAt).toBe(original); expect(control.launch).toHaveBeenCalledTimes(1);
  } finally { clock.mockRestore(); }
});
test('an incoherent legacy CI accounting cursor refuses without resetting the journal', async () => {
  await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.nextObservationAt': 'invalid-date' },
    $unset: { 'codingAutonomy.ciWatchStartedAt': 1 } });
  const before = await Task.findOne({ pipelineId: '0001' }).lean();
  await expect(service.tick()).rejects.toMatchObject({ code: 'CODING_AUTONOMY_CI_CURSOR' });
  const after = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(after.codingAutonomy).toEqual(before.codingAutonomy); expect(control.launch).toHaveBeenCalledTimes(1);
});
test.each(['human_review', 'git_conflict_remaining'])('green CI cannot erase a queued %s correction', async kind => {
  const active = await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: {
    'codingAutonomy.correction': { kind, head: HEAD, text: 'Synthetic requirement to preserve' } } });
  const count = control.observe.mock.calls.length;
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  expect(control.observe).toHaveBeenCalledTimes(count);
  const after = (await Task.findOne({ pipelineId: '0001' }).lean()).codingAutonomy;
  expect(after.state).toBe('correction'); expect(after.correction.kind).toBe(kind);
});
test.each(['stopped', 'closed', 'dispatching'])('CI rerun does not revive or rewrite a %s execution', async state => {
  const active = await pausedFailedCI();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.state': state } });
  const count = control.observe.mock.calls.length;
  observations.set(active.requestId, { ...PR, state: 'open', mergeable: 'clean',
    checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
  await observeNow();
  expect(control.observe).toHaveBeenCalledTimes(count + (['stopped', 'closed'].includes(state) ? 1 : 0));
  expect((await service.status()).tasks[0].state).toBe(state);
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test('review correction keeps the same card and PR with a new linked request and cumulative budgets', async () => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first, HEAD, undefined, 'uncertain');
  await service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic correction request' });
  await service.tick(); const next = await selected(); expect(next.requestId).not.toBe(first.requestId);
  const manifest = await service.workerManifest('0001', next.requestId);
  expect(manifest.parentRequestId).toBe(first.requestId); expect(manifest.pr.number).toBe(42);
  expect(manifest.remaining.workSeconds).toBe(14390); expect(manifest.remaining.modelCalls).toBe(127);
  expect(manifest.seenStates).toEqual(['d'.repeat(64)]);
  const durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.automationAttempts).toHaveLength(1); expect(durable.automationAttempts[0].finalState).toBe('review');
  expect(durable.codingAutonomy.manualInterventions[0].kind).toBe('review_feedback');
});
test('native model receipts charge cumulative budgets even when runner usage undercounts and stored totals are stale', async () => {
  await task(); await authorize('0001', { modelCalls: 3, modelSeconds: 60 }); await enable(); const first = await launch();
  const native = [
    { callId: '10000000-0000-4000-8000-000000000001', state: 'completed', startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:00:02Z' },
    { callId: '10000000-0000-4000-8000-000000000002', state: 'completed', startedAt: '2026-01-01T00:00:01Z', finishedAt: '2026-01-01T00:00:03Z' },
  ];
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.runs.0.modelReceipts': native } });
  expect((await service.status()).tasks[0].remaining).toMatchObject({ modelCalls: 1, modelSeconds: 57 });
  await complete(first, HEAD, { workSeconds: 10, testSeconds: 3, modelCalls: 0, modelSeconds: 0 }, 'uncertain');
  let durable = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(durable.codingAutonomy.runs[0].usage).toMatchObject({ modelCalls: 2, modelSeconds: 3 });
  expect(durable.codingAutonomy.spent).toMatchObject({ modelCalls: 2, modelSeconds: 3 });
  // Simulate durable state written before native usage was enforced, then restart/resume.
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.spent.modelCalls': 0,
    'codingAutonomy.spent.modelSeconds': 0, 'codingAutonomy.runs.0.usage.modelCalls': 0, 'codingAutonomy.runs.0.usage.modelSeconds': 0 } });
  await service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic correction after stale counters' });
  await service.tick(); const next = await selected(); const manifest = await service.workerManifest('0001', next.requestId);
  expect(manifest.remaining).toMatchObject({ modelCalls: 1, modelSeconds: 57 });
  const claimed = await claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: next.requestId });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { codingCapacity: { model: 'synthetic-model', admissionId: 'fixture', host: 'http://127.0.0.1:9' } } });
  const inference = require('../../src/services/pipelineCodingInferenceService');
  const headers = { 'x-agentx-coding-task': '0001', 'x-agentx-coding-request': next.requestId,
    'x-agentx-coding-lease': claimed.automationLease.leaseId, 'x-agentx-coding-call': '10000000-0000-4000-8000-000000000003' };
  const last = await inference.prepare(headers, 'synthetic-model'); await last.finish('completed');
  await expect(inference.prepare({ ...headers, 'x-agentx-coding-call': '10000000-0000-4000-8000-000000000004' }, 'synthetic-model'))
    .rejects.toMatchObject({ code: 'CODING_MODEL_BUDGET' });
});

test.each([
  [1000, 'CODING_MODEL_BUDGET'],
  [400, 'CODING_INFERENCE_COMPLETION_PENDING'],
])('an unknown call after %ims refuses exactly %s and preserves its native owner', async (elapsedMs, expectedCode) => {
  await task(); await authorize('0001', { modelSeconds: 1 }); await enable(); const active = await launch();
  const claimed = await claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: active.requestId });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { codingCapacity: { model: 'synthetic-model', admissionId: 'fixture', host: 'http://127.0.0.1:9' } } });
  const headers = { 'x-agentx-coding-task': '0001', 'x-agentx-coding-request': active.requestId,
    'x-agentx-coding-lease': claimed.automationLease.leaseId, 'x-agentx-coding-call': '10000000-0000-4000-8000-000000000001' };
  const inference = require('../../src/services/pipelineCodingInferenceService');
  const startedAt = Date.now();
  // Mongo checks out connections via nextTick; keep its IO and microtasks real.
  // Only the wall clock and timeout used for the model deadline need advancing.
  jest.useFakeTimers({ now: startedAt, doNotFake: ['nextTick', 'queueMicrotask',
    'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'performance', 'hrtime'] });
  try {
    const call = await inference.prepare(headers, 'synthetic-model', new AbortController().signal);
    expect(call.options.codingDeadlineAt).toBe(startedAt + 1000);
    expect(call.options.signal.aborted).toBe(false);
    jest.advanceTimersByTime(elapsedMs);
    expect(call.options.signal.aborted).toBe(elapsedMs === 1000);
    if (elapsedMs === 1000) expect(call.options.signal.reason.code).toBe('CODING_MODEL_BUDGET');

    await call.finish('unknown'); const durable = await Task.findOne({ pipelineId: '0001' }).lean();
    const run = durable.codingAutonomy.runs[0];
    expect(run.pendingInferences).toEqual([headers['x-agentx-coding-call']]);
    expect(run.modelReceipts).toHaveLength(1);
    expect(run.modelReceipts[0]).toMatchObject({ callId: headers['x-agentx-coding-call'], state: 'unknown' });
    expect(new Date(run.modelReceipts[0].finishedAt) - new Date(run.modelReceipts[0].startedAt)).toBe(elapsedMs);
    expect(run.modelReceipts[0].settlement).toBeUndefined();
    expect(durable.automationLease.leaseId).toBe(claimed.automationLease.leaseId);
    expect(durable.codingCapacity.admissionId).toBe('fixture');

    await expect(inference.prepare({ ...headers, 'x-agentx-coding-call': '10000000-0000-4000-8000-000000000002' }, 'synthetic-model'))
      .rejects.toMatchObject({ code: expectedCode });
    const refused = await Task.findOne({ pipelineId: '0001' }).lean();
    expect(refused.codingAutonomy.runs[0].modelReceipts).toEqual(run.modelReceipts);
    expect(refused.codingAutonomy.runs[0].pendingInferences).toEqual(run.pendingInferences);
    expect(refused.automationLease.leaseId).toBe(claimed.automationLease.leaseId);
    expect(refused.codingCapacity.admissionId).toBe('fixture');
  } finally {
    jest.useRealTimers();
  }
});
test('changed remote head becomes an explicit manual intervention and worker correction', async () => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  observations.set(first.requestId, { ...PR, head: 'f'.repeat(40), state: 'open', mergeable: 'clean', checks: [] });
  await service.tick(); const state = (await service.status()).tasks[0];
  expect(state.manualInterventions[0].kind).toBe('remote_branch_update');
  expect((await service.workerManifest('0001', (await selected()).requestId)).correction.kind).toBe('remote_head_changed');
});
test('resume limit and cumulative work exhaustion do not reset on requeue', async () => {
  await task(); await authorize('0001', { maxResumes: 0 }); await enable(); const first = await launch(); await complete(first);
  await service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic correction' }); await service.tick();
  expect((await service.status()).tasks[0].reason).toBe('resume_limit'); expect(await selected()).toBeNull();
});
test('cancel waiting is durable, does not signal another worker and prevents relaunch', async () => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  await service.stop('0001', first.requestId, { confirm: true }); await service.tick();
  expect(control.stop).not.toHaveBeenCalled(); expect(control.launch).toHaveBeenCalledTimes(1);
  expect((await service.status()).tasks[0].state).toBe('stopped');
});
test('active stop uses exact task/request and a lost stop reply fences all retries', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  control.stop.mockRejectedValue(Object.assign(new Error('Lost reply'), { code: 'CODING_DISPATCH_OUTCOME_UNKNOWN' }));
  await service.stop('0001', first.requestId, { confirm: true }); await service.tick();
  expect(control.stop).toHaveBeenCalledWith({ pipelineId: '0001', requestId: first.requestId, confirm: true });
  expect(control.launch).toHaveBeenCalledTimes(1); expect((await service.status()).tasks[0].authorized).toBe(false);
});
test('pause allows observation but prevents a new worker or correction', async () => {
  await task(); await authorize(); await enable(); const first = await launch(); await complete(first);
  await service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic correction' });
  const config = await service.settings(); await service.configure({ enabled: false, confirm: true, expectedRevision: config.revision });
  await service.tick(); expect(await selected()).toBeNull(); expect(control.launch).toHaveBeenCalledTimes(1);
});
test('lost native feedback response replays only saved verdict; no new worker', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  receipts.set(first.requestId, { ...first, phase: 'finished', progress: { pipelineId: first.pipelineId, requestId: first.requestId, phase: 'finished', result: 'review', coreRecorded: false } });
  await service.tick(); expect(control.reconcile).toHaveBeenCalledWith({ pipelineId: '0001', requestId: first.requestId });
  expect(control.launch).toHaveBeenCalledTimes(1); expect((await selected()).requestId).toBe(first.requestId);
});

test('lost publication outcome is reconciled without a replacement worker', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  receipts.set(first.requestId, { ...first, phase: 'unknown', progress: { pipelineId: first.pipelineId, requestId: first.requestId, phase: 'delivering', stage: 'publishing', coreRecorded: false } });
  await service.tick(); expect(control.reconcile).toHaveBeenCalledWith({ pipelineId: '0001', requestId: first.requestId });
  expect(control.launch).toHaveBeenCalledTimes(1); expect((await selected()).requestId).toBe(first.requestId);
});
test('late stop preserves actual published PR and records its refusal; no correction relaunch', async () => {
  await task(); await authorize(); await enable(); const first = await launch();
  control.stop.mockRejectedValue(Object.assign(new Error('Publication already started'), { code: 'CODING_DISPATCH_STOP_TOO_LATE' }));
  await expect(service.stop('0001', first.requestId, { confirm: true })).rejects.toThrow('already started');
  await complete(first); await service.tick(); const current = (await service.status()).tasks[0];
  expect(current.state).toBe('stopped'); expect(current.reason).toBe('stop_too_late_publication');
  expect(current.pr.number).toBe(42); expect(current.manualInterventions[0].kind).toBe('stop_refused_publication');
  expect(control.launch).toHaveBeenCalledTimes(1);
});
test('a second upstream conflict resumes only after the native lease is conclusively released', async () => {
  control.select = jest.fn(async () => ({ id: 'alien-local', harness: 'opencode' }));
  await task(); await authorize(); await enable(); const first = await launch();
  await Task.updateOne({ pipelineId: '0001' }, { $set: { status: 'blocked', automationAttemptCount: 1 } });
  receipts.set(first.requestId, { ...first, phase: 'finished', progress: { pipelineId: first.pipelineId, requestId: first.requestId, phase: 'finished', coreRecorded: true,
    result: 'blocked', stopReason: 'git_conflict_remaining', checkpoint: HEAD, usage: { workSeconds: 7 } } });
  await service.tick(); const second = await selected();
  expect(second.requestId).not.toBe(first.requestId);
  const manifest = await service.workerManifest('0001', second.requestId);
  expect(manifest.parentRequestId).toBe(first.requestId); expect(manifest.remaining.workSeconds).toBe(14393);
  expect(manifest.correction.kind).toBe('git_conflict_remaining');
  expect(control.select).toHaveBeenNthCalledWith(1, { profile: 'autonomous' });
  expect(control.select).toHaveBeenNthCalledWith(2, { profile: 'autonomous', executorId: 'alien-local' });
});


test('review feedback after cumulative CI exhaustion cannot spend another model turn', async () => {
  await task(); await authorize('0001', { ciSeconds: 10 }); await enable(); const first = await launch(); await complete(first);
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.ciStartedAt': new Date(Date.now() - 20000).toISOString() } });
  await service.recordReview('0001', { confirm: true, head: HEAD, text: 'Synthetic review after deadline' });
  await service.tick(); expect((await service.status()).tasks[0].reason).toBe('cumulative_ciSeconds');
  expect(control.launch).toHaveBeenCalledTimes(1); expect(await selected()).toBeNull();
});
test('stop of an unreceived selection retains its identity and releases the slot after host cancellation proof', async () => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); await service.tick();
  const first = await selected();
  control.stop.mockImplementationOnce(async input => receipts.set(input.requestId, { ...first, phase: 'finished', progress: {
    pipelineId: first.pipelineId, requestId: first.requestId, phase: 'finished', coreRecorded: true, preflight: true, result: 'blocked', stopReason: 'operator_stop', usage: {} } }));
  await service.stop('0001', first.requestId, { confirm: true }); await service.tick();
  expect(control.launch).not.toHaveBeenCalled(); expect((await selected()).pipelineId).toBe('0002');
  expect((await service.status()).tasks[0].state).toBe('stopped');
});

test('a task taken by another worker after selection cancels only the unreceived identity', async () => {
  await task(); await task('0002'); await authorize(); await authorize('0002'); await enable(); await service.tick();
  const first = await selected(); await Task.updateOne({ pipelineId: '0001' }, { $set: { status: 'in_progress', assignee: 'other-worker' } });
  control.stop.mockImplementationOnce(async () => receipts.set(first.requestId, { ...first, phase: 'finished', cancelledBeforeLaunch: true,
    progress: { pipelineId: first.pipelineId, requestId: first.requestId, phase: 'finished', coreRecorded: true, preflight: true, result: 'blocked', usage: {} } }));
  await service.tick(); await service.tick();
  expect(control.launch).not.toHaveBeenCalled(); expect((await selected()).pipelineId).toBe('0002');
  const original = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(original.assignee).toBe('other-worker'); expect(original.codingAutonomy.reason).toBe('task_owned_elsewhere');
});

test.each(['tests_failed', 'tests_unknown', 'hard_budget', 'operator_stop', 'regression_edits_missing', 'regression_requirement_unverified'])('only exact native unpublished test failure %s can select a bounded correction', async reason => {
  const requiredRegressionTests = ['integrations/coding/tests/test_source.py'];
  await task('0001', { automation: intent(['integrations/coding/source.py', ...requiredRegressionTests]) });
  await authorize('0001', undefined, { requiredRegressionTests });
  await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.correction': { kind: 'operator_continuation', text: 'Original reviewed guidance', by: 'operator' } } });
  await enable(); const active = await launch();
  const claimed = await claimEligibleTask(active.pipelineId, 'coding-team', new Date(), { automated: true, dispatchRequestId: active.requestId });
  const startedAt = new Date(Date.now() - 2000).toISOString(), finishedAt = new Date().toISOString();
  await Task.updateOne({ pipelineId: active.pipelineId }, { $set: { 'codingAutonomy.runs.0.modelReceipts': [{
    callId: '40000000-0000-4000-8000-000000000001', state: 'completed', startedAt, finishedAt }] } });
  const response = await request(app).post(`/api/pipeline/tasks/${active.pipelineId}/feedback`).send({
    by: 'coding-team', assignee: 'coding-team', leaseId: claimed.automationLease.leaseId,
    text: 'Independent verification failed (untrusted test output): synthetic assertion.', status: 'blocked',
    attemptEvidence: { schema: 'agentx.pipeline-automation-evidence/v1', verification: { status: 'failed' },
      changes: {}, usage: {}, failureCodes: [reason], source: 'coding-autonomous/v1',
      workerReceiptFingerprint: 'b'.repeat(64), routing: { status: 'verified', provider: 'ollama', effectiveModel: 'synthetic-model',
        requestCount: 1, sessionCallCount: 1, evidenceFingerprint: 'c'.repeat(64) } } });
  expect(response.status).toBe(200);
  receipts.set(active.requestId, { pipelineId: active.pipelineId, requestId: active.requestId, phase: 'finished',
    progress: terminalProgress(active, { result: 'blocked', stopReason: reason, pr: null,
      lastTest: { name: 'jest', outcome: 'failed' } }) });
  await service.tick(); const after = await Task.findOne({ pipelineId: active.pipelineId }).lean();
  expect(after.codingAutonomy.runs[0].finishedAt).toBeTruthy();
  expect(after.codingAutonomy.spent.modelCalls).toBe(1);
  expect(after.codingAutonomy.qualification.definition.requiredRegressionTests).toEqual(requiredRegressionTests);
  if (reason === 'tests_failed') {
    expect(after.codingAutonomy.runs).toHaveLength(2);
    expect(after.codingAutonomy.runs[1].parentRequestId).toBe(active.requestId);
    expect(after.codingAutonomy.correction).toEqual({ kind: 'local_tests', head: HEAD, text: 'Original reviewed guidance', by: 'operator' });
    expect((await service.workerManifest(active.pipelineId, after.codingAutonomy.runs[1].requestId))
      .qualification.requiredRegressionTests).toEqual(requiredRegressionTests);
  } else expect(after.codingAutonomy.runs).toHaveLength(1);
});


test('campaign retains a timely dispatch after its start deadline, while enforcing end and host', async () => {
  const value = { codingAutonomy: { queueRequestId: QUEUE } };
  const base = await queue.get(QUEUE);
  base.startBefore = new Date(Date.now() - 1000).toISOString();
  queue.get.mockResolvedValue(base);
  await expect(service.campaign(value, base.hosts[0])).resolves.toMatchObject({ dispatchId: QUEUE });
  await expect(service.campaign(value, 'http://outside:11434')).rejects.toMatchObject({ code: 'CODING_AUTONOMY_QUEUE_WAIT' });
  queue.get.mockResolvedValue({ ...base, dispatchedAt: base.startBefore });
  await expect(service.campaign(value)).rejects.toMatchObject({ code: 'CODING_AUTONOMY_QUEUE_WAIT' });
  queue.get.mockResolvedValue({ ...base, reservation: { ...base.reservation, end: base.startBefore } });
  await expect(service.campaign(value)).rejects.toMatchObject({ code: 'CODING_AUTONOMY_QUEUE_WAIT' });
});

test.each([0, 1])('one local-test correction cannot take a reserved attempt (%i reserved)', async reviewResumes => {
  await task();
  await authorize('0001', { maxResumes: 1, reviewResumes, workSeconds: 100, testSeconds: 50, modelSeconds: 60, modelCalls: 6 });
  await enable();
  async function failFocused(active) {
    const claimed = await claimEligibleTask(active.pipelineId, 'coding-team', new Date(),
      { automated: true, dispatchRequestId: active.requestId });
    const value = await Task.findOne({ pipelineId: active.pipelineId }).lean();
    const runs = value.codingAutonomy.runs.map(run => run.requestId === active.requestId ? { ...run,
      modelReceipts: [{ callId: active.requestId, state: 'completed',
        startedAt: new Date(Date.now() - 2000).toISOString(), finishedAt: new Date().toISOString() }] } : run);
    await Task.updateOne({ pipelineId: active.pipelineId }, { $set: { 'codingAutonomy.runs': runs } });
    const response = await request(app).post(`/api/pipeline/tasks/${active.pipelineId}/feedback`).send({
      by: 'coding-team', assignee: 'coding-team', leaseId: claimed.automationLease.leaseId,
      text: 'Focused test rejected the candidate; private receipt retained.', status: 'blocked',
      attemptEvidence: { schema: 'agentx.pipeline-automation-evidence/v1', verification: { status: 'failed' },
        changes: {}, usage: {}, failureCodes: ['tests_failed'], source: 'coding-autonomous/v1',
        workerReceiptFingerprint: 'b'.repeat(64), routing: { status: 'verified', provider: 'ollama', effectiveModel: 'synthetic-model',
          requestCount: 1, sessionCallCount: 1, evidenceFingerprint: 'c'.repeat(64) } } });
    expect(response.status).toBe(200);
    receipts.set(active.requestId, { pipelineId: active.pipelineId, requestId: active.requestId, phase: 'finished',
      progress: terminalProgress(active, { result: 'blocked', stopReason: 'tests_failed', pr: null,
        lastTest: { name: 'unittest', outcome: 'failed' } }) });
    await service.tick();
  }
  const first = await launch();
  await failFocused(first);
  const second = await selected();
  expect(second.requestId).not.toBe(first.requestId);
  await service.tick();
  const manifest = await service.workerManifest('0001', second.requestId);
  expect(manifest.parentRequestId).toBe(first.requestId);
  expect(manifest.remaining).toMatchObject({ workSeconds: 90, testSeconds: 47, modelSeconds: 56, modelCalls: 5 });
  await failFocused(second);
  await service.tick();
  const final = await Task.findOne({ pipelineId: '0001' }).lean();
  expect(final.codingAutonomy.runs).toHaveLength(2);
  expect(policy.reviewBudget(final)).toEqual({ reserved: reviewResumes, remaining: reviewResumes, regularRemaining: 0 });
  expect(final.codingAutonomy.spent).toMatchObject({ workSeconds: 20, testSeconds: 6, modelSeconds: 8, modelCalls: 2 });
  expect(final.codingAutonomy.reason).toBe('resume_limit');
  expect(await selected()).toBeNull();
  expect(control.launch).toHaveBeenCalledTimes(2);
});

describe('Codex review of a published Hermes task', () => {
  const api = express().use(express.json()).use('/api/pipeline', require('../../routes/pipeline-coding-autonomy'));
  const post = body => request(api).post('/api/pipeline/coding-autonomy/tasks/0001/codex-review').send(body);
  const finding = { path: 'integrations/coding/source.py', line: 12, comment: 'Handle empty input.' };
  const published = async (sharing = false, limits) => {
    const campaign = await queue.get(QUEUE);
    campaign.id = QUEUE; campaign.source.taskId = '0001';
    control.select = jest.fn(async () => ({ id: 'local', harness: 'hermes' }));
    await task();
    await authorize('0001', limits, {}, { shareAcceptanceCriteria: sharing });
    await enable();
    const first = await launch(); await complete(first);
    observations.set(first.requestId, { ...PR, state: 'open', merged: false, mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
    await service.tick();
    return { first, campaign, observation: observations.get(first.requestId) };
  };
  function submit(campaign, decision = { verdict: 'request_changes', findings: [finding] }, digest, head = HEAD) {
    const requestId = require('node:crypto').randomUUID();
    const dispatchId = require('node:crypto').randomUUID();
    const actor = 'test', receiptRef = 'private-reference';
    const manifest = { schema: 'agentx.codex-review/v1', format: 'pipeline-v1', repository: PR.repository,
      head, pullRequest: PR.number, chat: 'operator-session',
      ...(digest && { campaign: QUEUE, criteriaSha256: digest }) };
    const evidence = { requestId, threadId: 'thread', turnId: head === HEAD ? 'turn' : head, state: 'completed',
      head, pullRequest: PR.number, review: JSON.stringify(decision), ...(digest && { criteriaSha256: digest }) };
    const receipt = JSON.stringify({ contract: 'agentx.operator-heavy-work/v1', queueRequestId: requestId,
      dispatchId, actor, receiptRef, runtimeReleased: true, state: 'completed', evidence }) + '\n';
    const receiptSha256 = require('node:crypto').createHash('sha256').update(receipt).digest('hex');
    const job = { id: requestId, state: 'completed', dispatchId, kind: 'diagnostic', executor: { mode: 'operator', receiptRef },
      source: { type: 'coding', taskId: '0001', ref: JSON.stringify(manifest) },
      releaseReceipt: { actor, authority: 'operator-attestation', operationId: dispatchId, state: 'completed',
        confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED', receiptSha256, receiptRef } };
    queue.get.mockImplementation(async id => id === requestId ? job : campaign);
    return { body: { confirm: true, requestId, receipt }, job };
  }

  test('a new authorization adds the reserve to the native ceiling, leaving ordinary limits intact', async () => {
    await task('0001', { automation: undefined });
    const data = await authorize('0001', { maxResumes: 2, reviewResumes: 2 }, {}, {
      scope: [finding.path], verificationProfile: 'agentx-dispatcher-tests/v1', lowRisk: true });
    expect(data).toMatchObject({ nativeAttemptLimit: 5, limits: { maxResumes: 2, reviewResumes: 2 },
      totalLimits: { maxResumes: 4 }, remaining: { maxResumes: 4 },
      reviewBudget: { reserved: 2, remaining: 2, regularRemaining: 2 } });
    await expect(claimEligibleTask('0001', 'coding-team', new Date(), { automated: true }))
      .rejects.toMatchObject({ code: 'CODING_DISPATCH_REQUIRED' });
    await enable(); const active = await launch();
    await expect(claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: QUEUE }))
      .rejects.toMatchObject({ code: 'CODING_DISPATCH_REQUIRED' });
    queue.get.mockResolvedValueOnce({ state: 'completed' });
    await expect(claimEligibleTask('0001', 'coding-team', new Date(), { automated: true, dispatchRequestId: active.requestId }))
      .rejects.toMatchObject({ code: 'CODING_AUTONOMY_QUEUE_WAIT' });
    expect((await service.status()).tasks[0].nativeAttemptCount).toBe(0);
  });

  test('the reserve requires explicit native room and bounded integers', async () => {
    await task();
    for (const reviewResumes of [-1, 3, 1.5, null, '1', true])
      await expect(authorize('0001', { reviewResumes })).rejects.toMatchObject({ code: 'CODING_AUTONOMY_INVALID' });
    await expect(authorize('0001', { maxResumes: 2, reviewResumes: 1 })).rejects.toThrow('native attempt limit');
    expect((await service.status()).tasks).toEqual([]);
  });

  test('failed checks cannot use the reserve; a successful rerun still allows review', async () => {
    const first = await pausedFailedCI({ maxResumes: 0, reviewResumes: 1 });
    await enable(); await service.tick();
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'blocked', reason: 'resume_limit',
      reviewBudget: { reserved: 1, remaining: 1, regularRemaining: 0 } });
    observations.set(first.requestId, { ...PR, state: 'open', merged: false, mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head: HEAD, state: 'success' })) });
    await observeNow();
    expect((await service.status()).tasks[0].state).toBe('ready_for_review');
    expect(control.launch).toHaveBeenCalledTimes(1);
  });

  test('two distinct accepted verdicts alone spend two reserved attempts after ordinary exhaustion', async () => {
    const { campaign } = await published(true, { maxResumes: 0, reviewResumes: 2 });
    let parent = HEAD;
    const sha = (await service.status()).tasks[0].codexCriteriaSha256;
    for (const [index, head] of ['b'.repeat(40), 'c'.repeat(40)].entries()) {
      await expect(service.recordReview('0001', { confirm: true, head: parent, text: 'Human change' }))
        .rejects.toThrow('reserved');
      const { body } = submit(campaign, undefined, sha, parent);
      await post(body).expect(200);
      await post(body).expect(200);
      expect((await service.status()).tasks[0].reviewBudget.remaining).toBe(2 - index);
      await service.tick();
      const child = await selected();
      const state = (await service.status()).tasks[0];
      expect(state.runs.at(-1)).toMatchObject({ requestId: child.requestId, reservedReviewRequestId: body.requestId,
        parentRequestId: state.runs.at(-2).requestId, executorId: 'local', harness: 'hermes' });
      expect(state.reviewBudget).toEqual({ reserved: 2, remaining: 1 - index, regularRemaining: 0 });
      await post(body).expect(200);
      await service.tick();
      observations.set(child.requestId, { ...PR, head, state: 'open', merged: false, mergeable: 'clean',
        checks: policy.CHECKS.map(name => ({ name, head, state: 'success' })) });
      await complete(child, head);
      parent = head;
    }
    await post(submit(campaign, undefined, sha, parent).body).expect(409);
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'ready_for_review', nativeAttemptCount: 3,
      remaining: { maxResumes: 0 }, reviewBudget: { remaining: 0, regularRemaining: 0 } });
    expect(control.launch).toHaveBeenCalledTimes(3);
  });

  test('review corrections use the reserve first, leaving ordinary CI retries available', async () => {
    const { campaign } = await published(false, { maxResumes: 1, reviewResumes: 1 });
    await post(submit(campaign).body).expect(200);
    const next = await launch();
    const head = 'b'.repeat(40);
    observations.set(next.requestId, { ...PR, head, state: 'open', merged: false, mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head, state: 'failure' })) });
    await complete(next, head);
    const state = (await service.status()).tasks[0];
    expect(state.runs).toHaveLength(3);
    expect(state.runs.at(-1).reservedReviewRequestId).toBeUndefined();
    expect(state.reviewBudget).toEqual({ reserved: 1, remaining: 0, regularRemaining: 0 });
    expect((await service.workerManifest('0001', state.runs.at(-1).requestId)).correction.kind).toBe('failure');
  });

  test.each(['owner', 'verdict', 'ordinary'])('rechecks %s while queued without spending a reserve', async mode => {
    const { campaign } = await published(false, { maxResumes: 0, reviewResumes: 1 });
    await post(submit(campaign).body).expect(200);
    control.select.mockRejectedValueOnce(new Error('Temporarily busy'));
    await service.tick();
    expect((await service.status()).tasks[0].state).toBe('queued');
    if (mode === 'owner') control.select.mockResolvedValueOnce({ id: 'other', harness: 'hermes' });
    if (mode === 'verdict') await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.codexReviews': [] } });
    if (mode === 'ordinary') await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.correction.kind': 'conflict' } });
    await service.tick();
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'blocked', reviewBudget: { remaining: 1 } });
    expect(await selected()).toBeNull();
    expect(control.launch).toHaveBeenCalledTimes(1);
  });

  const readCriteria = id => request(api).get('/api/pipeline/coding-autonomy/tasks/0001/codex-criteria').query({ requestId: id });
  test('only a live linked review gets the exact approved public criteria and file scope', async () => {
    const { campaign } = await published(true);
    const expected = { acceptanceCriteria: ['The fixture behavior passes independent checks.'], scope: [finding.path] };
    const digest = policy.digest(expected);
    expect((await service.status()).tasks[0].codexCriteriaSha256).toBe(digest);
    const { job, body } = submit(campaign, undefined, digest);
    await readCriteria(job.id).expect(409);
    job.state = 'dispatching';
    expect((await readCriteria(job.id).expect(200)).body.data).toEqual({ ...expected, sha256: digest });
    job.source.taskId = '0002';
    await readCriteria(job.id).expect(409);
    job.source.taskId = '0001';
    job.state = 'completed';
    expect((await post(body).expect(200)).body.data.codexReviews[0].criteriaSha256).toBe(digest);
  });
  test('an ordinary publication does not share its acceptance criteria', async () => {
    const { campaign } = await published();
    const { job } = submit(campaign);
    job.state = 'dispatching';
    await readCriteria(job.id).expect(409);
  });
  test.each(['legacy', 'manifest', 'campaign', 'receipt', 'qualification'])('rejects %s when review criteria differ', async kind => {
    const { campaign } = await published(true);
    const sha = (await service.status()).tasks[0].codexCriteriaSha256;
    const { job, body } = submit(campaign, undefined, kind === 'legacy' ? null : sha);
    const manifest = JSON.parse(job.source.ref);
    if (kind === 'manifest') manifest.criteriaSha256 = 'a'.repeat(64);
    if (kind === 'campaign') manifest.campaign = job.id;
    job.source.ref = JSON.stringify(manifest);
    if (kind === 'receipt') {
      body.receipt = body.receipt.replace(sha, 'a'.repeat(64));
      job.releaseReceipt.receiptSha256 = require('node:crypto').createHash('sha256').update(body.receipt).digest('hex');
    }
    if (kind === 'qualification') await Task.updateOne({ pipelineId: '0001' },
      { $set: { 'codingAutonomy.qualification.definition.acceptanceCriteria': ['Different criteria'] } });
    await post(body).expect(409);
    expect((await service.status()).tasks[0].codexReviews).toEqual([]);
  });

  test('one exact receipt queues one linked correction and the revised head needs an independent verdict', async () => {
    const { first, campaign } = await published();
    const { body } = submit(campaign);
    const { data } = (await post(body).expect(200)).body;
    expect(data.state).toBe('correction');
    expect(data.codexReviews).toEqual([expect.objectContaining({ requestId: body.requestId, codingRequestId: first.requestId,
      threadId: 'thread', turnId: 'turn', head: HEAD, verdict: 'request_changes', findingCount: 1 })]);
    expect(JSON.stringify(data)).not.toContain(finding.comment);
    await service.tick();
    const next = await selected();
    const manifest = await service.workerManifest('0001', next.requestId);
    expect(manifest).toMatchObject({ parentRequestId: first.requestId, pr: PR, queueRequestId: QUEUE,
      correction: { kind: 'codex_review', head: HEAD, by: 'codex', text: expect.stringContaining(finding.comment) },
      remaining: { modelCalls: 127, workSeconds: 14390 } });
    expect((await post(body).expect(200)).body.data.codexReviews).toHaveLength(1);
    expect(await selected()).toEqual(next);
    await service.tick();
    const updated = 'b'.repeat(40);
    observations.set(next.requestId, { ...PR, head: updated, state: 'open', merged: false, mergeable: 'clean',
      checks: policy.CHECKS.map(name => ({ name, head: updated, state: 'success' })) });
    await complete(next, updated);
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'ready_for_review', pr: { head: updated, number: PR.number },
      codexReviews: [{ head: HEAD }], taskStatus: 'review' });
    expect(await selected()).toBeNull();
  });
  test('expired campaign preserves review status and prevents correction dispatch', async () => {
    const { campaign } = await published();
    await post(submit(campaign).body).expect(200);
    campaign.state = 'completed';
    await service.tick();
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'correction', taskStatus: 'review' });
    expect(await selected()).toBeNull();
  });
  test.each(['approve', 'needs_human'])('%s records an advisory even with no resumes left', async verdict => {
    const { campaign } = await published();
    await Task.updateOne({ pipelineId: '0001' }, { $set: { 'codingAutonomy.limits.maxResumes': 0 } });
    const { body } = submit(campaign, { verdict, findings: [] });
    await post(body).expect(200);
    await post(submit(campaign, { verdict, findings: [] }).body).expect(409);
    await service.tick();
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'ready_for_review', taskStatus: 'review',
      codexReviews: [{ verdict, head: HEAD, findingCount: 0 }] });
    expect(await selected()).toBeNull();
  });
  test.each(['bytes', 'manifest', 'release', 'task', 'closed', 'changed', 'pending', 'campaign', 'mutated',
    'resumes', 'native', 'calls', 'scope', 'extra', 'empty', 'paused'])('refuses %s without requeueing', async kind => {
    const { campaign, observation } = await published();
    const decision = { verdict: 'request_changes', findings: [{ ...finding }] };
    if (kind === 'scope') decision.findings[0].path = 'README.md';
    if (kind === 'extra') decision.findings[0].command = 'unauthorized';
    if (kind === 'empty') decision.findings = [];
    const { body, job } = submit(campaign, decision);
    if (kind === 'bytes') body.receipt = body.receipt.trimEnd();
    if (kind === 'manifest') job.source.ref = job.source.ref.replace('pipeline-v1', 'other-format');
    if (kind === 'release') job.releaseReceipt.operationId = QUEUE;
    if (kind === 'task') job.source.taskId = '0002';
    if (kind === 'closed') observation.state = 'closed';
    if (kind === 'changed') observation.head = 'b'.repeat(40);
    if (kind === 'pending') observation.checks[0].state = 'pending';
    if (kind === 'campaign') campaign.state = 'completed';
    if (kind === 'paused') await service.configure({ confirm: true, enabled: false, expectedRevision: (await service.settings()).revision });
    if (kind === 'mutated') control.observe.mockImplementationOnce(async () => {
      await Task.updateOne({ pipelineId: '0001' }, { $inc: { 'codingAutonomy.revision': 1 } });
      return observation;
    });
    const fields = { resumes: 'codingAutonomy.limits.maxResumes', native: 'automationAttemptCount', calls: 'codingAutonomy.spent.modelCalls' };
    if (fields[kind]) await Task.updateOne({ pipelineId: '0001' }, { $set: { [fields[kind]]: kind === 'resumes' ? 0 : 128 } });
    await post(body).expect(409);
    expect((await service.status()).tasks[0]).toMatchObject({ state: 'ready_for_review', taskStatus: 'review', codexReviews: [] });
    expect(await selected()).toBeNull();
  });
});
