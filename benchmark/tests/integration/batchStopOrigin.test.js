'use strict';

const express = require('express');
const supertest = require('supertest');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../shared/testing/mongoOptions');
const Batch = require('../../models/BenchmarkBatch');
const Result = require('../../models/BenchmarkResult');
const Timeline = require('../../models/BenchmarkTimelineEntry');
const { getBatch } = require('../../src/services/benchmark/batches');
const { registerActiveBatchController } = require('../../src/services/benchmark/batchRequestRegistry');
const { releaseStoppedBatchClaims } = require('../../routes/benchmark/coreShared');
const { stopJudging } = require('../../src/services/benchmark/judging');

jest.mock('../../routes/benchmark/coreShared', () => ({ releaseStoppedBatchClaims: jest.fn(() => []) }));
jest.mock('../../src/services/benchmark/judging', () => ({ stopJudging: jest.fn() }));
jest.mock('../../src/services/benchmark', () => require('../../src/services/benchmark/batchStop'));

const api = supertest(express().use(express.json()).use(require('../../routes/benchmark/coreBatchControl')));
jest.setTimeout(30000);
let mongo;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), mongoOptions);
    await Promise.all([Batch.init(), Result.init(), Timeline.init()]);
});
afterEach(async () => {
    jest.clearAllMocks();
    await Batch.deleteMany({});
});
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});

async function running(fields) {
    const doc = await Batch.create({
        run_name: 'Fixture', models: ['test-model'], levels: [1], total_tests: 4,
        status: 'running', control_caller: 'session-a', active_slot: 'benchmark_singleton', ...fields
    });
    return String(doc._id);
}
function stop(id, caller) {
    const req = api.post(`/batch/${id}/stop`);
    return caller ? req.set('X-Service-Caller', caller) : req;
}

it('leaves another caller’s batch and its claims untouched without exact confirmation', async () => {
    const id = await running();
    const controller = new AbortController();
    const unregister = registerActiveBatchController(id, controller);
    try {
        for (const caller of [undefined, 'session-b']) {
            const r = await stop(id, caller).send({}).expect(409);
            expect(r.body).toMatchObject({ code: 'BATCH_STOP_CONFIRMATION_REQUIRED', control_caller: 'session-a' });
        }
        await stop(id, 'session-b').send({ reason: 'diagnostic', confirm_caller: 'session-c' }).expect(409);
        await stop(id, 'session-b').send({ confirm_caller: 'session-a' }).expect(400);
        await stop(id).send({ confirm_caller: 'session-a', reason: 'diagnostic' }).expect(400);
        await stop(id, 'session-b').send({ confirm_caller: { $ne: '' }, reason: 'test' }).expect(400);
        expect(controller.signal.aborted).toBe(false);
        expect(releaseStoppedBatchClaims).not.toHaveBeenCalled();
        expect(await Timeline.countDocuments({ batchId: id })).toBe(0);
        expect(await Batch.findById(id).lean()).toMatchObject({ status: 'running', stop_request: null });

        const r = await stop(id, 'session-b').set('X-AgentX-Caller', 'operator')
            .send({ confirm_caller: 'session-a', reason: 'diagnostic' }).expect(200);
        expect(controller.signal.aborted).toBe(true);
        expect(r.body.data.stop_request).toMatchObject({
            caller: 'session-b', scope: 'batch', reason: 'diagnostic', confirmed_caller: 'session-a'
        });
        const event = await Timeline.findOne({ batchId: id, event: 'stop_requested' }).lean();
        expect(event.details).toMatchObject({ caller: 'session-b', control_caller: 'session-a', reason: 'diagnostic' });
        expect(event.timestamp.toISOString()).toBe(r.body.data.stop_request.requested_at);
        expect((await getBatch(id)).stop_request.caller).toBe('session-b');
    } finally {
        unregister();
    }
});

it('persists one winning request and never stops standalone grading on a replay', async () => {
    const id = await running({ status: 'judging' });
    const requests = await Promise.all([
        stop(id, 'session-a').send({ reason: 'maintenance' }).expect(200),
        stop(id, 'session-b').send({ confirm_caller: 'session-a', reason: 'priority' }).expect(200)
    ]);
    const [winner] = requests.filter(r => !r.body.data.already_stopped);
    const original = winner.body.data.stop_request;
    expect(requests.every(r => r.body.data.stop_request.caller === original.caller)).toBe(true);
    await Batch.updateOne({ _id: id }, { $set: { judge_status: 'running' } });
    const replay = await stop(id, 'session-c').send({}).expect(200);
    expect(replay.body.data).toMatchObject({ already_stopped: true, stop_request: original });
    expect(await Timeline.countDocuments({ batchId: id, event: 'stop_requested' })).toBe(1);
    expect(stopJudging).not.toHaveBeenCalled();
    expect(releaseStoppedBatchClaims).toHaveBeenCalledTimes(1);
});

it('keeps legacy anonymous stops unattributed without copying arbitrary request metadata', async () => {
    const id = await running({ control_caller: null });
    const r = await stop(id).set('X-Service-Caller', 'unusable label').send({ caller: 'not-a-header' }).expect(200);
    expect(r.body.data.stop_request).toMatchObject({ caller: null, scope: 'batch', reason: null });
});

it('reports an interrupted first verdict as waiting without claiming a live judge', async () => {
    const id = await running();
    await Result.collection.insertOne({
        batch_id: new mongoose.Types.ObjectId(id), host: 'http://localhost:11434', model: 'test-model',
        prompt_name: 'Fixture', response: 'Answer', success: true, scoring_method: 'pending', timestamp: new Date()
    });
    await stop(id).set('X-AgentX-Caller', 'session-a').send({}).expect(200);
    expect(await getBatch(id)).toMatchObject({
        status: 'stopped', judge_status: 'stopped', judge_total: 1, judge_completed: 0,
        judge_stats: { pending: 1 }, pipeline_activity: { judging: null }
    });
});

it('keeps durable judge counters visible alongside active queue statistics', async () => {
    const { activeJudgingJobs, getJudgingStatus } = require('../../src/services/benchmark/judgeMonitor');
    const id = await running({ status: 'stopped', judge_status: 'running', judge_total: 3, judge_completed: 1 });
    activeJudgingJobs.set(id, { stopped: false, queue: { getStatus: () => ({ queued: 1, running: 1 }) } });
    try {
        expect(await getJudgingStatus(id)).toMatchObject({
            active: true, queued: 1, running: 1, stopped: false,
            judge_status: 'running', judge_total: 3, judge_completed: 1, judge_failed: 0
        });
    } finally {
        activeJudgingJobs.delete(id);
    }
});
