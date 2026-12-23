'use strict';

const express = require('express');
const http = require('supertest');
jest.mock('../../../models/JudgeCalibrationSeries', () => ({ find: jest.fn() }));
jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));
jest.mock('../../../src/services/benchmark/calibrationPlacementInventory', () => ({ placementInventory: jest.fn() }));
jest.mock('../../../src/services/benchmark/calibrationSeries', () => ({}));

const { fingerprint } = require('../../../../shared/workerContract');
const Series = require('../../../models/JudgeCalibrationSeries');
const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { placementInventory } = require('../../../src/services/benchmark/calibrationPlacementInventory');
const { planPlacement, nextSlices } = require('../../../src/services/benchmark/calibrationPlacement');
const { validateRequest, intentHash, executionJudge } = require('../../../src/services/benchmark/calibrationSeriesRequest');
const { CANDIDATE_SCORER_VERSION } = require('../../../src/services/scoring/candidateRubric');

const settings = { model: 'judge:a', num_ctx: 8192, num_predict: 800, timeout: 60000,
    temperature: 0.1, seed: 7, max_retries: 2, think: false, voting_count: 1 };
const input = { campaignId: 'campaign-' + '1'.repeat(32), hostIds: ['one', 'two'], estimatedMinutes: 28,
    judges: [{ settings, digest: 'a'.repeat(64) }, { settings: { ...settings, model: 'judge:b' }, digest: 'b'.repeat(64) }] };
const queueRequestId = 'ee38deef-fe17-416e-b614-d32e258f88fb';
const dispatchId = '026d42bf-d2ec-4732-82f1-819e42b37ddf';
const app = express().use(express.json()).use(require('../../../routes/benchmark/calibrationSeries'));
const root = '/judge/calibration-series';
const now = Date.parse('2031-01-01T00:00:00Z');
const iso = seconds => new Date(now + seconds * 1000).toISOString();
let hosts, jobs, docs, receipts;
const plan = async () => (await planPlacement(input)).plan;

function machine(hostId, host) {
    return { hostId, host, resourceIds: [], targets: input.judges.map(j => ({
        judge: { ...j.settings, host }, contractFingerprint: fingerprint([j, host]),
        pin: { model: 'resident:small', contextSize: 4096, digest: 'c'.repeat(64) }
    })) };
}

beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(now);
    hosts = [machine('one', 'http://192.0.2.1:11435'), machine('two', 'http://192.0.2.2:11435')];
    jobs = []; docs = [];
    receipts = new Map();
    getHeavyWork.mockReset().mockImplementation(async id => receipts.get(id));
    Series.find.mockReturnValue({ lean: async () => docs });
    placementInventory.mockReset().mockImplementation(async (_judges, ids) => ({
        hosts: hosts.filter(h => ids.includes(h.hostId)), jobs, observedAt: iso(0)
    }));
});
afterEach(() => jest.restoreAllMocks());

function complete(intent, manifest, seconds = -126) {
    const { body, queue } = intent;
    const { seriesId, requestId, judge, count, offset } = body;
    const proof = judge.placement;
    const queueRequestId = 'job-' + requestId;
    const dispatchId = 'dispatch-' + requestId;
    const step = { requestId, queueRequestId, dispatchId, intentHash: intentHash(body),
        count, offset, runtimeReleased: true, release: { released: true }, state: 'completed' };
    const doc = { _id: seriesId, judge, referenceFingerprint: proof.referenceFingerprint, total: manifest.total,
        contractFingerprint: proof.contractFingerprint, scorerVersion: proof.scorerVersion,
        offset: count + offset, state: 'ready', steps: [step] };
    const job = { ...queue, id: queueRequestId, dispatchId, state: 'completed', finishedAt: iso(seconds),
        executor: { mode: 'operator', receiptRef: 'operator/job.json' },
        releaseReceipt: { operationId: dispatchId, receiptRef: 'operator/job.json', receiptSha256: '2'.repeat(64),
            authority: 'operator-attestation', state: 'completed', confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED' } };
    docs.push(doc);
    receipts.set(queueRequestId, job);
    return { doc, step, job };
}

test('the HTTP preview and next wave use stable, independent, native queue intents without side effects', async () => {
    const res = await http(app).post(root + '/plan').send(input).expect(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const { plan, mode, authorization } = res.body.data;
    expect([mode, authorization]).toEqual(['parallel', 'planning_only']);
    const { body: { data } } = await http(app).post(root + '/next').send(plan).expect(200);
    expect(data).toEqual(await nextSlices(plan));
    expect(data.intents.map(i => i.queue.hosts)).toEqual(hosts.map(h => [h.host]));
    expect(new Set(data.intents.map(i => i.body.requestId)).size).toBe(2);
    for (const { queue, body } of data.intents) {
        expect(body).toMatchObject({ offset: 0, count: 1, requestId: queue.key });
        expect(queue.title).toBe('Calibration ' + intentHash(body));
        expect(validateRequest({ ...body, dispatchId, queueRequestId })).toBeUndefined();
        expect(executionJudge(body.judge)).not.toHaveProperty('placement');
    }
    expect(getHeavyWork).not.toHaveBeenCalled();
});

test('both lanes bind the same diagnostic suite independently of the official references', async () => {
    const judges = input.judges.map(j => ({ ...j, settings: { ...j.settings,
        scorerVersion: CANDIDATE_SCORER_VERSION, diagnosticSuite: 'transfer-v1' } }));
    const official = await plan();
    for (const h of hosts) h.targets.forEach((t, i) => { t.judge = { ...judges[i].settings, host: h.host }; });
    const { plan: selected } = await planPlacement({ ...input, judges });
    expect(selected.manifest.total).toBe(12);
    expect(selected.manifest.referenceFingerprint).not.toBe(official.manifest.referenceFingerprint);
    const { intents } = await nextSlices(selected);
    expect(intents).toHaveLength(2);
    for (const { body } of intents) {
        expect(body.judge.diagnosticSuite).toBe('transfer-v1');
        expect(body.judge.placement.referenceFingerprint).toBe(selected.manifest.referenceFingerprint);
        expect(validateRequest({ ...body, queueRequestId, dispatchId })).toBeUndefined();
    }
    delete judges[1].settings.diagnosticSuite;
    await expect(planPlacement({ ...input, judges })).rejects.toMatchObject({ code: 'CALIBRATION_INVALID_PLAN' });
});

test('looks ahead for the judge with only one compatible host and keeps the choice if another becomes free', async () => {
    hosts[1].targets[1] = { reason: 'model_missing' };
    const selection = await plan();
    expect(selection.manifest.assignments.map(a => a.hostId)).toEqual(['two', 'one']);
    hosts[1].targets[1] = machine('two', hosts[1].host).targets[1];
    hosts[0].targets[1] = { reason: 'runtime_busy' };
    const result = await nextSlices(selection);
    expect(result.intents.map(i => i.queue.hosts)).toEqual([[hosts[1].host]]);
    expect(result.lanes[1].state).toBe('runtime_busy');
});

test.each(['same machine', 'shared physical device', 'dns alias', 'loopback'])('alternates for %s', async kind => {
    if (kind === 'same machine') hosts[1] = machine('two', 'http://192.0.2.1:11436');
    if (kind === 'shared physical device') hosts.forEach(h => { h.resourceIds = ['device']; });
    if (kind === 'dns alias') hosts[1] = machine('two', 'http://alias.test:11435');
    if (kind === 'loopback') hosts[1] = machine('two', 'http://127.0.0.2:11435');
    hosts[0].targets[1] = hosts[1].targets[0] = { reason: 'model_missing' };
    const selection = await plan();
    const first = await nextSlices(selection);
    expect(first.mode).toBe('alternating');
    expect(first.intents).toHaveLength(1);
    expect(first.intents[0].body.judge.model).toBe(settings.model);
    complete(first.intents[0], selection.manifest, -124);
    expect((await nextSlices(selection)).intents).toHaveLength(0);
    Date.now.mockReturnValue(now + 1000);
    const next = await nextSlices(selection);
    expect(next.intents.map(i => i.body.judge.model)).toEqual(['judge:b']);
});

test('a confirmed close advances one independent lane by at most two while the other is already queued', async () => {
    const selection = await plan();
    const first = await nextSlices(selection);
    jobs.push({ ...first.intents[1].queue, state: 'requested', id: 'existing-job' });
    complete(first.intents[0], selection.manifest);
    const next = await nextSlices(selection);
    expect(next.lanes[1]).toMatchObject({ state: 'observe', queueRequestId: 'existing-job' });
    expect(next.intents).toHaveLength(1);
    expect(next.intents[0].body).toMatchObject({ seriesId: first.intents[0].body.seriesId, offset: 1, count: 2 });
    expect(next.intents[0].body.requestId).not.toBe(first.intents[0].body.requestId);
    await expect(plan()).rejects.toMatchObject({ code: 'CALIBRATION_PLAN_IN_USE' });
});

test('a pause is per machine and a busy lane never migrates after the first slice', async () => {
    const selection = await plan();
    const [first] = (await nextSlices(selection)).intents;
    complete(first, selection.manifest, -10);
    const next = await nextSlices(selection);
    expect(next.lanes[0]).toMatchObject({ state: 'pause', resumeAt: iso(115) });
    expect(next.intents[0].body.judge.host).toBe(hosts[1].host);
    Date.now.mockReturnValue(now + 126000);
    hosts[0].targets[0].contractFingerprint = 'f'.repeat(64);
    expect((await nextSlices(selection)).lanes[0].state).toBe('placement_changed');
});

test.each(['running', 'uncertain', 'failed', 'refused', 'publishing', 'unreleased', 'wrong dispatch', 'missing proof'])(
    'holds the shared resource when previous execution is %s', async state => {
        hosts.pop();
        const selection = await plan();
        const [first] = (await nextSlices(selection)).intents;
        const { doc, step, job } = complete(first, selection.manifest);
        if (state === 'unreleased') step.runtimeReleased = false;
        else if (state === 'wrong dispatch') job.dispatchId = 'other';
        else if (state === 'missing proof') delete job.releaseReceipt;
        else doc.state = state;
        expect((await nextSlices(selection)).intents).toEqual([]);
    });

test('rejects changed placement data and never suggests replacement after a lost submission', async () => {
    const selection = await plan();
    const [first] = (await nextSlices(selection)).intents;
    jobs.push({ id: 'existing-job', ...first.queue, state: 'dispatching' });
    await expect(plan()).rejects.toMatchObject({ code: 'CALIBRATION_PLAN_IN_USE' });
    expect((await nextSlices(selection)).lanes[0]).toMatchObject({ state: 'observe', queueRequestId: 'existing-job' });
    selection.manifest.assignments.reverse();
    await http(app).post(root + '/next').send(selection).expect(400);
});

function missedWindow(intent) {
    const job = { ...intent.queue, id: queueRequestId, state: 'cancelled', finishedAt: iso(-1),
        executor: { mode: 'operator' }, cancellationReason: { code: 'window_expired_before_start', at: iso(-10) } };
    jobs.push(job);
    receipts.set(job.id, job);
    return job;
}

test('reviews a missed window and uses its archived, unstarted cancellation for one stable replan', async () => {
    hosts.pop();
    const selection = await plan();
    const [first] = (await nextSlices(selection)).intents;
    const job = missedWindow(first);
    expect(await nextSlices(selection)).toMatchObject({ lanes: [
        { state: 'review', queueState: 'cancelled', queueRequestId }, { state: 'wait_turn' }
    ], intents: [] });
    jobs.length = 0;
    job.archived = true;
    const saved = { ...selection, expiredQueueIds: [job.id] };
    const { body: { data } } = await http(app).post(root + '/next').send(saved).expect(200);
    expect(data).toEqual(await nextSlices(saved));
    const [renewed] = data.intents;
    expect(renewed.queue.key).not.toBe(first.queue.key);
    expect(renewed.body).toEqual({ ...first.body, requestId: renewed.queue.key });
    expect(renewed.queue.title).toBe('Calibration ' + intentHash(renewed.body));
    jobs.push({ ...renewed.queue, id: 'live-job', state: 'dispatching' });
    expect((await nextSlices(saved)).intents).toHaveLength(0);
    jobs.length = 0;
    complete(renewed, saved.manifest);
    expect((await nextSlices(saved)).intents[0].body.judge.model).toBe('judge:b');
    await expect(nextSlices(selection)).rejects.toMatchObject({ code: 'CALIBRATION_PLAN_MISMATCH' });
});

test.each([{ state: 'reserved' }, { state: 'uncertain' }, { dispatchId }, { dispatchedAt: iso(-40) },
    { operation: {} }, { releaseReceipt: {} }, { cancellationReason: undefined }, { finishedAt: iso(-11) },
    { title: 'different' }, { hosts: [] }, { executor: { mode: 'benchmark' } }])(
    'blocks a window change without verified non-dispatch %j', async changes => {
        const selection = await plan();
        const job = missedWindow((await nextSlices(selection)).intents[0]);
        Object.assign(job, changes);
        await http(app).post(root + '/next').send({ ...selection, expiredQueueIds: [job.id] }).expect(409);
    });

test('a window that still needs Core operator action does not stall the independent machine', async () => {
    const selection = await plan();
    const [first, other] = (await nextSlices(selection)).intents;
    jobs.push({ ...first.queue, id: queueRequestId, state: 'requested',
        presentation: { nextAction: { code: 'review_window' } } });
    expect(await nextSlices(selection)).toMatchObject({
        lanes: [{ state: 'review', queueState: 'requested' }, { state: 'proposed' }], intents: [other]
    });
    await http(app).post(root + '/next').send({ ...selection, expiredQueueIds: ['invalid'] }).expect(400);
    expect(getHeavyWork).not.toHaveBeenCalled();
});

test('calls out missing artifacts, uncertain jobs and reservations without probing other machines', async () => {
    hosts[1].targets[0] = { reason: 'model_missing' };
    jobs.push({ state: 'uncertain', hosts: [hosts[0].host] });
    expect(await planPlacement(input)).toMatchObject({ mode: 'blocked', plan: null, diagnostics: [
        { reasons: ['queue_busy', 'queue_busy'] }, { reasons: ['model_missing', null] }
    ] });
    jobs[0] = { state: 'reserved', hosts: ['http://192.0.2.1:1234'], reservation: { start: iso(120), end: iso(3600) } };
    expect((await planPlacement(input)).diagnostics[0].reasons[0]).toBe('queue_reserved');
    jobs[0].reservation.start = iso(28 * 60);
    expect((await planPlacement(input)).mode).toBe('parallel');
});

test.each([{ judges: [] }, { hostIds: [] }, { hostIds: ['one', 'one'] }, { hostIds: ['http://unknown'] },
    { campaignId: 'unknown' }, { estimatedMinutes: 31 }, { settings: {} },
    { judges: [input.judges[0], input.judges[0]] },
    { judges: [{ ...input.judges[0], settings: { ...settings, host: 'http://unknown' } }, input.judges[1]] },
    { judges: [{ ...input.judges[0], settings: { ...settings, scorerVersion: CANDIDATE_SCORER_VERSION } }, input.judges[1]] }
])('rejects invalid plans before inventory %j', async changes => {
    await expect(planPlacement({ ...input, ...changes })).rejects.toMatchObject({ code: 'CALIBRATION_INVALID_PLAN' });
    expect(placementInventory).not.toHaveBeenCalled();
});

test('a refused slice waits for both releases, pauses, then retains one retry identity at the same offset', async () => {
    hosts.pop();
    const selection = await plan();
    const first = (await nextSlices(selection)).intents[0];
    const { doc, job, step } = complete(first, selection.manifest, -124);
    doc.state = step.state = 'refused';
    doc.offset = 0;
    delete doc.contractFingerprint;
    delete step.release;
    expect((await nextSlices(selection)).lanes[0].state).toBe('await_release');
    job.state = job.releaseReceipt.state = 'failed';
    expect((await nextSlices(selection)).intents).toHaveLength(0);
    Date.now.mockReturnValue(now + 1000);
    const [retry] = (await nextSlices(selection)).intents;
    expect(retry.body).toMatchObject({ seriesId: first.body.seriesId, judge: first.body.judge, offset: 0, count: 1 });
    expect(retry.body.requestId).not.toBe(first.body.requestId);
    expect((await nextSlices(selection)).intents).toEqual([retry]);
    docs.length = 0;
    const sent = complete(retry, selection.manifest);
    sent.doc.steps.unshift(step);
    const [other] = (await nextSlices(selection)).intents;
    expect(other.body.judge.model).toBe('judge:b');
});

test('a failed slice with results or uncertainty cannot be retried as an empty attempt', async () => {
    hosts.pop();
    const selection = await plan();
    const first = (await nextSlices(selection)).intents[0];
    complete(first, selection.manifest);
    const second = (await nextSlices(selection)).intents[0];
    complete(second, selection.manifest);
    const third = (await nextSlices(selection)).intents[0];
    const { doc, step, job } = complete(third, selection.manifest);
    docs.shift();
    doc.offset = step.offset;
    doc.state = step.state = job.state = job.releaseReceipt.state = 'failed';
    step.errorCode = 'JUDGE_INFERENCE_TERMINALITY_UNKNOWN';
    expect((await nextSlices(selection)).intents).toHaveLength(0);
    step.errorCode = 'JUDGE_EXECUTION_CONTRACT_MISMATCH';
    step.resultsFingerprint = '0'.repeat(64);
    expect((await nextSlices(selection)).intents).toHaveLength(0);
    delete step.resultsFingerprint;

    const next = await nextSlices(selection);
    expect(next.intents[0].body).toMatchObject({ offset: 1, count: 1 });
    expect(next.lanes[0].attempt).toBe(1);
});
