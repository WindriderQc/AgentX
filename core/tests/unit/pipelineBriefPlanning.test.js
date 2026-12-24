'use strict';
const { randomUUID } = require('node:crypto');
const { PLAN_SCHEMA, prepare, normalizePlan, consult } = require('../../src/services/pipelineBriefPlanning');
const native = require('../../src/services/agentConsultationService');
const bus = require('../../src/services/mcpSkillBus');

const testPath = 'integrations/coding/tests/test_sample.py';
const sample = () => ({
  text: ' Keep the file format unchanged. ',
  steps: [' Read the sample ', 'Compare two fixtures.'],
  scope: [testPath, 'integrations/coding/sample.py'],
  verificationProfile: 'agentx-dispatcher-tests/v1',
  qualification: {
    acceptanceCriteria: [' Report empty inputs. '],
    requiredCapabilities: ['source_write', 'source_read', 'cpu_tests'],
    requiredRegressionTests: [testPath], estimate: { workSeconds: 120, modelCalls: 6 },
  },
});

test('normalizes a proposal with the native plan and qualification contracts', () => {
  const raw = sample();
  const plan = normalizePlan(raw);
  expect(plan).toEqual({
    ...raw, text: raw.text.trim(), steps: raw.steps.map(s => s.trim()), scope: [...raw.scope].sort(),
    qualification: {
      ...raw.qualification, acceptanceCriteria: ['Report empty inputs.'], requiredCapabilities: ['cpu_tests', 'source_read', 'source_write'],
    },
  });
  expect(raw).toEqual(sample());
  expect(normalizePlan(plan)).toEqual(plan);
  expect(PLAN_SCHEMA.additionalProperties).toBe(false);
});

test.each([
  ['budget', { limits: { workSeconds: 300 } }],
  ['decision', { approved: true }],
  ['blank step', { steps: [' '] }],
  ['equivalent steps', { steps: ['one', ' one '] }],
  ['equivalent criteria', { qualification: { ...sample().qualification, acceptanceCriteria: ['one', ' one '] } }],
  ['ambiguous verification profile', { verificationProfile: '__proto__' }],
  ['unsupported profile', { verificationProfile: 'unverified' }],
  ['duplicate file', { scope: [testPath, testPath] }],
  ['outside scope', { scope: ['integrations/coding/sample.py'] }],
  ['uncovered source', { scope: ['core/src/uncovered.js', testPath] }],
  ['path traversal', { scope: ['integrations/coding/../example.py', testPath] }],
  ['ambiguous path', { scope: ['integrations/coding/**', testPath] }],
  ['nested action', { qualification: { ...sample().qualification, execute: true } }],
  ['unsupported capability', { qualification: { ...sample().qualification, requiredCapabilities: ['deployment'] } }],
  ['missing regression', { qualification: { ...sample().qualification, requiredRegressionTests: [] } }],
  ['non-numeric estimate', { qualification: { ...sample().qualification, estimate: { modelCalls: '6', workSeconds: 10 } } }],
  ['unbounded estimate', { qualification: { ...sample().qualification, estimate: { modelCalls: 999, workSeconds: 10 } } }],
])('rejects %s before a plan is recorded', (_, change) => {
  expect(() => normalizePlan({ ...sample(), ...change })).toThrow();
});

const routes = {
  leadx: { profile: 'leadx', access: 'read', url: 'http://lead.invalid', token: 'synthetic-lead' },
  cloudx: { profile: 'cloudx', url: 'http://cloud.invalid', token: 'synthetic-cloud' },
};
const brief = 'Compare empty sample files in the offline runner.';
const original = process.env.AGENTX_TEAM_HERMES_JSON;
let requestId, request, status, operate, gate;
beforeEach(() => {
  requestId = randomUUID();
  request = { action: 'request', requestId };
  status = { action: 'status', requestId };
  process.env.AGENTX_TEAM_HERMES_JSON = JSON.stringify(routes);
  operate = jest.spyOn(native, 'operate');
  gate = jest.spyOn(bus, 'callTool').mockResolvedValue({ structuredContent: { escalation: { cloud_allowed: true } } });
});
afterEach(() => {
  jest.restoreAllMocks();
  if (original === undefined) delete process.env.AGENTX_TEAM_HERMES_JSON;
  else process.env.AGENTX_TEAM_HERMES_JSON = original;
});
const receipt = (member = 'leadx', answer = JSON.stringify(sample())) => ({
  requestId, authority: 'agentx.core', runtime: 'hermes', member, state: 'completed', runId: 'run_abc', answer,
  evidence: { authority: 'hermes/' + member, runId: 'run_abc' },
});

test('local planner polls the original read-only consultation and normalizes fenced JSON', async () => {
  const p = prepare({ brief });
  operate.mockResolvedValueOnce({ ...receipt(), state: 'dispatching' })
    .mockResolvedValueOnce(receipt('leadx', '```json\n' + JSON.stringify(sample()) + '\n```'));
  const started = await consult(p, request);
  expect(started.state).toBe('dispatching');
  expect(started).not.toHaveProperty('plan');
  expect(await consult(p, status)).toMatchObject({ state: 'completed', plan: normalizePlan(sample()), requestId, member: 'leadx' });
  expect(operate.mock.calls).toEqual([[{ ...request, member: 'leadx', question: p.question }], [status]]);
  expect(gate).not.toHaveBeenCalled();
});

test.each(['cloud_review', 'cloud_plan'])('%s requires explicit sharing and the live native budget gate', async mode => {
  const payload = { mode, brief, ...(mode === 'cloud_review' && { plan: sample() }) };
  expect(() => prepare(payload)).toThrow(/Confirm sharing/);
  const p = prepare({ ...payload, cloudConsent: true, privateTask: 'private-only-context' });
  expect(p.question).not.toContain('private-only-context');
  expect(p.question).toContain(brief);
  gate.mockResolvedValueOnce({ structuredContent: { escalation: { cloud_allowed: false } } });
  await expect(consult(p, request)).rejects.toMatchObject({ code: 'CLOUD_DELEGATION_NOT_ADMITTED' });
  expect(operate).not.toHaveBeenCalled();
  operate.mockResolvedValue(receipt('cloudx'));
  const result = await consult(p, request);
  expect(result.member).toBe('cloudx');
  expect(gate).toHaveBeenCalledTimes(2);
  expect(await consult(p, status)).toEqual(result);
  expect(gate).toHaveBeenCalledTimes(2);
  if (mode === 'cloud_review') {
    expect(p.question).toContain(JSON.stringify(normalizePlan(sample())));
    expect(result).toHaveProperty('answer');
    expect(result).not.toHaveProperty('plan');
  } else expect(result.plan).toEqual(normalizePlan(sample()));
});

test('denies changed and overlong requests, no fallback when dedicated planner is unavailable', async () => {
  const p = prepare({ brief });
  expect(() => prepare({ mode: 'cloud_review', cloudConsent: true, brief })).toThrow();
  expect(() => prepare({ mode: 'cloud_review', cloudConsent: true, brief, plan: { ...sample(), text: 'x'.repeat(7900) } })).toThrow(/Shorten/);
  expect(() => prepare({ mode: 'cloud_plan', cloudConsent: true, brief, plan: sample() })).toThrow();
  await expect(consult({ ...p, question: 'other task' }, request)).rejects.toThrow(/saved consultation/);
  process.env.AGENTX_TEAM_HERMES_JSON = '{}';
  await expect(consult(p, request)).rejects.toMatchObject({ code: 'CONSULTATION_MEMBER_UNAVAILABLE' });
  expect(operate).not.toHaveBeenCalled();
  expect(gate).not.toHaveBeenCalled();
});

test.each(['Which files?', JSON.stringify({ ...sample(), granted: true })])('an incomplete or privileged answer remains advisory', async answer => {
  operate.mockResolvedValue(receipt('leadx', answer));
  const result = await consult(prepare({ brief }), status);
  expect(result).toMatchObject({ state: 'completed', answer, issue: expect.any(String) });
  expect(result).not.toHaveProperty('plan');
});

test('ambiguous, failed and unrelated native receipts cannot supply a plan', async () => {
  const p = prepare({ brief });
  operate.mockResolvedValueOnce({ ...receipt(), evidence: { authority: 'hermes/leadx', runId: 'run_other' } })
    .mockResolvedValueOnce({ ...receipt(), state: 'failed', reason: 'native_failed' })
    .mockResolvedValueOnce(receipt('cloudx'))
    .mockResolvedValueOnce({ ...receipt(), requestId: randomUUID() });
  expect(await consult(p, status)).toEqual({ state: 'uncertain', member: 'leadx', requestId, runId: 'run_abc', issue: expect.any(String) });
  expect(await consult(p, status)).toEqual({ state: 'failed', member: 'leadx', requestId, runId: 'run_abc', issue: 'native_failed' });
  await expect(consult(p, status)).rejects.toMatchObject({ code: 'PIPELINE_BRIEF_RECEIPT_MISMATCH' });
  await expect(consult(p, status)).rejects.toMatchObject({ code: 'PIPELINE_BRIEF_RECEIPT_MISMATCH' });
});
