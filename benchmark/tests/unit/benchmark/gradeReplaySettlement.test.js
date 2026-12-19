'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../../shared/testing/mongoOptions');

jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));
jest.mock('../../../src/services/benchmark/workloadAdmissionLifecycle', () => ({ beginManagedWorkload: jest.fn() }));
jest.mock('../../../src/services/benchmark/replayJudgeProfile', () => ({ replayJudgeProfile: jest.fn() }));
jest.mock('../../../src/services/benchmark/replayJudgeClaim', () => ({ claimReplayJudge: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeQualification', () => ({ getQualificationRecord: jest.fn() }));
jest.mock('../../../src/services/benchmark/gradeReplay', () => ({ validateSource: jest.fn(), replayGrade: jest.fn() }));

const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { beginManagedWorkload } = require('../../../src/services/benchmark/workloadAdmissionLifecycle');
const { claimReplayJudge } = require('../../../src/services/benchmark/replayJudgeClaim');
const { getQualificationRecord } = require('../../../src/services/benchmark/judgeQualification');
const { validateSource, replayGrade } = require('../../../src/services/benchmark/gradeReplay');
const Replay = require('../../../models/BenchmarkGradeReplay');
const Authority = require('../../../models/BenchmarkAuthorityReconciliation');
const { intentHash } = require('../../../src/services/benchmark/gradeReplayRequest');
const { startReplay, readReplay, reconcileReplay } = require('../../../src/services/benchmark/gradeReplayJobs');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');

const host = 'http://judge.test:11434';
const errorCode = 'WORKLOAD_ADMISSION_RELEASE_RECONCILIATION_PENDING';
const key = () => 'replay-' + randomUUID().replaceAll('-', '');
const objectId = () => String(new mongoose.Types.ObjectId());
const identity = () => ({ requestId: key(), dispatchId: randomUUID(), queueRequestId: randomUUID() });
const source = () => ({
    resultId: objectId(), batchId: objectId(), promptId: objectId(), model: 'candidate', host: 'local', think: false,
    promptFingerprint: 'a'.repeat(64), responseSha256: 'b'.repeat(64), cohort: 'c'.repeat(64)
});

function replayDocument({ requestId, ...fields }) {
    return {
        _id: requestId, ...fields, intentHash: intentHash(fields), judgeHost: host, judgeModel: 'test-judge',
        state: 'uncertain', errorCode, runtimeReleased: false, grades: [], finishedAt: new Date(),
        reservations: fields.sources.map(s => [s.resultId, fields.scorerVersion, fields.qualificationFingerprint].join('/'))
    };
}

async function interrupted() {
    const request = {
        ...identity(), scorerVersion: SCORER_VERSION, sources: [source(), source()],
        qualificationId: objectId(), qualificationFingerprint: 'd'.repeat(64),
        temporaryJudge: { seriesId: key(), profileFingerprint: 'e'.repeat(64) }
    };
    const workloadId = 'grade-replay:' + request.requestId;
    const receiptRef = 'operator/test.json';
    const job = {
        id: request.queueRequestId, key: request.requestId, dispatchId: request.dispatchId, state: 'failed',
        kind: 'diagnostic', title: 'Replay ' + intentHash(request) + ' · Test', hosts: [host],
        executor: { mode: 'operator', receiptRef },
        releaseReceipt: {
            operationId: request.dispatchId, state: 'failed', receiptRef, receiptSha256: 'f'.repeat(64),
            authority: 'operator-attestation', confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED'
        }
    };
    const _id = new mongoose.Types.ObjectId();
    const now = new Date();
    const releaseReceipt = {
        recovered: true, released: true, releasedAt: now.toISOString(), coordinationKind: 'workload',
        workloadId, requestId: workloadId, kind: 'benchmark', batchId: null, hosts: [host],
        principal: 'benchmark-service', admissionId: randomUUID(), generation: randomUUID(),
        recoveryRequired: true, recoveryId: randomUUID(), recoveryGeneration: randomUUID(),
        recoveryOwnerId: null, recoveryVersion: 3, recoveryState: 'RESTORED',
        recoveryReceipt: { contract: 'agentx.workload-recovery/v1', event: 'authority-restored', workloadId }
    };
    const journal = {
        _id, workloadId, resultId: 'workload:' + workloadId, resourceType: 'BenchmarkWorkload',
        kind: 'workload_invalidation', phase: 'benchmark', state: 'resolved', resolvedAt: now,
        admissionId: releaseReceipt.admissionId, admissionGeneration: releaseReceipt.generation,
        admissionPrincipal: releaseReceipt.principal, recoveryId: releaseReceipt.recoveryId,
        recoveryRequestId: 'recovery:' + workloadId, releaseReceipt,
        compensationReceipt: {
            contract: 'agentx.authority-workload-terminal/v1', event: 'managed-workload-complete',
            authorityGuardId: String(_id), workloadId, verifiedAt: now.toISOString()
        }
    };
    await Replay.create(replayDocument(request));
    getHeavyWork.mockResolvedValue(job);
    return { request, job, journal };
}

let mongo;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), mongoOptions);
    await Replay.createIndexes();
}, 30000);
afterEach(async () => {
    expect(beginManagedWorkload).not.toHaveBeenCalled();
    expect(claimReplayJudge).not.toHaveBeenCalled();
    expect(replayGrade).not.toHaveBeenCalled();
    jest.resetAllMocks();
    await Promise.all([Replay.deleteMany({}), Authority.deleteMany({})]);
});
afterAll(async () => {
    await mongoose.disconnect();
    await mongo?.stop();
});

test('concurrent settlements retain the failed attempt, release only its sources and never restart it', async () => {
    const { request, job, journal } = await interrupted();
    await Authority.create(journal);
    const other = replayDocument({ ...request, ...identity(), sources: [source()] });
    await Replay.create(other);
    const untouched = await Replay.findById(other._id).lean();
    const [a, b] = await Promise.all([reconcileReplay(request), reconcileReplay(request)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
        requestId: request.requestId, state: 'failed', errorCode, runtimeReleased: true, grades: [],
        sourceIds: request.sources.map(s => s.resultId),
        settlement: { admissionId: journal.admissionId, receiptSha256: job.releaseReceipt.receiptSha256 }
    });
    expect(await readReplay(request.requestId)).toEqual(a);
    expect(await reconcileReplay(request)).toEqual(a);
    expect(await startReplay(request)).toEqual(a);
    expect(getHeavyWork).toHaveBeenCalledWith(request.queueRequestId);
    expect(getQualificationRecord).not.toHaveBeenCalled();
    expect(validateSource).not.toHaveBeenCalled();
    const stored = await Replay.findById(request.requestId).lean();
    expect(stored).toMatchObject({ grades: [], sources: request.sources, state: 'failed', errorCode });
    expect(stored.reservations).toBeUndefined();
    expect(await Replay.findById(other._id).lean()).toEqual(untouched);
});

test('only a new dispatched request can reserve the sources after settlement', async () => {
    const { request, job, journal } = await interrupted();
    await Authority.create(journal);
    getQualificationRecord.mockResolvedValue({ judge_host: host, judge_model: 'test-judge' });
    const dispatch = () => {
        const next = { ...request, ...identity() };
        getHeavyWork.mockResolvedValueOnce({
            ...job, id: next.queueRequestId, key: next.requestId, dispatchId: next.dispatchId,
            state: 'dispatching', releaseReceipt: null, notBefore: new Date(0), startBefore: new Date(9e13),
            reservation: { start: new Date(0), end: new Date(9e13) }
        });
        return next;
    };
    expect(await startReplay(dispatch())).toMatchObject({ state: 'refused', errorCode: 'REPLAY_ALREADY_RESERVED' });
    const settled = await reconcileReplay(request);
    const retry = dispatch();
    // End this synthetic retry at source validation, before any model or admission.
    validateSource.mockImplementation(() => { throw Object.assign(new Error('test'), { code: 'TEST_STOP' }); });
    expect(await startReplay(retry)).toMatchObject({ state: 'running', requestId: retry.requestId });
    let result = await readReplay(retry.requestId);
    for (let i = 0; i < 100 && result.state === 'running'; i++) {
        await pause(10);
        result = await readReplay(retry.requestId);
    }
    expect(result).toMatchObject({ state: 'refused', errorCode: 'TEST_STOP' });
    expect(await readReplay(request.requestId)).toEqual(settled);
});

test('the original intent and both queue identities must match', async () => {
    const { request, journal } = await interrupted();
    await Authority.create(journal);
    const { temporaryJudge, ...withoutJudge } = request;
    await expect(reconcileReplay(withoutJudge)).rejects.toThrow();
    for (const change of [{ requestId: key() }, { dispatchId: randomUUID() }, { queueRequestId: randomUUID() },
        { temporaryJudge: { ...temporaryJudge, seriesId: key() } }, { sources: [...request.sources].reverse() },
        { qualificationId: objectId() }, { purpose: 'numeric-reasoning-v2' }, { releaseReceipt: journal.releaseReceipt }]) {
        await expect(reconcileReplay({ ...request, ...change })).rejects.toThrow();
    }
    expect(await readReplay(request.requestId)).toMatchObject({ state: 'uncertain', runtimeReleased: false });
});

test('a missing or mismatched terminal operator receipt leaves the replay untouched', async () => {
    const { request, job, journal } = await interrupted();
    await Authority.create(journal);
    const before = await Replay.findById(request.requestId).lean();
    getHeavyWork.mockResolvedValueOnce(null);
    await expect(reconcileReplay(request)).rejects.toThrow();
    for (const change of [{ state: 'running' }, { key: key() }, { id: randomUUID() }, { dispatchId: randomUUID() },
        { kind: 'inference' }, { title: 'Replay ' + '0'.repeat(64) }, { hosts: [host, 'other'] },
        { executor: { ...job.executor, mode: 'automated' } }, { releaseReceipt: null },
        ...[{ state: 'completed' }, { operationId: randomUUID() }, { authority: 'unknown' }, { confirmation: 'PENDING' },
            { receiptRef: 'unrelated' }, { receiptSha256: 'invalid' }]
            .map(fields => ({ releaseReceipt: { ...job.releaseReceipt, ...fields } }))]) {
        getHeavyWork.mockResolvedValueOnce({ ...job, ...change });
        await expect(reconcileReplay(request)).rejects.toThrow();
    }
    expect(await Replay.findById(request.requestId).lean()).toEqual(before);
});

test('queue closure cannot substitute for a complete matching native recovery journal', async () => {
    const { request, journal } = await interrupted();
    const before = await Replay.findById(request.requestId).lean();
    await expect(reconcileReplay(request)).rejects.toThrow();
    const { _id, releaseReceipt: release, compensationReceipt: terminal } = journal;
    for (const change of [{ state: 'releasing' }, { resolvedAt: null }, { resourceType: 'BenchmarkResult' },
        { kind: 'result_invalidation' }, { phase: 'judge' }, { workloadId: 'other' },
        { admissionId: randomUUID() }, { admissionGeneration: randomUUID() }, { admissionPrincipal: 'other' },
        { recoveryId: randomUUID() }, { recoveryRequestId: 'other' }, { compensationReceipt: null }, { releaseReceipt: null },
        ...[{ event: 'different' }, { workloadId: 'other' }, { authorityGuardId: objectId() }, { verifiedAt: null }]
            .map(fields => ({ compensationReceipt: { ...terminal, ...fields } })),
        ...[{ released: false }, { releasedAt: null }, { coordinationKind: 'inference' }, { requestId: 'other' },
            { kind: 'judge' }, { principal: 'other' }, { workloadId: 'other' }, { hosts: ['other'] },
            { recoveryState: 'VERIFIED' }, { recoveryGeneration: null }, { recoveryRequired: false },
            { recoveryReceipt: { ...release.recoveryReceipt, workloadId: 'other' } },
            { recoveryReceipt: { ...release.recoveryReceipt, event: 'wrong' } }]
            .map(fields => ({ releaseReceipt: { ...release, ...fields } }))]) {
        await Authority.replaceOne({ _id }, { ...journal, ...change }, { upsert: true });
        await expect(reconcileReplay(request)).rejects.toThrow();
    }
    expect(await Replay.findById(request.requestId).lean()).toEqual(before);
});

test.each([
    { state: 'running' }, { errorCode: 'REPLAY_FAILED' }, { runtimeReleased: true },
    { grades: [{ resultId: objectId(), score: { quality_score: 8 } }] }
])('never discards an ineligible attempt %j', async change => {
    const { request, journal } = await interrupted();
    await Authority.create(journal);
    await Replay.updateOne({ _id: request.requestId }, { $set: change });
    const before = await Replay.findById(request.requestId).lean();
    await expect(reconcileReplay(request)).rejects.toThrow();
    expect(await Replay.findById(request.requestId).lean()).toEqual(before);
});

test('a grade recorded while checking the queue proof survives the concurrent settlement', async () => {
    const { request, journal, job } = await interrupted();
    await Authority.create(journal);
    const before = await Replay.findById(request.requestId).lean();
    const grades = [{ resultId: request.sources[0].resultId, score: { quality_score: 7 } }];
    getHeavyWork.mockImplementationOnce(async () => {
        await Replay.updateOne({ _id: request.requestId }, { $set: { grades } });
        return job;
    });
    await expect(reconcileReplay(request)).rejects.toThrow();
    expect(await Replay.findById(request.requestId).lean()).toMatchObject({
        state: 'uncertain', runtimeReleased: false, grades, reservations: before.reservations
    });
});
