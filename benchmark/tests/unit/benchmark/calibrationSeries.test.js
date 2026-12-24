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
jest.mock('../../../src/services/benchmark/modelWarmup', () => ({ warmupModel: jest.fn() }));
jest.mock('../../../src/services/scoring/judgeRequestIdentity', () => ({
    enterJudgeInference: jest.fn(), judgeRequestIdentity: jest.fn()
}));
const { warmupModel } = require('../../../src/services/benchmark/modelWarmup');
const { enterJudgeInference, judgeRequestIdentity } = require('../../../src/services/scoring/judgeRequestIdentity');
jest.mock('../../../src/services/benchmark/scoreCalibrationCases', () => ({ scoreCalibrationCases: jest.fn() }));

jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));
const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { beginManagedWorkload } = require('../../../src/services/benchmark/workloadAdmissionLifecycle');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { resolveReadyJudgeTarget } = require('../../../src/services/benchmark/judgeReadiness');
const { scoreCalibrationCases } = require('../../../src/services/benchmark/scoreCalibrationCases');
const { startSeries, readSeries, reconcileSeries } = require('../../../src/services/benchmark/calibrationSeries');
const { suiteFor } = require('../../../src/services/benchmark/calibrationDiagnosticSuite');
const { intentHash } = require('../../../src/services/benchmark/calibrationSeriesRequest');
const Authority = require('../../../models/BenchmarkAuthorityReconciliation');
const Series = require('../../../models/JudgeCalibrationSeries');
const { isIdentityCase, summarizeAccuracyCalibration } = require('../../../src/services/benchmark/judgeCalibration');
const { buildAccuracyCalibrationReport, loadReferenceSet, listQualifications, qualifiedReplayRecords, recordAccuracyCalibration } =
    require('../../../src/services/benchmark/judgeQualification');
const { CANDIDATE_SCORER_VERSION, usingCandidateRubric } = require('../../../src/services/scoring/candidateRubric');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const {
    buildJudgeQualificationContract, qualificationContractFingerprint
} = require('../../../src/services/benchmark/judgeQualificationContract');
const JudgeQualification = require('../../../models/JudgeQualification');

const refs = loadReferenceSet();
const judge = {
    host: 'http://judge.test:11434', model: 'test-judge:latest', num_ctx: 8192, num_predict: 800,
    timeout: 60000, think: false, temperature: 0.1, seed: 7, voting_count: 1, max_retries: 2
};
const candidateJudge = { ...judge, scorerVersion: CANDIDATE_SCORER_VERSION };
const transferJudge = { ...candidateJudge, diagnosticSuite: 'transfer-v1' };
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
    enterJudgeInference.mockResolvedValue({ release: jest.fn() });
    judgeRequestIdentity.mockReturnValue({ workloadAdmissionId: 'live-id', workloadGeneration: 'live-generation' });
    warmupModel.mockResolvedValue({ success: true });
    getHeavyWork.mockReset();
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

async function completeSeries(settings = judge) {
    const seriesId = key();
    const initialRecords = await JudgeQualification.countDocuments();
    let receipt;
    for (let offset = 0; offset < refs.length; offset += 4) {
        const count = Math.min(4, refs.length - offset);
        const step = { ...request(seriesId, offset, count), judge: settings };
        expect(await JudgeQualification.countDocuments()).toBe(initialRecords);
        await startSeries(step);
        receipt = await settle(seriesId);
        expect(receipt).toMatchObject({
            seriesId, offset: offset + count, total: refs.length,
            scorerVersion: settings.scorerVersion || SCORER_VERSION,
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
    expect(await JudgeQualification.countDocuments()).toBe(initialRecords + 1);
    return JudgeQualification.findById(receipt.qualificationId).lean();
}

test('a full candidate uses the requested rubric but cannot replace a current qualification or authorize a replay', async () => {
    const results = perfect(refs);
    const report = buildAccuracyCalibrationReport({
        host: judge.host, model: judge.model, numCtx: judge.num_ctx, results,
        summary: summarizeAccuracyCalibration(results, refs.length), calibrationSet: refs
    });
    const active = await recordAccuracyCalibration({ ...report, judge_config: frozen() });
    const observed = [];
    scoreCalibrationCases.mockImplementation(async cases => {
        await Promise.resolve();
        observed.push(usingCandidateRubric());
        return perfect(cases);
    });
    const candidate = await completeSeries(candidateJudge);
    expect(observed).toEqual(Array(Math.ceil(refs.length / 4)).fill(true));
    expect(usingCandidateRubric()).toBe(false);
    expect(freezeJudgeConfig.mock.calls.every(([settings]) => !Object.hasOwn(settings, 'scorerVersion'))).toBe(true);
    expect(candidate).toMatchObject({
        qualified: true, scorer_version: CANDIDATE_SCORER_VERSION, criteria: report.qualification.criteria,
        reference_fingerprint: active.reference_fingerprint, reference_count: refs.length,
        qualification_contract_fingerprint: active.qualification_contract_fingerprint
    });
    expect(candidate.judge_config).toEqual(active.judge_config);
    const registry = await listQualifications();
    expect(registry.scorer_version).toBe(SCORER_VERSION);
    expect(registry.records.find(r => r.id === active.id).current).toMatchObject({
        status: 'qualified', decisive_record_id: active.id
    });
    expect(registry.records.find(r => r.id === String(candidate._id)).current).toMatchObject({
        status: 'unknown', causes: ['calibration_for_other_scorer_version'], decisive_record_id: null
    });
    const allowed = await qualifiedReplayRecords([active.id, String(candidate._id)].map(qualificationId => ({
        judgeHost: judge.host, judgeModel: judge.model, qualificationId
    })));
    expect([...allowed.keys()]).toEqual([active.id]);
}, 15000);

test('an admitted candidate cannot be downgraded on a retry, on resume or by editing its version', async () => {
    const id = key();
    const first = { ...request(id, 0, 1), judge: candidateJudge };
    await startSeries(first);
    expect(await settle(id)).toMatchObject({ state: 'ready', offset: 1, scorerVersion: CANDIDATE_SCORER_VERSION });
    await expect(startSeries({ ...first, judge })).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    const next = request(id, 1, 2);
    await expect(startSeries(next)).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    await Series.updateOne({ _id: id }, { $set: { scorerVersion: SCORER_VERSION } });
    await expect(startSeries({ ...next, judge: candidateJudge })).rejects.toThrow('CALIBRATION_SUITE_CHANGED');
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test.each([true, false])('transfer slices retain a redacted terminal result without publishing (attention %s)', async passed => {
    const { cases, referenceFingerprint } = suiteFor(transferJudge);
    const id = key();
    const probes = [
        { key: 'expects_yes', expected: true, answer: passed, correct: passed },
        { key: 'expects_no', expected: false, answer: false, correct: true }
    ];
    const observed = [];
    scoreCalibrationCases.mockImplementation(async batch => {
        observed.push(usingCandidateRubric());
        return perfect(batch).map(row => ({
            ...row, judge_prompt: 'private judge prompt', explanation: 'private explanation',
            attention_check: row.id === cases[0].id ? {
                passed, probes: probes.map(p => ({ ...p, question: 'private probe question' }))
            } : row.attention_check
        }));
    });
    let final;
    for (let offset = 0; offset < cases.length; offset += 2) {
        const body = { ...request(id, offset, 2), judge: transferJudge };
        await startSeries(body);
        const receipt = await settle(id);
        expect(receipt).toMatchObject({ offset: offset + 2, total: 12, referenceFingerprint, qualificationId: null,
            diagnosticSuite: 'transfer-v1', scorerVersion: CANDIDATE_SCORER_VERSION });
        expect(receipt.steps.at(-1)).toMatchObject({ runtimeReleased: true, state: 'completed' });
        if (receipt.offset < receipt.total) {
            expect(receipt.state).toBe('ready');
            expect(receipt).not.toHaveProperty('diagnostic');
        } else final = receipt;
        expect(await startSeries(body)).toEqual(receipt);
        expect(await JudgeQualification.countDocuments()).toBe(0);
    }
    expect(observed).toEqual(Array(6).fill(true));
    expect(release).toHaveBeenCalledTimes(6);
    expect(scoreCalibrationCases.mock.calls.flatMap(([batch]) => batch)).toEqual(cases);
    expect(freezeJudgeConfig.mock.calls.every(([settings]) => !Object.hasOwn(settings, 'diagnosticSuite'))).toBe(true);
    expect(final).toMatchObject({ state: 'completed', diagnostic: {
        summary: { total: 12, scored: 12, mae: 0, attention: { failed: passed ? 0 : 1 },
            qualification_counts: { absolute_error_tenths: 0 } },
        qualificationFailures: passed ? [] : ['attention']
    } });
    expect(final.diagnostic.cases.map(c => c.id)).toEqual(cases.map(c => c.id));
    const { category, gold_score } = cases[0];
    expect(final.diagnostic.cases[0]).toMatchObject({
        category, gold_score, judge_score: gold_score, scoring_method: 'decomposed', attention_passed: passed, probes
    });
    expect(JSON.stringify(final)).not.toMatch(/private|judge_prompt|judge_raw_response|test-judge|question|explanation/);
    const stored = await Series.findById(id).lean();
    expect(stored).not.toHaveProperty('publicationId');
    expect(stored.results).toHaveLength(12);
    expect(stored.results[0].judge_prompt).toBe('private judge prompt');
    const { replayJudgeProfile } = require('../../../src/services/benchmark/replayJudgeProfile');
    await expect(replayJudgeProfile(id)).rejects.toMatchObject({ statusCode: 409 });
}, 15000);

test('a transfer series cannot switch to the official set, change its fingerprint or enter publication', async () => {
    const id = key();
    const first = { ...request(id, 0, 1), judge: transferJudge };
    const next = { ...request(id, 1, 1), judge: transferJudge };
    await expect(startSeries({ ...request(key(), 0, 1), judge: transferJudge, offset: 11, count: 2 }))
        .rejects.toThrow('CALIBRATION_INVALID_RANGE');
    await startSeries(first);
    await settle(id);
    await expect(startSeries({ ...first, judge: candidateJudge })).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    await expect(startSeries({ ...next, judge: candidateJudge })).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    await Series.updateOne({ _id: id }, { $set: { referenceFingerprint: suiteFor(candidateJudge).referenceFingerprint } });
    await expect(startSeries(next)).rejects.toThrow('CALIBRATION_SUITE_CHANGED');
    await Series.updateOne({ _id: id }, { $set: { state: 'publishing', total: 1, publicationId: new mongoose.Types.ObjectId() } });
    await expect(startSeries(first)).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('four-case slices publish one full qualification with the same ordering and metrics as a single pass', async () => {
    const observed = [];
    scoreCalibrationCases.mockImplementation(async cases => {
        observed.push(usingCandidateRubric());
        return perfect(cases);
    });
    const record = await completeSeries();
    expect(observed).toEqual(Array(Math.ceil(refs.length / 4)).fill(false));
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
            qualification_counts: expected.qualification_counts,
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

test.each([judge, candidateJudge])('a failed attention check survives later successes for %j', async settings => {
    scoreCalibrationCases.mockImplementationOnce(async cases => {
        const rows = perfect(cases);
        rows[0].attention_check.passed = false;
        return rows;
    });
    const record = await completeSeries(settings);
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
    await expect(startSeries({ ...next, judge: candidateJudge })).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    const different = frozen();
    different.execution_contract.artifact.runtimeFingerprint = 'updated-runtime';
    freezeJudgeConfig.mockResolvedValueOnce(different);
    await startSeries(next);
    expect(await settle(id)).toMatchObject({ state: 'refused', offset: 4 });
    await Series.updateOne({ _id: id }, { $set: { 'results.0.judge_score': 6 } });
    await expect(startSeries(request(id, 4))).rejects.toThrow();
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(1);
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('a lost final acknowledgement recovers the same record without a second run', async () => {
    const record = await completeSeries();
    const doc = await Series.findOneAndUpdate({ publicationId: record._id }, { $set: { state: 'publishing' } }).lean();
    const { requestId, queueRequestId, dispatchId, offset, count } = doc.steps.at(-1);
    const receipt = await startSeries({ seriesId: doc._id, requestId, queueRequestId, dispatchId, offset, count, judge });
    expect(receipt).toMatchObject({ state: 'completed', qualificationId: String(record._id) });
    expect(await JudgeQualification.countDocuments()).toBe(1);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(Math.ceil(refs.length / 4));
}, 15000);

test('a legacy publication at the rounding boundary retains its original decision on acknowledgement', async () => {
    scoreCalibrationCases.mockImplementation(async cases => perfect(cases).map(c => {
        // With these references 19 errors of 1 and 24 of 1.9 give 64.6/43.
        const diff = c.gold_score > 8 ? -1 : 1.9;
        return { ...c, abs_diff: Math.abs(diff), diff, judge_score: c.gold_score + diff };
    }));
    const record = await completeSeries();
    expect(record).toMatchObject({ qualified: false, failed: ['mae'], metrics: { mae: 1.5 } });
    // Recreate the pre-upgrade acknowledgement in the disposable test database.
    await JudgeQualification.updateOne({ _id: record._id }, {
        $unset: { 'metrics.qualification_counts': 1 }, $set: { qualified: true, failed: [] }
    });
    const doc = await Series.findOneAndUpdate({ publicationId: record._id }, { $set: { state: 'publishing' } }).lean();
    const { requestId, queueRequestId, dispatchId, offset, count } = doc.steps.at(-1);
    const receipt = await startSeries({ seriesId: doc._id, requestId, queueRequestId, dispatchId, offset, count, judge });
    expect(receipt).toMatchObject({ state: 'completed', qualificationId: String(record._id) });
    expect(await JudgeQualification.findById(record._id).lean()).toMatchObject({ qualified: true, failed: [] });
    expect(await JudgeQualification.countDocuments()).toBe(1);
    expect(scoreCalibrationCases.mock.calls.flatMap(([cases]) => cases)).toEqual(refs);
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

const unknown = 'JUDGE_INFERENCE_TERMINALITY_UNKNOWN';
async function interrupted(offset = 1, code = unknown, settings = judge) {
    const step = { ...request(key(), offset, 2), judge: settings };
    if (offset) {
        await startSeries({ ...request(step.seriesId, 0, offset), judge: settings });
        await settle(step.seriesId);
    }
    scoreCalibrationCases.mockRejectedValueOnce(Object.assign(new Error('connection closed'), { code }));
    await startSeries(step);
    const pending = await settle(step.seriesId);
    expect(pending).toMatchObject({ state: 'uncertain', offset });
    expect(pending.steps.at(-1)).toMatchObject({ runtimeReleased: false, errorCode: code });
    const workloadId = 'judge-accuracy-calibration:' + step.requestId;
    const job = {
        id: step.queueRequestId, key: step.requestId, dispatchId: step.dispatchId, state: 'failed',
        title: 'Calibration ' + intentHash(step) + ' · Test', kind: 'diagnostic',
        executor: { mode: 'operator', receiptRef: 'operator/synthetic.json' },
        hosts: [judge.host], releaseReceipt: { state: 'failed', operationId: step.dispatchId,
            receiptRef: 'operator/synthetic.json',
            authority: 'operator-attestation', confirmation: 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED',
            receiptSha256: '3'.repeat(64) }
    };
    const receipt = {
        coordinationKind: 'workload', released: true, releasedAt: new Date().toISOString(),
        admissionId: randomUUID(), generation: randomUUID(), principal: 'benchmark-service',
        workloadId, requestId: workloadId, kind: 'judge', batchId: null, hosts: [judge.host],
        recoveryId: randomUUID(), recoveryGeneration: randomUUID(), recoveryOwnerId: randomUUID(),
        recoveryRequired: true, recoveryState: 'RESTORED', recoveryVersion: 4,
        recoveryReceipt: { contract: 'agentx.workload-recovery/v1', event: 'authority-restored' }
    };
    const journal = {
        resultId: 'workload:' + workloadId, workloadId, resourceType: 'BenchmarkWorkload',
        kind: 'workload_invalidation', phase: 'judge', admissionId: receipt.admissionId,
        admissionGeneration: receipt.generation, admissionPrincipal: receipt.principal,
        recoveryId: receipt.recoveryId, recoveryRequestId: 'recovery:' + workloadId,
        state: 'resolved', resolvedAt: new Date(), releaseReceipt: receipt
    };
    getHeavyWork.mockResolvedValue(job);
    return { step, pending, job, journal };
}

test('a settled transfer interruption resumes at the same transfer case without qualifying', async () => {
    const { step, journal } = await interrupted(1, unknown, transferJudge);
    await Authority.create(journal);
    await expect(reconcileSeries({ ...step, judge: candidateJudge })).rejects.toThrow('CALIBRATION_SERIES_CONFLICT');
    expect(await reconcileSeries(step)).toMatchObject({
        state: 'failed', diagnosticSuite: 'transfer-v1', offset: 1, total: 12, qualificationId: null
    });
    await startSeries({ ...request(step.seriesId, 1, 1), judge: transferJudge });
    expect(await settle(step.seriesId)).toMatchObject({ state: 'ready', offset: 2 });
    expect(scoreCalibrationCases.mock.calls.at(-1)[0]).toEqual(suiteFor(transferJudge).cases.slice(1, 2));
    expect(await JudgeQualification.countDocuments()).toBe(0);
});

test('concurrent settlements preserve the prefix, execute nothing and permit exactly one full publication', async () => {
    const { step, pending, job, journal } = await interrupted();
    await Authority.create(journal);
    const { seriesId, offset } = step;
    const before = await Series.findById(seriesId).lean();
    const [a, b] = await Promise.all([reconcileSeries(step), reconcileSeries(step)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ state: 'failed', offset, contractFingerprint: pending.contractFingerprint });
    expect(a.steps).toHaveLength(2);
    expect(a.steps[0]).toEqual(pending.steps[0]);
    expect(a.steps[1]).toMatchObject({ requestId: step.requestId, state: 'failed', runtimeReleased: true,
        errorCode: unknown, settlement: { admissionId: journal.admissionId, receiptSha256: job.releaseReceipt.receiptSha256 } });
    expect(JSON.stringify(a)).not.toMatch(/private calibration evidence|recoveryGeneration|judge_score/);
    expect(await reconcileSeries(step)).toEqual(a);
    expect(await readSeries(seriesId)).toEqual(a);
    expect((await Series.findById(seriesId).lean()).results).toEqual(before.results);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
    expect(beginManagedWorkload).toHaveBeenCalledTimes(2);
    expect(await JudgeQualification.countDocuments()).toBe(0);
    expect(warmupModel).not.toHaveBeenCalled();
    getHeavyWork.mockResolvedValueOnce({ ...job, releaseReceipt: { ...job.releaseReceipt, receiptSha256: '1'.repeat(64) } });
    await expect(startSeries(request(seriesId, offset))).rejects.toThrow('CALIBRATION_RELEASE_UNKNOWN');
    for (let cursor = offset; cursor < refs.length; cursor += 4) {
        await startSeries(request(seriesId, cursor, Math.min(4, refs.length - cursor)));
        await settle(seriesId);
    }
    const final = await readSeries(seriesId);
    expect(final).toMatchObject({ state: 'completed', offset: refs.length });
    expect(final.steps[1]).toEqual(a.steps[1]);
    expect(warmupModel).toHaveBeenCalledTimes(1);
    expect(warmupModel).toHaveBeenCalledWith(judge.host, judge.model, expect.objectContaining({
        num_ctx: judge.num_ctx, coldOnly: true, preUnloadOthers: false, strict: true,
        claimIdentity: { workloadAdmissionId: 'live-id', workloadGeneration: 'live-generation' }
    }));
    expect(await reconcileSeries(step)).toEqual(final);
    expect(await JudgeQualification.countDocuments()).toBe(1);
    const record = await JudgeQualification.findById(final.qualificationId).lean();
    expect(record.qualified).toBe(true);
    expect(record.cases.map(row => row.id)).toEqual(refs.map(row => row.id));
    expect(scoreCalibrationCases.mock.calls.slice(2).flatMap(([cases]) => cases)).toEqual(refs.slice(offset));
}, 15000);

test('an ambiguous warmup keeps the new dispatch fenced without attempting a verdict', async () => {
    const { step, journal } = await interrupted();
    await Authority.create(journal);
    await reconcileSeries(step);
    const releaseTurn = jest.fn();
    enterJudgeInference.mockResolvedValueOnce({ release: releaseTurn });
    warmupModel.mockRejectedValueOnce(Object.assign(new Error('lost warmup'), {
        retainAdmission: true, code: 'OLLAMA_WARMUP_TERMINALITY_UNKNOWN'
    }));
    await startSeries(request(step.seriesId, step.offset, 1));
    expect(await settle(step.seriesId)).toMatchObject({ state: 'uncertain', offset: step.offset });
    expect(releaseTurn).toHaveBeenCalledTimes(1);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
    expect(retain).toHaveBeenCalledTimes(2);
});

test('settlement requires the original request and a matching closed operator dispatch', async () => {
    const { step, pending, job, journal } = await interrupted();
    await Authority.create(journal);
    for (const change of [{ requestId: key() }, { queueRequestId: randomUUID() }, { dispatchId: randomUUID() },
        { count: 1 }, { offset: 0 }, { judge: { ...judge, seed: 8 } }]) {
        await expect(reconcileSeries({ ...step, ...change })).rejects.toThrow();
    }
    for (const change of [{ state: 'uncertain' }, { key: key() }, { dispatchId: randomUUID() },
        { title: 'Calibration ' + '0'.repeat(64) }, { hosts: [judge.host, 'http://other.test'] },
        { kind: 'inference' }, { executor: { mode: 'automated' } }, { releaseReceipt: null },
        { releaseReceipt: { ...job.releaseReceipt, operationId: randomUUID() } },
        { releaseReceipt: { ...job.releaseReceipt, receiptRef: 'operator/unrelated.json' } },
        { releaseReceipt: { ...job.releaseReceipt, confirmation: 'PENDING' } },
        { releaseReceipt: { ...job.releaseReceipt, receiptSha256: 'invalid' } }]) {
        getHeavyWork.mockResolvedValue({ ...job, ...change });
        await expect(reconcileSeries(step)).rejects.toThrow();
    }
    expect(await readSeries(step.seriesId)).toEqual(pending);
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
});

test('queue closure alone or a mismatched native recovery journal never releases the slice', async () => {
    const { step, pending, journal } = await interrupted();
    await expect(reconcileSeries(step)).rejects.toThrow();
    const record = await Authority.create(journal);
    const receipt = journal.releaseReceipt;
    for (const change of [{ state: 'releasing' }, { resolvedAt: null }, { admissionId: randomUUID() }, { admissionGeneration: randomUUID() },
        { admissionPrincipal: 'different-owner' }, { recoveryId: randomUUID() }, { releaseReceipt: null },
        ...[{ released: false }, { releasedAt: null }, { coordinationKind: 'inference' }, { requestId: randomUUID() },
            { kind: 'benchmark' }, { principal: 'different-owner' }, { workloadId: 'other' },
            { hosts: ['http://other.test'] }, { recoveryState: 'VERIFIED' },
            { recoveryReceipt: { ...receipt.recoveryReceipt, event: 'workload-terminal' } }]
            .map(fields => ({ releaseReceipt: { ...receipt, ...fields } }))]) {
        await Authority.updateOne({ _id: record._id }, { $set: { ...journal, ...change } });
        await expect(reconcileSeries(step)).rejects.toThrow();
    }
    expect(await readSeries(step.seriesId)).toEqual(pending);
    await expect(startSeries(request(step.seriesId, step.offset))).rejects.toThrow();
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
});

test.each([[0, unknown], [1, 'RUNTIME_INFERENCE_ADMISSION_LOST']])(
    'settlement refuses offset %i and error %s even with both proofs', async (offset, code) => {
        const { step, pending, journal } = await interrupted(offset, code);
        await Authority.create(journal);
        await expect(reconcileSeries(step)).rejects.toThrow();
        expect(await readSeries(step.seriesId)).toEqual(pending);
    });

test('settlement cannot discard evidence from a scored attempt or approve a changed prefix', async () => {
    const { step, journal } = await interrupted();
    await Authority.create(journal);
    const filter = { _id: step.seriesId };
    await Series.updateOne(filter, { $set: { 'steps.1.resultsFingerprint': '4'.repeat(64) } });
    await expect(reconcileSeries(step)).rejects.toThrow();
    await Series.updateOne(filter, { $unset: { 'steps.1.resultsFingerprint': 1 }, $set: { 'results.0.judge_score': 6 } });
    await expect(reconcileSeries(step)).rejects.toThrow();
    expect(await readSeries(step.seriesId)).toMatchObject({ state: 'uncertain', offset: 1 });
    expect(scoreCalibrationCases).toHaveBeenCalledTimes(2);
});

describe('planned calibration dispatches', () => {
    const { fingerprint } = require('../../../../shared/workerContract');
    const { currentReferenceFingerprint } = require('../../../src/services/benchmark/judgeQualification');
    const inventory = require('../../../src/services/benchmark/calibrationPlacementInventory');
    const pin = { model: 'resident:fixture', contextSize: 4096, digest: 'sha256:' + '3'.repeat(64) };
    const a = { ...judge, host: 'http://192.0.2.11:11435', model: 'example:a' };
    const b = { ...judge, host: 'http://192.0.2.12:11435', model: 'example:b' };
    const artifact = settings => ({
        host: settings.host, model: settings.model, hostId: settings.model.slice(-1),
        digest: 'sha256:' + settings.model.slice(-1).repeat(64), runtimeFingerprint: 'e'.repeat(64)
    });
    const freeze = settings => ({ ...settings, execution_contract: {
        ...frozen().execution_contract, artifact: artifact(settings)
    } });
    const contract = settings => qualificationContractFingerprint(buildJudgeQualificationContract(freeze(settings)));
    let checkPin;
    beforeEach(() => {
        checkPin = jest.spyOn(inventory, 'checkPlacementPin').mockResolvedValue(pin);
        resolveReadyJudgeTarget.mockImplementation(async target => ({ ready: true, target }));
        freezeJudgeConfig.mockImplementation(async settings => freeze(settings));
    });
    afterEach(() => jest.restoreAllMocks());

    test.each(['pin', 'contract', 'references'])('rejects %s drift before the first model call', async field => {
        const proof = { contractFingerprint: contract(a), referenceFingerprint: currentReferenceFingerprint(),
            pinFingerprint: fingerprint(pin), resourceFingerprint: fingerprint([]), scorerVersion: SCORER_VERSION };
        if (field === 'pin') checkPin.mockResolvedValue(null);
        if (field === 'contract') proof.contractFingerprint = '0'.repeat(64);
        if (field === 'references') proof.referenceFingerprint = '0'.repeat(64);
        const body = { ...request(key(), 0, 1), judge: { ...a, placement: proof } };
        await startSeries(body);
        const saved = await settle(body.seriesId);
        expect(saved).toMatchObject({ state: 'refused', offset: 0 });
        expect(saved.steps[0]).toMatchObject({ runtimeReleased: true, errorCode: 'CALIBRATION_PLACEMENT_CHANGED' });
        expect(scoreCalibrationCases).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
    });

    test.each([true, false])('a planned diagnostic checks its own suite inside admission (matching %s)', async matched => {
        const suite = suiteFor(transferJudge);
        const placement = { contractFingerprint: contract(a),
            referenceFingerprint: matched ? suite.referenceFingerprint : currentReferenceFingerprint(),
            pinFingerprint: fingerprint(pin), resourceFingerprint: fingerprint([]), scorerVersion: CANDIDATE_SCORER_VERSION };
        const body = { ...request(key(), 0, 1), judge: { ...transferJudge, ...a, placement } };
        await startSeries(body);
        const saved = await settle(body.seriesId);
        expect(saved).toMatchObject({
            state: matched ? 'ready' : 'refused', offset: matched ? 1 : 0, total: 12, diagnosticSuite: 'transfer-v1'
        });
        expect(scoreCalibrationCases).toHaveBeenCalledTimes(matched ? 1 : 0);
        expect(checkPin).toHaveBeenCalledTimes(matched ? 1 : 0);
        expect(release).toHaveBeenCalledTimes(1);
    });

    test('two planned candidate slices can be in flight together and commit to separate series', async () => {
        const rows = [a, b];
        const judges = rows.map(({ host, ...settings }, i) => ({
            settings: { ...settings, scorerVersion: CANDIDATE_SCORER_VERSION },
            digest: artifact(rows[i]).digest.slice(7)
        }));
        const hosts = rows.map((row, i) => ({ host: row.host, hostId: artifact(row).hostId, resourceIds: [],
            targets: judges.map((j, k) => i !== k ? { reason: 'model_missing' } :
                { judge: { ...j.settings, host: row.host }, contractFingerprint: contract(row), pin }) }));
        jest.spyOn(inventory, 'placementInventory').mockResolvedValue({ hosts, jobs: [], observedAt: new Date().toISOString() });
        const { planPlacement, nextSlices } = require('../../../src/services/benchmark/calibrationPlacement');
        const { plan } = await planPlacement({ campaignId: key(), hostIds: ['a', 'b'], judges, estimatedMinutes: 28 });
        const { intents } = await nextSlices(plan);
        expect(intents).toHaveLength(2);
        const calls = [];
        const gate = Promise.withResolvers();
        scoreCalibrationCases.mockImplementation(async (cases, config) => {
            calls.push([config.host, usingCandidateRubric()]);
            await gate.promise;
            return perfect(cases);
        });
        const bodies = intents.map(({ body }) => ({ ...body, queueRequestId: randomUUID(), dispatchId: randomUUID() }));
        try {
            await Promise.all(bodies.map(startSeries));
            for (let n = 0; n < 100 && calls.length < 2; n++) await pause(10);
            expect(calls.sort()).toEqual(rows.map(r => [r.host, true]));
            expect(release).not.toHaveBeenCalled();
            const active = await nextSlices(plan);
            expect(active.intents).toEqual([]);
            expect(active.lanes.map(l => l.nativeState)).toEqual(['running', 'running']);
        } finally {
            gate.resolve();
            await Promise.all(bodies.map(body => settle(body.seriesId)));
        }
        for (const body of bodies) {
            const current = await readSeries(body.seriesId);
            expect(current).toMatchObject({ offset: 1, state: 'ready', contractFingerprint: body.judge.placement.contractFingerprint });
            expect(current.steps[0]).toMatchObject({ dispatchId: body.dispatchId, runtimeReleased: true });
        }
        expect(release).toHaveBeenCalledTimes(2);
        expect(freezeJudgeConfig.mock.calls.every(([s]) => !Object.hasOwn(s, 'placement'))).toBe(true);
    });
});
