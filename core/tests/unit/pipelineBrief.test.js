'use strict';
const { randomUUID } = require('node:crypto');
const Task = require('../../models/PipelineTask');
const Alert = require('../../models/Alert');
const Settings = require('../../models/PipelineCodingAutonomy');
const service = require('../../src/services/pipelineCodingAutonomyService');
const brief = require('../../src/services/pipelineBrief');
const operator = require('../../src/services/pipelineBriefOperator');
const { handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
const planner = require('../../src/services/pipelineBriefPlanning');
const queue = require('../../src/services/heavyWorkQueueService');
const express = require('express');
const request = require('supertest');
const app = express().use(express.json()).use('/api/pipeline', require('../../routes/pipeline-coding-autonomy'));
const root = '/api/pipeline/coding-autonomy/briefs/operator';
const executor = { id: 'worker', enabled: true, acceptNewWork: true, profiles: ['autonomous'], harness: 'hermes' };
const scope = ['integrations/coding/example.py', 'integrations/coding/tests/test_example.py'];
const plan = { text: 'Inspect and correct the reported deadline.', steps: ['Add regression', 'Correct the implementation'],
  scope, verificationProfile: 'agentx-dispatcher-tests/v1', qualification: {
    acceptanceCriteria: ['Stop on expiry'], requiredCapabilities: ['source_read', 'source_write', 'cpu_tests'],
    requiredRegressionTests: [scope[1]], estimate: { workSeconds: 200, modelCalls: 8 } } };
const capture = () => ({ action: 'capture', requestId: randomUUID(), title: 'Honor deadline', objective: 'Stop the worker on expiry.' });
async function rpc(args) {
  return (await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'pipeline_brief', arguments: args } })).result;
}
const propose = (id, revision = 0) => brief.operate({ action: 'propose', pipelineId: id, expectedRevision: revision, plan });
const go = ({ pipelineId, reviewKey }) => ({ action: 'go', pipelineId, reviewKey, confirm: true, publicLowRisk: true, shareAcceptanceCriteria: true });
async function ready() {
  const c = await brief.operate(capture());
  return propose(c.pipelineId);
}
function jobFor(r) {
  const a = r.approval;
  const now = new Date().toISOString();
  return { id: randomUUID(), key: 'brief-' + a.approvalId, state: 'dispatching', kind: 'other', dispatchId: randomUUID(),
    dispatchedAt: now, notBefore: a.notBefore, startBefore: a.expiresAt, estimatedMinutes: a.minutes,
    source: { type: 'coding', ref: 'session', taskId: r.pipelineId }, executor: { mode: 'operator' },
    reservation: { start: now, end: new Date(Date.now() + 100000).toISOString() } };
}
function params(r, job) {
  return { approvalId: r.approval.approvalId, queueRequestId: job.id, dispatchId: job.dispatchId };
}
beforeAll(async () => { await Task.createIndexes(); });
beforeEach(async () => {
  await Promise.all([Task.deleteMany({}), Alert.deleteMany({}), Settings.deleteMany({})]);
  service.configureControl({ registeredExecutors: () => [executor], executor: () => executor });
  await service.settings();
  await Settings.updateOne({ _id: 'coding-autonomy' }, { $set: { enabled: true } });
});
afterEach(() => jest.restoreAllMocks());

test('the two personal doors share the same proposal, duplicate protection and native plan', async () => {
  const args = capture();
  const first = await rpc(args);
  expect(first.structuredContent).toMatchObject({ created: true, intake: 'proposed', status: 'queued', stage: 'proposal' });
  const id = first.structuredContent.pipelineId;
  expect((await rpc(args)).structuredContent).toMatchObject({ pipelineId: id, replayed: true });
  expect((await rpc({ ...capture(), title: 'Different summary' })).structuredContent).toMatchObject({ pipelineId: id, duplicate: true });
  expect((await rpc({ ...capture(), objective: 'Different task' })).structuredContent.stage).toBe('possible_duplicates');
  expect((await rpc({ ...args, objective: 'Changed' })).isError).toBe(true);
  expect(await Task.countDocuments()).toBe(1);
  const result = await propose(id);
  expect(result.stage).toBe('review_plan');
  expect((await rpc({ action: 'read', pipelineId: id })).structuredContent.reviewKey).toEqual(result.reviewKey);
  expect((await rpc({ action: 'list' })).structuredContent.tasks).toHaveLength(1);
  expect((await rpc({ action: 'go', pipelineId: id })).isError).toBe(true);
  expect((await operator.discover()).jobs).toHaveLength(0);
  expect((await brief.load(id)).codingAutonomy).toBeUndefined();
});
test('simultaneous captures with different request IDs make one real card', async () => {
  const rows = await Promise.all([brief.operate(capture()), brief.operate(capture())]);
  expect(await Task.countDocuments()).toBe(1);
  expect(rows[0].pipelineId).toBe(rows[1].pipelineId);
});
test('cloud sends only the chosen brief and exact proposed plan after consent, review never authorizes', async () => {
  const r = await ready();
  const consult = jest.spyOn(planner, 'consult').mockResolvedValue({ state: 'completed', answer: 'Check timing.' });
  const input = { action: 'consult', pipelineId: r.pipelineId, requestId: randomUUID(), mode: 'cloud_review',
    reviewKey: r.reviewKey, brief: 'Public review' };
  await expect(brief.operate(input)).rejects.toThrow();
  await expect(brief.operate({ ...input, cloudConsent: true, reviewKey: randomUUID() })).rejects.toThrow();
  expect(consult).not.toHaveBeenCalled();
  const out = await brief.operate({ ...input, cloudConsent: true });
  expect(consult.mock.calls[0][0].question).not.toContain(r.objective);
  expect(out.consultation.answer).toBe('Check timing.');
  await brief.operate({ action: 'poll', pipelineId: r.pipelineId });
  expect(consult).toHaveBeenCalledTimes(1);
  expect(out.approval).toBeUndefined();
});
test('stale go cannot endorse another version or another task, nor can repeated go start twice', async () => {
  const a = await ready();
  const b = await propose(a.pipelineId, 1);
  await expect(brief.operate(go(a))).rejects.toThrow();
  await expect(brief.operate({ ...go(b), publicLowRisk: false })).rejects.toThrow();
  const approved = await brief.operate(go(b));
  expect(approved.intake).toBe('accepted');
  expect(approved.decision).toBe('approved');
  expect(approved.stage).toBe('awaiting_queue');
  expect((await brief.operate(go(b))).approval).toEqual(approved.approval);
  const list = await request(app).get(root).expect(200);
  expect(list.body.data.jobs).toHaveLength(1);
  expect(JSON.stringify(list.body)).not.toContain(b.title);
  expect((await brief.load(a.pipelineId)).codingAutonomy).toBeUndefined();
});
test.each(['cancel', 'drift'])('%s before bind is terminal without native launch', async mode => {
  const r = await brief.operate(go(await ready()));
  const job = jobFor(r);
  jest.spyOn(queue, 'get').mockResolvedValue(job);
  if (mode === 'cancel') await brief.operate({ action: mode, pipelineId: r.pipelineId, reviewKey: r.reviewKey, confirm: true });
  else await Task.updateOne({ pipelineId: r.pipelineId }, { $set: { spec: 'New unexpected scope' } });
  expect((await operator.authorize(r.pipelineId, params(r, job))).authorized).toBe(false);
  expect((await brief.load(r.pipelineId)).codingAutonomy).toBeUndefined();
});
test('operator recovers authorization, requires terminal head evidence, and reports exactly once', async () => {
  const r = await brief.operate({ ...go(await ready()), notifyTelegram: true });
  const job = jobFor(r);
  const id = r.pipelineId;
  const args = params(r, job);
  jest.spyOn(queue, 'get').mockResolvedValue(job);
  await expect(operator.authorize(id, { ...args, dispatchId: randomUUID() })).rejects.toThrow();
  expect((await operator.authorize(id, args)).authorized).toBe(true);
  expect((await operator.authorize(id, args)).authorized).toBe(true);
  await expect(operator.finish(id, args)).rejects.toThrow();
  const state = (await brief.load(id)).codingAutonomy;
  expect(state.queueRequestId).toBe(job.id);
  const context = await require('../../src/services/planningWorkerContextService').safePlanningWorkerContext(await brief.load(id));
  expect(context.text).toContain(plan.text);
  expect(context.text).toContain(plan.steps[0]);
  expect(state.codexCriteriaSha256).toHaveLength(64);
  expect(state.limits.reviewResumes).toBe(2);
  expect(state.qualification.definition.acceptanceCriteria).toEqual(plan.qualification.acceptanceCriteria);
  job.state = 'completed';
  job.releaseReceipt = { operationId: job.dispatchId, authority: 'operator-attestation', state: job.state,
    confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED' };
  await expect(operator.finish(id, args)).rejects.toThrow();
  const rid = randomUUID();
  await Task.updateOne({ pipelineId: id }, { $set: { codingAutonomy: { ...state, state: 'ready_for_review',
    runs: [{ requestId: rid, finishedAt: new Date() }], pr: { url: 'https://example.invalid/pull/1', head: 'abc', number: 1 },
    delivery: { headMatches: true, ci: 'success' }, codexReviews: [{ head: 'abc', codingRequestId: rid, pullRequest: 1, verdict: 'approve' }] } } });
  const result = await operator.finish(id, args);
  expect(result.ownerMessage).toContain('https://example.invalid/pull/1');
  expect(await operator.finish(id, args)).toEqual(result);
  expect((await Alert.findOne({ ruleId: 'pipeline_brief' })).channels).toEqual([]);
  expect(await Alert.countDocuments({ ruleId: 'pipeline_brief' })).toBe(1);
  expect((await operator.discover()).jobs).toHaveLength(0);
});

test('installed coverage search returns names and test profiles without source text', async () => {
  const result = await rpc({ action: 'paths', query: 'coding runtime' });
  expect(result.structuredContent.paths).toContainEqual({ path: 'integrations/coding/tests/test_coding_runtime.py',
    profile: 'agentx-dispatcher-tests/v1' });
});

test('an unavailable planner can be replaced after a confirmed refusal', async () => {
  const { pipelineId } = await brief.operate(capture());
  jest.spyOn(planner, 'consult').mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'CONSULTATION_MEMBER_UNAVAILABLE' }))
    .mockResolvedValueOnce({ state: 'completed', answer: 'More details?' });
  const input = { action: 'consult', pipelineId, requestId: randomUUID() };
  expect((await brief.operate(input)).consultation.state).toBe('failed');
  expect((await brief.operate({ ...input, requestId: randomUUID() })).consultation.state).toBe('completed');
});
