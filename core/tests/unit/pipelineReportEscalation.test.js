'use strict';

const lean = value => ({ lean: async () => value, select: () => ({ lean: async () => value }) });
const store = { settings: null, runs: [] };

jest.mock('../../models/PipelineReportContinuation', () => ({
  findById: jest.fn(() => lean(store.settings)),
  findOneAndUpdate: jest.fn((query, update, options) => {
    if (!store.settings && options.upsert) store.settings = { _id: 'report-continuation', escalation: { revision: 0 } };
    const s = store.settings;
    if (!s || (query['escalation.revision'] !== undefined && s.escalation.revision !== query['escalation.revision'])) return lean(null);
    for (const [key, value] of Object.entries(update.$set)) {
      if (key.startsWith('escalation.')) s.escalation[key.slice(11)] = value;
    }
    s.escalation.revision = (s.escalation.revision || 0) + 1;
    return lean(s);
  })
}));
jest.mock('../../models/PipelineReportRun', () => ({
  find: jest.fn(query => lean(store.runs.filter(run => query['escalationFailures.0'] ? run.escalationFailures?.length : run.escalationCalls?.length))),
  findById: jest.fn(id => lean(store.runs.find(run => run._id === id))),
  updateOne: jest.fn(async (query, update) => {
    const run = store.runs.find(row => row._id === query._id);
    for (const [field, row] of Object.entries(update.$push)) run[field] = [...(run[field] || []), row];
    return { acknowledged: true, modifiedCount: 1 };
  })
}));
jest.mock('../../src/services/pipelineReportNotifications', () => ({ publish: jest.fn(async () => 'a') }));

jest.mock('../../src/services/pipelineReportInference', () => ({ assertDispatch: jest.fn() }));

const escalation = require('../../src/services/pipelineReportEscalation');
const notifications = require('../../src/services/pipelineReportNotifications');
const SOL = 'openai/gpt-5.6-sol';
const NEMO = 'openrouter/nvidia/nemotron-3-super-120b-a12b:free';
const grantTask = allow => ({ _id: 't1', pipelineId: '0939', codingReportAuthority: { grants: [{ key: 'g', ...(allow && { allowCloudEscalation: true }) }] } });

beforeEach(() => {
  jest.clearAllMocks();
  store.settings = { _id: 'report-continuation', escalation: { enabled: true, models: [SOL, NEMO], maxCostUsdPerTask: 10, revision: 3 } };
  store.runs = [];
});

describe('report cloud escalation policy', () => {
  it('allows a run only when the owner policy and the task grant both allow it, with the remaining cap', async () => {
    expect(await escalation.forRun(grantTask(false))).toBeUndefined();
    store.runs = [{ _id: 'old', taskId: 't1', escalationCalls: [{ nanodollars: 2.5e9 }] }];
    expect(await escalation.forRun(grantTask(true))).toEqual({ models: [SOL, NEMO], maxCostNanodollars: 7.5e9, policyRevision: 3 });
    store.settings.escalation.enabled = false;
    expect(await escalation.forRun(grantTask(true))).toBeUndefined();
    store.settings.escalation.enabled = true;
    store.runs = [{ _id: 'old', taskId: 't1', escalationCalls: [{ nanodollars: 10e9 }] }];
    expect(await escalation.forRun(grantTask(true))).toBeUndefined();
  });

  it('refuses a model the run did not record or a spent cap', () => {
    const run = { escalation: { models: [SOL, NEMO], maxCostNanodollars: 1e9 }, escalationCalls: [] };
    expect(escalation.assertCall(run, NEMO)).toBe(1e9);
    expect(() => escalation.assertCall(run, 'openai/gpt-other')).toThrow('does not allow that escalation model');
    expect(() => escalation.assertCall({ ...run, escalationCalls: [{ nanodollars: 1e9 }] }, SOL)).toThrow('cost cap is reached');
    expect(() => escalation.assertCall({ model: 'local' }, SOL)).toThrow('does not allow');
  });

  it('falls back in order when OpenClaw refuses a model, and journals the model that answered and its cost', async () => {
    store.runs = [{ _id: 'r1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 5e9 }, escalationCalls: [] }];
    const calls = [];
    const run = jest.fn(async inference => {
      calls.push(inference);
      if (inference.model === `openclaw:model:${SOL}`) throw Object.assign(new Error('unqualified'), { code: 'OPENCLAW_MODEL_TRANSPORT_UNQUALIFIED' });
      return { ok: true, body: { message: { role: 'assistant', content: '{"documents":[]}' }, done_reason: 'stop' },
        metadata: { receipt: { cost: { nanodollars: 1234, source: 'runtime-estimate' }, billing: { kind: 'free' }, usage: { input: 9, output: 3 } } } };
    });
    const answered = await escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 4, model: SOL },
      messages: [{ role: 'user', content: 'x' }], maxTokens: 8192, requestId: 'c1', remainingNanodollars: 5e9 }, { run });
    expect(answered.model).toBe(NEMO);
    expect(calls.map(call => call.model)).toEqual([`openclaw:model:${SOL}`, `openclaw:model:${NEMO}`]);
    expect(calls[1].budget).toEqual({ maxCalls: 1, maxCostNanodollars: 5e9 });
    expect(store.runs[0].escalationCalls[0]).toMatchObject({ callId: 'c1', step: 4, model: NEMO, nanodollars: 1234,
      attempts: [{ model: SOL, code: 'OPENCLAW_MODEL_TRANSPORT_UNQUALIFIED' }] });
    expect(notifications.publish).toHaveBeenCalledWith({ pipelineId: '0939' }, 'escalated', 'r1', expect.objectContaining({ model: NEMO, step: 4 }));
  });

  it('journals bounded native refusal codes when no model can dispatch', async () => {
    store.runs = [{ _id: 'r1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 5e9 }, escalationCalls: [] }];
    const run = jest.fn(async () => ({ ok: false, status: 503, body: { error: { code: 'OPENCLAW_UNAVAILABLE' } } }));
    await expect(escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 2, model: SOL },
      messages: [], maxTokens: 10, requestId: 'c1', remainingNanodollars: 5e9 }, { run })).rejects.toMatchObject({ code: 'REPORT_ESCALATION_UNAVAILABLE' });
    expect(run).toHaveBeenCalledTimes(2);
    expect(store.runs[0].escalationCalls).toEqual([]);
    expect(store.runs[0].escalationFailures[0]).toMatchObject({ callId: 'c1', step: 2, executionState: 'not-dispatched',
      attempts: [{ model: SOL, code: 'OPENCLAW_UNAVAILABLE' }, { model: NEMO, code: 'OPENCLAW_UNAVAILABLE' }] });
  });

  it('keeps an unknown provider outcome on its original identity without trying another model', async () => {
    store.runs = [{ _id: 'r1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 2e9 }, escalationCalls: [] }];
    const run = jest.fn(async () => { throw Object.assign(new Error('private provider text'), {
      code: 'OPENCLAW_NATIVE_MODEL_FAILED', executionState: 'unknown' }); });
    await expect(escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 2, model: SOL },
      messages: [], maxTokens: 10, requestId: 'c1', remainingNanodollars: 2e9 }, { run }))
      .rejects.toMatchObject({ code: 'REPORT_ESCALATION_UNCERTAIN', executionState: 'unknown' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.runs[0].escalationFailures[0]).toMatchObject({ callId: 'c1', executionState: 'unknown' });
    expect(JSON.stringify(store.runs)).not.toContain('private provider text');
  });

  it('does not fall back after a lost success-journal acknowledgement', async () => {
    store.runs = [{ _id: 'r1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 2e9 }, escalationCalls: [] }];
    require('../../models/PipelineReportRun').updateOne.mockRejectedValueOnce(new Error('lost acknowledgement'));
    const run = jest.fn(async () => ({ ok: true, body: {}, metadata: { receipt: { billing: { kind: 'free' } } } }));
    await expect(escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 2, model: SOL },
      messages: [], maxTokens: 10, requestId: 'c1', remainingNanodollars: 2e9 }, { run }))
      .rejects.toMatchObject({ code: 'REPORT_ESCALATION_UNCERTAIN', executionState: 'unknown' });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('does not silently price an unobserved paid answer at zero', async () => {
    store.runs = [{ _id: 'r1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 2e9 }, escalationCalls: [] }];
    const run = jest.fn(async () => ({ ok: true, body: {}, metadata: { receipt: { billing: { kind: 'paid' } } } }));
    await expect(escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 2, model: SOL },
      messages: [], maxTokens: 10, requestId: 'c1', remainingNanodollars: 2e9 }, { run }))
      .rejects.toMatchObject({ code: 'REPORT_ESCALATION_UNCERTAIN', executionState: 'unknown' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.runs[0].escalationFailures[0].attempts[0].code).toBe('REPORT_ESCALATION_COST_UNVERIFIED');
  });

  it('charges a completed unusable answer and does not dispatch a replacement', async () => {
    store.runs = [{ _id: 'r1', taskId: 't1', escalation: { models: [SOL, NEMO], maxCostNanodollars: 2e9 }, escalationCalls: [] }];
    const run = jest.fn(async () => { throw Object.assign(new Error('empty answer'), { code: 'OPENCLAW_EMPTY_RESULT',
      executionState: 'completed', executionReceipt: { billing: { kind: 'paid' }, cost: { nanodollars: 1234, source: 'runtime-estimate' } } }); });
    await expect(escalation.execute({ identity: { requestId: 'r1', pipelineId: '0939', callId: 'c1', step: 2, model: SOL },
      messages: [], maxTokens: 10, requestId: 'c1', remainingNanodollars: 2e9 }, { run }))
      .rejects.toMatchObject({ executionState: 'completed' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await escalation.spentNanodollars('t1')).toBe(1234);
    expect(store.runs[0].escalationCalls[0].outcome).toBe('unusable_answer');
  });

  it('changes the policy only with confirmation, valid models and cap, and the current revision', async () => {
    await expect(escalation.configure({ enabled: true })).rejects.toThrow('Confirm');
    await expect(escalation.configure({ enabled: true, confirm: true, expectedRevision: 3, models: ['not a model'] })).rejects.toThrow('provider/model');
    await expect(escalation.configure({ enabled: true, confirm: true, expectedRevision: 3, maxCostUsdPerTask: 5000 })).rejects.toThrow('between 0 and 1000');
    await expect(escalation.configure({ enabled: true, confirm: true, expectedRevision: 1 })).rejects.toThrow('changed');
    await expect(escalation.configure({ enabled: false, confirm: true, expectedRevision: 3, maxCostUsdPerTask: 4 }))
      .resolves.toMatchObject({ enabled: false, maxCostUsdPerTask: 4, revision: 4 });
  });
});

describe('escalation policy display', () => {
  it('says what is on, in which order and with which cap', () => {
    const ui = require('../../public/js/pipeline-report-continuation');
    expect(ui.escalationText({ enabled: true, models: [SOL, NEMO], maxCostUsdPerTask: 10 }))
      .toBe(`On · ${SOL} → ${NEMO} · cap $10.00 per task · only tasks whose grant allows it`);
    expect(ui.escalationText({ enabled: false, models: [], maxCostUsdPerTask: 10 })).toMatch(/^Off · failed steps stay on the local model/);
  });
});

describe('retired gateway report transport', () => {
  const cloudx = require('../../src/services/pipelineHermesEscalation');
  const prior = process.env.AGENTX_OPENCLAW_RETIRED;
  const model = 'openai/test-authorized';
  const secondary = 'openai/test-not-approved';
  const catalogue = { schema: 'agentx.cloudx-report/v1', billing: 'included', fingerprint: 'a'.repeat(64),
    models: [model, secondary] };
  const args = { identity: { requestId: 'r', callId: 'c', model, pipelineId: '0001', step: 1 },
    remainingNanodollars: 10e9, requestId: 'c', messages: [], maxTokens: 10 };
  beforeEach(() => {
    process.env.AGENTX_OPENCLAW_RETIRED = 'true';
    const bind = cloudx.bindPolicy;
    jest.spyOn(cloudx, 'bindPolicy').mockImplementation(value => bind(value, async () => catalogue));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (prior === undefined) delete process.env.AGENTX_OPENCLAW_RETIRED;
    else process.env.AGENTX_OPENCLAW_RETIRED = prior;
  });
  it('withholds escalation with no approved intersection and never rebinds old runs', async () => {
    const run = jest.spyOn(cloudx, 'run');
    const previous = jest.fn();
    expect(await escalation.policy()).toMatchObject({ enabled: false, requested: true, availability: 'no-approved-model' });
    expect(await escalation.forRun(grantTask(true))).toBeUndefined();
    await expect(escalation.configure({ enabled: true, confirm: true, models: [SOL], expectedRevision: 3 })).rejects.toThrow('installed');
    store.runs = [{ _id: 'r', escalation: { models: [model], maxCostNanodollars: 10e9 } }];
    await expect(escalation.execute(args, {run: previous})).rejects.toMatchObject({ executionState: 'not-dispatched' });
    expect(run).not.toHaveBeenCalled();
    expect(previous).not.toHaveBeenCalled();
  });
  it('does not select a default when the owner approved no model', async () => {
    delete store.settings.escalation.models;
    expect(await escalation.policy()).toMatchObject({ enabled: false, models: [], eligibleModels: [], availability: 'no-approved-model' });
    expect(await escalation.forRun(grantTask(true))).toBeUndefined();
  });
  it('ends a refused delegation without a second model even when both are approved', async () => {
    store.settings.escalation.models = [model, secondary];
    store.runs = [{ _id: 'r', escalation: await escalation.forRun(grantTask(true)) }];
    const run = jest.spyOn(cloudx, 'run').mockRejectedValue({ code: 'CLOUDX_BUDGET_DENIED', executionState: 'not-dispatched' });
    await expect(escalation.execute(args)).rejects.toMatchObject({ executionState: 'not-dispatched' });
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.runs[0].escalationFailures[0].attempts).toEqual([
      { model, code: 'CLOUDX_BUDGET_DENIED', executionState: 'not-dispatched' }
    ]);
  });
  it('binds only the approved model, campaign, usage and existing task grant', async () => {
    store.settings.escalation.models = [model, SOL];
    const dispatch = jest.spyOn(require('../../src/services/pipelineReportInference'), 'assertDispatch').mockResolvedValue();
    expect(await escalation.forRun(grantTask(false))).toBeUndefined();
    const frozen = await escalation.forRun(grantTask(true));
    expect(frozen).toMatchObject({ transport: 'hermes-cloudx', fingerprint: catalogue.fingerprint, models: [model] });
    store.runs = [{ _id: 'r', escalation: frozen }];
    const run = jest.spyOn(cloudx, 'run').mockResolvedValue({ ok: true, body: {}, metadata: {receipt: {
      native: { usageReceiptId: 'abc' }, billing: {kind: 'included'}, cost: {source: 'subscription', nanodollars: 0} }} });
    const result = await escalation.execute(args);
    expect(result.call).toMatchObject({ model, nanodollars: 0, billing: 'included', native: { usageReceiptId: 'abc' } });
    expect(run).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(args.identity);
    store.settings.escalation.enabled = false;
    await expect(escalation.execute(args)).rejects.toMatchObject({ executionState: 'not-dispatched' });
    expect(run).toHaveBeenCalledTimes(1);
  });
});
