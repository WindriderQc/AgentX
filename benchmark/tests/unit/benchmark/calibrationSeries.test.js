'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const mongoOptions = require('../../../../shared/testing/mongoOptions');

jest.mock('../../../src/services/benchmark/calibrationSeriesRequest', () => ({
    ...jest.requireActual('../../../src/services/benchmark/calibrationSeriesRequest'),
    verifyDispatch: jest.fn()
}));
jest.mock('../../../src/services/benchmark/workloadAdmissionLifecycle', () => ({ beginManagedWorkload: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeExecutionContract', () => ({ freezeJudgeConfig: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeReadiness', () => ({ resolveReadyJudgeTarget: jest.fn() }));
jest.mock('../../../src/services/benchmark/scoreCalibrationCases', () => ({ scoreCalibrationCases: jest.fn() }));

jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));
const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { beginManagedWorkload } = require('../../../src/services/benchmark/workloadAdmissionLifecycle');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { resolveReadyJudgeTarget } = require('../../../src/services/benchmark/judgeReadiness');
const { scoreCalibrationCases } = require('../../../src/services/benchmark/scoreCalibrationCases');
const { startSeries, readSeries } = require('../../../src/services/benchmark/calibrationSeries');
const { isIdentityCase, summarizeAccuracyCalibration } = require('../../../src/services/benchmark/judgeCalibration');
const { buildAccuracyCalibrationReport, loadReferenceSet } = require('../../../src/services/benchmark/judgeQualification');
const {
    buildJudgeQualificationContract, qualificationContractFingerprint
} = require('../../../src/services/benchmark/judgeQualificationContract');
const JudgeQualification = require('../../../models/JudgeQualification');

const refs = loadReferenceSet();
const judge = {
    host: 'http://judge.test:11434', model: 'test-judge:latest', num_ctx: 8192, num_predict: 800,
    timeout: 60000, think: false, temperature: 0.1, seed: 7, voting_count: 1, max_retries: 2
};
function frozen() {
    return { ...judge, execution_contract: {
        schema: 'agentx.benchmark-judge-execution/v1', num_ctx: judge.num_ctx,
        artifact: { host: judge.host, model: judge.model, hostId: 'test', digest: 'sha256:abc', runtimeFingerprint: 'runtime-a' }
    } };
}

const key = () => 'calibrate-' + randomUUID().replaceAll('-', '');
function request(seriesId, offset, count = 4) {
    return { seriesId, offset, count, judge: { ...judge }, requestId: key(), queueRequestId: randomUUID(), dispatchId: randomUUID() };
}

function perfect(cases) {
    return cases.map(item => ({
        id: item.id, category: item.category, tier: item.tier, gold_score: item.gold_score, judge_score: item.gold_score,
        diff: 0, abs_diff: 0, success: true, scoring_method: 'decomposed', identity_case: isIdentityCase(item),
        identity_full_marks: isIdentityCase(item) ? true : null, attention_check: { passed: true },
        judge_raw_response: 'private calibration evidence'
    }));
}

const release = jest.fn();
const retain = jest.fn();
let mongo;
beforeAll(async () => {
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri(), mongoOptions);
}, 30000);

beforeEach(() => {
    jest.clearAllMocks();
    resolveReadyJudgeTarget.mockResolvedValue({ ready: true, target: { host: judge.host, model: judge.model } });
    freezeJudgeConfig.mockImplementation(async () => frozen());
    scoreCalibrationCases.mockImplementation(async cases => perfect(cases));
    release.mockResolvedValue({ released: true });
    beginManagedWorkload.mockImplementation(async workloadId => ({
        workloadId, signal: new AbortController().signal, assertActive: jest.fn(), complete: release, retainForRecovery: retain
    }));
});
afterEach(async () => { await JudgeQualification.deleteMany({}); });
afterAll(async () => { await mongoose.disconnect(); await mongo.stop(); });

async function settle(seriesId) {
    const deadline = Date.now() + 5000;
    let receipt;
    do {
        receipt = await readSeries(seriesId);
        if (!['running', 'publishing'].includes(receipt.state)) return receipt;
        await pause(5);
    } while (Date.now() < deadline);
    throw new Error('Series did not settle from ' + receipt.state);
}

async function completeSeries() {
    const seriesId = key();
    let receipt;
    for (let offset = 0; offset < refs.length; offset += 4) {
        const count = Math.min(4, refs.length - offset);
        const step = request(seriesId, offset, count);
        expect(await JudgeQualification.countDocuments()).toBe(0);
        await startSeries(step);
        receipt = await settle(seriesId);
        expect(receipt).toMatchObject({
            seriesId, offset: offset + count, total: refs.length,
            state: offset + count === refs.length ? 'completed' : 'ready'
        });
        expect(receipt.steps.at(-1)).toMatchObject({
            requestId: step.requestId, queueRequestId: step.queueRequestId, dispatchId: step.dispatchId,
            offset, count, runtimeReleased: true
        });
        expect(JSON.stringify(receipt)).not.toMatch(/private calibration evidence|judge_score|gold_score/);
        await startSeries(step);
        expect(scoreCalibrationCases).toHaveBeenCalledTimes(receipt.steps.length);
    }
    expect(await JudgeQualification.countDocuments()).toBe(1);
    return JudgeQualification.findById(receipt.qualificationId).lean();
}

test('four-case slices publish one full qualification with the same ordering and metrics as a single pass', async () => {
    const record = await completeSeries();
    const results = perfect(refs);
    const summary = summarizeAccuracyCalibration(results, refs.length);
    const expected = buildAccuracyCalibrationReport({
        host: judge.host, model: judge.model, numCtx: judge.num_ctx, results, summary, calibrationSet: refs
    });
    expect(record).toMatchObject({
        qualified: true, failed: [], reference_count: refs.length, reference_fingerprint: expected.reference_fingerprint,
        scorer_version: expected.scorer_version,
        qualification_contract_fingerprint: qualificationContractFingerprint(buildJudgeQualificationContract(frozen())),
        metrics: {
            total: refs.length, scored: refs.length, mae: expected.mae, correlation: expected.correlation,
            agreement_rate: expected.agreement_rate, ordering_ties_half: expected.ordering.accuracy_ties_half,
            identity: expected.identity, attention: expected.attention
        }
    });
    expect(record.cases.map(row => row.id)).toEqual(refs.map(row => row.id));
    expect(record.cases[0].diagnostics.judge_raw_response).toBe('private calibration evidence');
    expect(scoreCalibrationCases.mock.calls.flatMap(([cases]) => cases)).toEqual(refs);
    expect(beginManagedWorkload).toHaveBeenCalledTimes(Math.ceil(refs.length / 4));
    expect(release).toHaveBeenCalledTimes(beginManagedWorkload.mock.calls.length);
}, 15000);

test('a failed attention check in the first slice survives all later successes', async () => {
    scoreCalibrationCases.mockImplementationOnce(async cases => {
        const rows = perfect(cases);
        rows[0].attention_check.passed = false;
        return rows;
    });
    const record = await completeSeries();
    expect(record).toMatchObject({ qualified: false, failed: ['attention'], metrics: { attention: { failed: 1 } } });
    expect(record.cases[0].attention_passed).toBe(false);
}, 15000);

test('neither a new dispatch at a stale offset nor a gap can select which references count', async () => {
    const seriesId = key();
    const first = request(seriesId, 0, 1);
    await startSeries(first);
    expect(await settle(seriesId)).toMatchObject({ state: 'ready', offset: 1 });
    await expect(startSeries(request(seriesId, 0))).rejects.toThrow();
    await expect(startSeries(request(seriesId, 2))).rejects.toThrow();
    await expect(startSeries({ ...first, dispatchId: randomUUID() })).rejects.toThrow();
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('an uncertain release blocks further scoring and cannot publish even when the cases passed', async () => {
    const seriesId = key();
    release.mockRejectedValueOnce(new Error('release receipt lost'));
    await startSeries(request(seriesId, 0));
    const receipt = await settle(seriesId);
    expect(receipt.state).toBe('uncertain');
    expect(receipt.steps[0].runtimeReleased).toBe(false);
    expect(retain).toHaveBeenCalledTimes(1);
    await expect(startSeries(request(seriesId, receipt.offset))).rejects.toThrow();
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('concurrent retries cannot execute the same slice twice', async () => {
    const step = request(key(), 0);
    await Promise.all([startSeries(step), startSeries(step)]);
    const receipt = await settle(step.seriesId);
    expect(receipt.steps).toHaveLength(1);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
});

test('a refused admission can resume at the same offset without losing earlier results', async () => {
    const id = key();
    await startSeries(request(id, 0, 1));
    await settle(id);
    beginManagedWorkload.mockRejectedValueOnce(Object.assign(new Error('busy'), { admissionRefused: true }));
    await startSeries(request(id, 1));
    expect(await settle(id)).toMatchObject({ state: 'refused', offset: 1 });
    await startSeries(request(id, 1));
    expect(await settle(id)).toMatchObject({ state: 'ready', offset: 5 });
    expect(scoreCalibrationCases.mock.calls.flatMap(([cases]) => cases)).toEqual(refs.slice(0, 5));
});

test('changed settings, runtime or prior evidence cannot silently enter a series', async () => {
    const id = key();
    await startSeries(request(id, 0));
    await settle(id);
    const next = request(id, 4);
    await expect(startSeries({ ...next, judge: { ...judge, temperature: 0 } })).rejects.toThrow();
    const different = frozen();
    different.execution_contract.artifact.runtimeFingerprint = 'updated-runtime';
    freezeJudgeConfig.mockResolvedValueOnce(different);
    await startSeries(next);
    expect(await settle(id)).toMatchObject({ state: 'refused', offset: 4 });
    const Series = require('../../../models/JudgeCalibrationSeries');
    await Series.updateOne({ _id: id }, { $set: { 'results.0.judge_score': 6 } });
    await expect(startSeries(request(id, 4))).rejects.toThrow();
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('a lost final acknowledgement recovers the same record without a second run', async () => {
    const record = await completeSeries();
    const Series = require('../../../models/JudgeCalibrationSeries');
    const doc = await Series.findOneAndUpdate({ publicationId: record._id }, { $set: { state: 'publishing' } }).lean();
    const { requestId, queueRequestId, dispatchId, offset, count } = doc.steps.at(-1);
    const receipt = await startSeries({ seriesId: doc._id, requestId, queueRequestId, dispatchId, offset, count, judge });
    expect(receipt).toMatchObject({ state: 'completed', qualificationId: String(record._id) });
    expect(await JudgeQualification.countDocuments()).toBe(1);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(Math.ceil(refs.length / 4));
}, 15000);


test('only a new dispatch after both termination proofs can repeat an unscored identity failure', async () => {
    const id = key();
    await startSeries(request(id, 0, 1));
    await settle(id);
    scoreCalibrationCases.mockRejectedValueOnce(Object.assign(new Error('no identity'), {
        code: 'JUDGE_EXECUTION_CONTRACT_MISMATCH'
    }));
    const failed = request(id, 1, 2);
    await startSeries(failed);
    expect(await settle(id)).toMatchObject({ state: 'failed', offset: 1 });
    expect(await startSeries(failed)).toMatchObject({ state: 'failed', offset: 1 });
    const retry = request(id, 1, 2);
    const closed = { id: failed.queueRequestId, key: failed.requestId, dispatchId: failed.dispatchId, state: 'failed',
        releaseReceipt: { state: 'failed', operationId: failed.dispatchId, authority: 'operator-attestation',
            confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED', receiptSha256: '2'.repeat(64) } };
    for (const change of [{ releaseReceipt: null }, { state: 'uncertain' }, { dispatchId: randomUUID() }]) {
        getHeavyWork.mockResolvedValueOnce({ ...closed, ...change });
        await expect(startSeries(retry)).rejects.toMatchObject({ code: 'CALIBRATION_RELEASE_UNKNOWN' });
    }
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
    getHeavyWork.mockResolvedValueOnce(closed);
    await startSeries(retry);
    const done = await settle(id);
    expect(done).toMatchObject({ state: 'ready', offset: 3 });
    expect(done.steps.map(s => s.state)).toEqual(['completed', 'failed', 'completed']);
    expect(scoreCalibrationCases.mock.calls[2][0]).toEqual(refs.slice(1, 3));
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('a failed slice for any other cause stays closed', async () => {
    const id = key();
    await startSeries(request(id, 0, 1));
    await settle(id);
    scoreCalibrationCases.mockRejectedValueOnce(new Error('other'));
    await startSeries(request(id, 1, 1));
    await settle(id);
    await expect(startSeries(request(id, 1, 1))).rejects.toMatchObject({ code: 'CALIBRATION_SERIES_CONFLICT' });
    expect(getHeavyWork).not.toHaveBeenCalled();
});
