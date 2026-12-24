'use strict';

const crypto = require('node:crypto');
jest.mock('../../../src/services/benchmark/blindQualification', () => ({
    CONTROL_PURPOSE: 'numeric-blind-qualification-v2',
    currentBlindQualification: jest.fn(async () => 'verified')
}));
jest.mock('../../../src/services/benchmark/blindQualificationControls', () => ({
    runBlindControls: jest.fn(async () => ({ readings: [], suiteFingerprint: 'active' })),
    passesBlindControls: jest.fn(() => true)
}));
const { currentBlindQualification, CONTROL_PURPOSE } = require('../../../src/services/benchmark/blindQualification');
const { runBlindControls, passesBlindControls } = require('../../../src/services/benchmark/blindQualificationControls');
const Replay = require('../../../models/BenchmarkGradeReplay');
const Result = require('../../../models/BenchmarkResult');
const Prompt = require('../../../models/BenchmarkPrompt');
const Batch = require('../../../models/BenchmarkBatch');
const { getHeavyWork } = require('../../../src/clients/coreHeavyQueue');
const { beginManagedWorkload } = require('../../../src/services/benchmark/workloadAdmissionLifecycle');
const { resolveBatchAdmissionScope } = require('../../../src/services/benchmark/batchAdmissionScope');
const { replayJudgeProfile } = require('../../../src/services/benchmark/replayJudgeProfile');
const { claimReplayJudge } = require('../../../src/services/benchmark/replayJudgeClaim');
const { replayGrade } = require('../../../src/services/benchmark/gradeReplay');
const { candidateControlJudge, listQualifications, qualifiedReplayRecords } = require('../../../src/services/benchmark/judgeQualification');
const { CANDIDATE_SCORER_VERSION, usingCandidateRubric } = require('../../../src/services/scoring/candidateRubric');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { intentHash, validateRequest, judgeFor } = require('../../../src/services/benchmark/gradeReplayRequest');
const { startReplay, execute, readReplay } = require('../../../src/services/benchmark/gradeReplayJobs');
const { compare } = require('../../../src/services/benchmark/gradeReplayComparison');

jest.mock('../../../src/clients/coreHeavyQueue', () => ({ getHeavyWork: jest.fn() }));
jest.mock('../../../src/services/benchmark/gradeReplay', () => ({ replayGrade: jest.fn(), validateSource: jest.fn() }));
jest.mock('../../../src/services/benchmark/workloadAdmissionLifecycle', () => ({ beginManagedWorkload: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeQualification', () => ({
    candidateControlJudge: jest.fn(), qualifiedReplayRecords: jest.fn(), listQualifications: jest.fn(), getQualificationRecord: async () => ({ judge_host: 'host', judge_model: 'grader' }),
    assessJudgeCategories: async () => ({ math: { status: 'validated', record_id: 'a'.repeat(24) } })
}));
jest.mock('../../../src/services/benchmark/judgeQualificationContract', () => ({
    buildJudgeQualificationContract: c => c.contract, qualificationContractFingerprint: c => c?.key
}));
jest.mock('../../../src/services/benchmark/judgeReadiness', () => ({ resolveReadyJudgeTarget: async () => ({ ready: true }) }));
jest.mock('../../../src/services/benchmark/judgeExecutionContract', () => ({ freezeJudgeConfig: async c => ({ ...c }) }));
jest.mock('../../../src/services/benchmark/batchAdmissionScope', () => ({ resolveBatchAdmissionScope: jest.fn() }));
jest.mock('../../../src/services/benchmark/replayJudgeProfile', () => ({ replayJudgeProfile: jest.fn() }));
jest.mock('../../../src/services/benchmark/replayJudgeClaim', () => ({ claimReplayJudge: jest.fn() }));

const contract = { key: 'c'.repeat(64) };
const item = { resultId: '1'.repeat(24), promptId: '2'.repeat(24), batchId: '3'.repeat(24),
    promptFingerprint: 'd'.repeat(64), cohort: 'f'.repeat(64), model: 'contender', host: 'local', think: false,
    responseSha256: crypto.createHash('sha256').update('text').digest('hex') };
const request = { requestId: 'small-' + 'b'.repeat(32), dispatchId: crypto.randomUUID(), queueRequestId: crypto.randomUUID(),
    qualificationId: 'a'.repeat(24), qualificationFingerprint: contract.key, scorerVersion: SCORER_VERSION, sources: [item] };
const qual = { id: request.qualificationId, judge_model: 'grader', current: { status: 'qualified', decisive_record_id: request.qualificationId },
    judge_config: { model: 'grader', host: 'host', contract }, reference_fingerprint: 'abc',
    qualification_contract_fingerprint: contract.key, qualification_contract: contract, reference_source: 'authored_calibration_set',
    qualified: true, failed: [], scorer_version: SCORER_VERSION };
const registry = { records: [qual], reference_fingerprint: 'abc' };
const original = { _id: item.resultId, prompt_category: 'math', scoring_type: 'math', scorer_version: 'older', quality_score: 3 };
const queue = { id: request.queueRequestId, key: request.requestId, dispatchId: request.dispatchId,
    state: 'dispatching', notBefore: new Date(0), startBefore: new Date(9e13), reservation: { start: new Date(0), end: new Date(9e13) },
    hosts: ['host'], title: 'Replay ' + intentHash(request), executor: { mode: 'operator' }, kind: 'diagnostic' };
let lifecycle, record;
beforeEach(() => {
    jest.clearAllMocks();
    record = null;
    lifecycle = { sharedHosts: ['host'], assertActive: jest.fn(), signal: new AbortController().signal,
        complete: jest.fn(async () => ({ released: true })), retainForRecovery: jest.fn() };
    getHeavyWork.mockResolvedValue(queue);
    listQualifications.mockResolvedValue(registry);
    resolveBatchAdmissionScope.mockResolvedValue({ hosts: ['host'], sharedHosts: ['host'], kind: 'benchmark' });
    beginManagedWorkload.mockResolvedValue(lifecycle);
    replayGrade.mockResolvedValue({ quality_score: 9, scoring_method: 'reference', judge_prompt: 'private' });
    for (const [model, value] of [[Result, original], [Prompt, { _id: item.promptId }], [Batch, { _id: item.batchId }]]) {
        jest.spyOn(model, 'find').mockReturnValue({ lean: async () => [value] });
    }
    jest.spyOn(Result, 'updateOne').mockImplementation(() => { throw Error('source write'); });
    jest.spyOn(Replay, 'createIndexes').mockResolvedValue([]);
    jest.spyOn(Replay, 'findById').mockImplementation(() => ({ lean: async () => record }));
    jest.spyOn(Replay, 'create').mockImplementation(async doc => (record = doc));
    jest.spyOn(Replay, 'updateOne').mockImplementation(async (_, change) => {
        record = { ...record, ...change.$set };
        return { matchedCount: 1 };
    });
});
afterEach(() => jest.restoreAllMocks());

test('commits after native release, reads once by identity and keeps raw grades private', async () => {
    expect((await startReplay(request)).state).toBe('running');
    await new Promise(setImmediate);
    expect(lifecycle.complete).toHaveBeenCalledTimes(1);
    expect(lifecycle.complete.mock.invocationCallOrder[0]).toBeLessThan(Replay.updateOne.mock.invocationCallOrder[0]);
    const result = await readReplay(request.requestId);
    expect(result).toMatchObject({ state: 'completed', runtimeReleased: true, grades: [{ quality_score: 9 }] });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(record.grades[0]).toMatchObject({ originalScore: 3, originalScorer: 'older' });
    expect(await startReplay(request)).toEqual(result);
    await expect(startReplay({ ...request, dispatchId: crypto.randomUUID() })).rejects.toMatchObject({ statusCode: 409 });
    expect(replayGrade).toHaveBeenCalledTimes(1);
    expect(Result.updateOne).not.toHaveBeenCalled();
});

test('mismatched selection, dispatch or closed time window cannot admit work', async () => {
    for (const change of [{ title: 'other' }, { dispatchId: 'other' }, { hosts: ['other'] }, { startBefore: new Date(0) }]) {
        getHeavyWork.mockResolvedValueOnce({ ...queue, ...change });
        await expect(startReplay(request)).rejects.toMatchObject({ code: 'REPLAY_DISPATCH_MISMATCH' });
    }
    expect(beginManagedWorkload).not.toHaveBeenCalled();
});

test('the selection binds response, grading, mode and source, and never accepts extra input', () => {
    expect(intentHash(request)).not.toBe(intentHash({ ...request, sources: [{ ...item, think: true }] }));
    for (const body of [{ ...request, response: 'override' }, { ...request, sources: [item, item] },
        { ...request, sources: [] }, { ...request, sources: [{ ...item, model: '' }] }]) {
        expect(() => validateRequest(body)).toThrow();
    }
});

test('only the named supplement changes the approved intent, with the original request format still accepted', async () => {
    const supplement = { ...request, purpose: 'numeric-reasoning-v2' };
    const legacy = { qualificationFingerprint: contract.key, qualificationId: request.qualificationId,
        scorerVersion: SCORER_VERSION, sources: [Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1))] };
    expect(intentHash(request)).toBe(crypto.createHash('sha256').update(JSON.stringify(legacy)).digest('hex'));
    expect(intentHash(supplement)).not.toBe(intentHash(request));
    for (const purpose of [null, '', 'numeric-reasoning-v1', true, [], {}]) {
        expect(() => validateRequest({ ...request, purpose })).toThrow('REPLAY_INVALID_REQUEST');
    }
    await expect(startReplay(supplement)).rejects.toMatchObject({ code: 'REPLAY_DISPATCH_MISMATCH' });
    expect(beginManagedWorkload).not.toHaveBeenCalled();
});

test('reserves reasoning once per result across qualifications, never rewriting the original', async () => {
    const supplement = { ...request, purpose: 'numeric-reasoning-v2' };
    const native = { ...original, scorer_version: SCORER_VERSION, execution_target: { fingerprint: 'target' } };
    Result.find.mockReturnValue({ lean: async () => [native] });
    getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(supplement) });
    expect(await startReplay(supplement)).toMatchObject({ state: 'running', purpose: supplement.purpose });
    await new Promise(setImmediate);
    const reservations = [item.resultId + '/' + supplement.purpose];
    expect(record).toMatchObject({ reservations, purpose: supplement.purpose, state: 'completed',
        grades: [{ sourceFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
    expect(replayGrade).toHaveBeenCalledWith(expect.objectContaining({ base: native, purpose: supplement.purpose }));
    expect(await startReplay(supplement)).toMatchObject({ state: 'completed', purpose: supplement.purpose });
    await expect(startReplay(request)).rejects.toMatchObject({ code: 'REPLAY_ID_CONFLICT' });
    const changed = { ...supplement, requestId: 'second-' + 'a'.repeat(32), qualificationFingerprint: 'b'.repeat(64) };
    getHeavyWork.mockResolvedValue({ ...queue, key: changed.requestId, title: 'Replay ' + intentHash(changed) });
    Replay.findById.mockImplementation(() => ({ lean: async () => null }));
    Replay.create.mockRejectedValueOnce(Object.assign(new Error('already claimed'), { code: 11000 }));
    expect(await startReplay(changed)).toMatchObject({ state: 'refused', errorCode: 'REPLAY_ALREADY_RESERVED' });
    expect(Replay.create.mock.calls[1][0].reservations).toEqual(reservations);
    expect(replayGrade).toHaveBeenCalledTimes(1);
    expect(Result.updateOne).not.toHaveBeenCalled();
});

test('rereads the active historical overlay before publication and refuses an evidence change', async () => {
    const current = require('../../../src/services/benchmark/currentReplays');
    const supplement = { ...request, purpose: 'numeric-reasoning-v2' };
    const fields = { quality_score: 10, scoring_method: 'deterministic' };
    const old = { ...original, execution_target: { fingerprint: 'target' } };
    Result.find.mockReturnValue({ lean: async () => [old] });
    getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(supplement) });
    const lookup = jest.spyOn(current, 'currentReplays').mockResolvedValueOnce([{ id: old._id, fields }])
        .mockResolvedValueOnce([{ id: old._id, fields: { ...fields, quality_score: 1 } }]);
    await execute(supplement);
    expect(lookup).toHaveBeenCalledWith([old._id]);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(replayGrade).toHaveBeenCalledWith(expect.objectContaining({ base: fields, row: old }));
    expect(record).toMatchObject({ state: 'failed', runtimeReleased: true, errorCode: 'REPLAY_SOURCE_CHANGED' });
    expect(record.grades).toBeUndefined();
});

test('only an independent, currently qualified record may grade the exact categories', async () => {
    await expect(judgeFor({ ...request, sources: [{ ...item, model: 'grader:other' }] })).rejects.toThrow('INDEPENDENT');
    await expect(judgeFor(request, ['absent'])).rejects.toThrow('CATEGORY');
    listQualifications.mockResolvedValueOnce({ ...registry, records: [{ ...qual, failed: ['attention'] }] });
    await expect(judgeFor(request)).rejects.toThrow('QUALIFIED');
});

test('a judge failure publishes no score and retains a released failure receipt', async () => {
    replayGrade.mockRejectedValueOnce(Object.assign(new Error('failure'), { code: 'GRADE_REPLAY_SCORE' }));
    await execute(request);
    expect(record).toMatchObject({ state: 'failed', runtimeReleased: true });
    expect(record.grades).toBeUndefined();
});

test('a refused non-shared grant never starts inference', async () => {
    lifecycle.sharedHosts = [];
    await execute(request);
    expect(record).toMatchObject({ state: 'refused', runtimeReleased: true });
    expect(claimReplayJudge).not.toHaveBeenCalled();
    expect(replayGrade).not.toHaveBeenCalled();
});

describe('temporary replay judge', () => {
    const temporaryJudge = { seriesId: 'calibration-' + 'e'.repeat(32), profileFingerprint: '7'.repeat(64) };
    const job = { ...request, temporaryJudge };
    const profile = { ...temporaryJudge, state: 'completed', qualificationId: request.qualificationId,
        contractFingerprint: contract.key, host: 'host', model: 'grader', contextSize: 4096, slotFree: true };
    const scope = { kind: 'benchmark', hosts: ['host'], sharedHosts: [] };
    const restoration = { restored: true, snapshotIdentity: '8'.repeat(64) };
    const qualified = { ...qual, judge_config: { ...qual.judge_config, num_ctx: profile.contextSize } };
    let claim;

    beforeEach(() => {
        lifecycle.sharedHosts = [];
        claim = { assertActive: jest.fn(), release: jest.fn(async () => restoration), drain: jest.fn() };
        getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(job) });
        listQualifications.mockResolvedValue({ ...registry, records: [qualified] });
        resolveBatchAdmissionScope.mockResolvedValue(scope);
        replayJudgeProfile.mockResolvedValue(profile);
        claimReplayJudge.mockResolvedValue(claim);
    });

    test('only a closed series and profile selection can authorize this distinct queue intent', async () => {
        expect(() => validateRequest(job)).not.toThrow();
        expect(intentHash(job)).not.toBe(intentHash(request));
        for (const change of [{ seriesId: 'other-' + 'e'.repeat(32) }, { profileFingerprint: '9'.repeat(64) }]) {
            const changed = { ...job, temporaryJudge: { ...temporaryJudge, ...change } };
            expect(intentHash(changed)).not.toBe(intentHash(job));
            await expect(startReplay(changed)).rejects.toMatchObject({ code: 'REPLAY_DISPATCH_MISMATCH' });
        }
        for (const selection of [null, true, [], {}, { seriesId: temporaryJudge.seriesId },
            { ...temporaryJudge, seriesId: 'invalid' }, { ...temporaryJudge, profileFingerprint: '123' },
            { ...temporaryJudge, host: 'override' }, { ...temporaryJudge, slotFree: true }]) {
            expect(() => validateRequest({ ...request, temporaryJudge: selection })).toThrow('REPLAY_INVALID_REQUEST');
        }
        expect(beginManagedWorkload).not.toHaveBeenCalled();
    });

    test('a default request cannot use an exclusive scope even when a profile exists', async () => {
        getHeavyWork.mockResolvedValue(queue);
        await execute(request);
        expect(record).toMatchObject({ state: 'refused', errorCode: 'REPLAY_SHARED_HOST_REQUIRED' });
        expect(replayJudgeProfile).not.toHaveBeenCalled();
        expect(beginManagedWorkload).not.toHaveBeenCalled();
        expect(claimReplayJudge).not.toHaveBeenCalled();
    });

    test('a completed series cannot substitute for a qualified verdict', async () => {
        listQualifications.mockResolvedValue({ ...registry, records: [{ ...qualified, qualified: false }] });
        await execute(job);
        expect(record).toMatchObject({ state: 'refused', runtimeReleased: true, errorCode: 'REPLAY_NOT_QUALIFIED' });
        expect(beginManagedWorkload).not.toHaveBeenCalled();
        expect(claimReplayJudge).not.toHaveBeenCalled();
        expect(replayGrade).not.toHaveBeenCalled();
    });

    test.each([
        { state: 'running' }, { slotFree: false }, { qualificationId: '2'.repeat(24) },
        { seriesId: 'other-' + 'e'.repeat(32) }, { profileFingerprint: '0'.repeat(64) },
        { contractFingerprint: '1'.repeat(64) }, { host: 'another' }, { model: 'other' }, { contextSize: 8192 }
    ])('rejects stale profile evidence before admission (%j)', async change => {
        replayJudgeProfile.mockResolvedValue({ ...profile, ...change });
        await execute(job);
        expect(record).toMatchObject({ state: 'refused', runtimeReleased: true, errorCode: 'REPLAY_JUDGE_PROFILE_CHANGED' });
        expect(beginManagedWorkload).not.toHaveBeenCalled();
        expect(claimReplayJudge).not.toHaveBeenCalled();
    });

    test.each([{ hosts: ['other'] }, { hosts: ['host', 'extra'] }, { sharedHosts: ['host'] }, { kind: 'judge' }])(
        'requires an exclusive single-host Benchmark scope (%j)', async change => {
            resolveBatchAdmissionScope.mockResolvedValue({ ...scope, ...change });
            await execute(job);
            expect(record).toMatchObject({ state: 'refused', errorCode: 'REPLAY_EXCLUSIVE_HOST_REQUIRED' });
            expect(beginManagedWorkload).not.toHaveBeenCalled();
            expect(claimReplayJudge).not.toHaveBeenCalled();
        });

    test('a shared Core grant after an exclusive request is returned without taking a claim', async () => {
        lifecycle.sharedHosts = ['host'];
        await execute(job);
        expect(record).toMatchObject({ state: 'refused', runtimeReleased: true, errorCode: 'REPLAY_EXCLUSIVE_HOST_REQUIRED' });
        expect(lifecycle.complete).toHaveBeenCalledTimes(1);
        expect(claimReplayJudge).not.toHaveBeenCalled();
        expect(replayGrade).not.toHaveBeenCalled();
    });

    test('holds the parent admission through restoration and publishes just once after both receipts', async () => {
        expect(await startReplay(job)).toMatchObject({ state: 'running' });
        await new Promise(setImmediate);
        expect(replayJudgeProfile).toHaveBeenCalledWith(temporaryJudge.seriesId);
        expect(beginManagedWorkload).toHaveBeenCalledWith('grade-replay:' + job.requestId, expect.objectContaining(scope));
        expect(claimReplayJudge).toHaveBeenCalledWith(lifecycle, profile);
        const steps = [replayJudgeProfile, beginManagedWorkload, claimReplayJudge, replayGrade,
            claim.release, lifecycle.complete, Replay.updateOne].map(fn => fn.mock.invocationCallOrder[0]);
        expect(steps).toEqual([...steps].sort((a, b) => a - b));
        const result = await readReplay(job.requestId);
        expect(result).toMatchObject({ state: 'completed', runtimeReleased: true, restoration, grades: [{ quality_score: 9 }] });
        expect(record.temporaryJudge).toEqual(temporaryJudge);
        await new Replay(record).validate();
        expect(await startReplay(job)).toEqual(result);
        await expect(startReplay(request)).rejects.toMatchObject({ code: 'REPLAY_ID_CONFLICT' });
        expect(claimReplayJudge).toHaveBeenCalledTimes(1);
        expect(claim.release).toHaveBeenCalledTimes(1);
        expect(Result.updateOne).not.toHaveBeenCalled();
    });

    test('a clean claim refusal returns the admission without starting inference', async () => {
        claimReplayJudge.mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'REPLAY_JUDGE_CLAIM_REFUSED' }));
        await execute(job);
        expect(record).toMatchObject({ state: 'refused', runtimeReleased: true, errorCode: 'REPLAY_JUDGE_CLAIM_REFUSED' });
        expect(lifecycle.complete).toHaveBeenCalledTimes(1);
        expect(replayGrade).not.toHaveBeenCalled();
        expect(claim.release).not.toHaveBeenCalled();
    });

    test('requires both receipts and the original profile binding on subsequent leaderboard reads', async () => {
        const { qualifiedReplayJobs } = require('../../../src/services/benchmark/currentReplays');
        qualifiedReplayRecords.mockResolvedValue(new Map([[qual.id, { ...qualified, judge_host: 'host' }]]));
        const valid = { ...job, intentHash: intentHash(job), state: 'completed', runtimeReleased: true,
            judgeHost: 'host', judgeModel: 'grader', qualificationContract: contract, release: { released: true }, restoration };
        const invalid = [{ runtimeReleased: false }, { release: { released: false } }, { restoration: null },
            { restoration: { ...restoration, restored: false } }, { restoration: { restored: true, snapshotIdentity: 'short' } },
            { temporaryJudge: { ...temporaryJudge, profileFingerprint: '9'.repeat(64) } }];
        expect(await qualifiedReplayJobs([valid, ...invalid.map(change => ({ ...valid, ...change }))])).toEqual([valid]);
    });

    test('a qualified candidate can only run isolated controls with its own evidence version', async () => {
        const controls = { ...job, purpose: CONTROL_PURPOSE, sources: [], scorerVersion: CANDIDATE_SCORER_VERSION };
        getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(controls) });
        candidateControlJudge.mockResolvedValue(qualified.judge_config);
        const scopes = [];
        runBlindControls.mockImplementationOnce(async () => {
            await Promise.resolve();
            scopes.push(usingCandidateRubric());
            return { readings: [], suiteFingerprint: 'candidate' };
        });
        await startReplay(controls);
        await new Promise(setImmediate);
        const receipt = await readReplay(job.requestId);
        expect(receipt).toMatchObject({ state: 'completed', runtimeReleased: true, restoration,
            scorerVersion: CANDIDATE_SCORER_VERSION, grades: [], blindQualification: { passed: true } });
        expect(await startReplay(controls)).toEqual(receipt);
        expect(scopes).toEqual([true]);
        expect(usingCandidateRubric()).toBe(false);
        expect(candidateControlJudge).toHaveBeenCalledTimes(2);
        expect(passesBlindControls).toHaveBeenCalledWith(record.controls, contract.key, CANDIDATE_SCORER_VERSION);
        expect(Result.find).not.toHaveBeenCalled();
        expect(replayGrade).not.toHaveBeenCalled();
        expect(currentBlindQualification).not.toHaveBeenCalled();
    });

    test('runs blind controls through the same claim and restoration path, without grading sources', async () => {
        const controls = { ...job, purpose: CONTROL_PURPOSE, sources: [] };
        getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(controls) });
        await startReplay(controls);
        await new Promise(setImmediate);
        expect(await readReplay(job.requestId)).toMatchObject({ state: 'completed', runtimeReleased: true, restoration,
            grades: [], blindQualification: { passed: true } });
        expect(claimReplayJudge.mock.invocationCallOrder[0]).toBeLessThan(runBlindControls.mock.invocationCallOrder[0]);
        expect(runBlindControls.mock.invocationCallOrder[0]).toBeLessThan(claim.release.mock.invocationCallOrder[0]);
        expect(replayGrade).not.toHaveBeenCalled();
    });

    test.each(['claim', 'inference', 'restoration', 'admission'])('publishes nothing after uncertain %s', async stage => {
        const error = Object.assign(new Error('lost'), { retainAdmission: true });
        if (stage === 'claim') claimReplayJudge.mockRejectedValueOnce(error);
        if (stage === 'inference') replayGrade.mockRejectedValueOnce(error);
        if (stage === 'restoration') claim.release.mockRejectedValueOnce(error);
        if (stage === 'admission') lifecycle.complete.mockRejectedValueOnce(error);
        await startReplay(job);
        await new Promise(setImmediate);
        expect(await readReplay(job.requestId)).toMatchObject({ state: 'uncertain', runtimeReleased: false, grades: [] });
        expect(record.grades).toEqual([]);
        expect(lifecycle.retainForRecovery).toHaveBeenCalledTimes(1);
        expect(lifecycle.complete).toHaveBeenCalledTimes(stage === 'admission' ? 1 : 0);
        expect(claim.release).toHaveBeenCalledTimes(['restoration', 'admission'].includes(stage) ? 1 : 0);
        if (stage === 'inference') expect(claim.drain).toHaveBeenCalledTimes(1);
        if (stage === 'claim') expect(replayGrade).not.toHaveBeenCalled();
    });
});

test('ambiguous release hands authority back for recovery and exposes no grade', async () => {
    lifecycle.complete.mockRejectedValueOnce(new Error('missing receipt'));
    await execute(request);
    expect(lifecycle.retainForRecovery).toHaveBeenCalledTimes(1);
    expect(record).toMatchObject({ state: 'uncertain', runtimeReleased: false });
    expect(record.grades).toBeUndefined();
});

test('no released comparison or anchor is fabricated when grades are unavailable', () => {
    expect(compare({ replays: [{ state: 'running' }], prompts: [], originals: [], batches: [], anchors: [], qualification: qual }))
        .toMatchObject({ anchor: null, rows: [] });
});

test('pairs only the exact current prompt and judge, once per series, without averaging generations', () => {
    const { promptManifest } = require('../../../src/services/benchmark/batchResumeEvidence');
    const { buildPromptFingerprint } = require('../../../../shared/benchmarkTargetContract');
    const q = { _id: item.promptId, name: 'question', prompt: 'pick one', level: 1, category: 'math' };
    const source = { ...item, promptFingerprint: buildPromptFingerprint(q) };
    const origin = { ...original, host: item.host, model: item.model, prompt_id: item.promptId, batch_id: item.batchId,
        prompt_name: q.name, success: true, response: 'text', prompt_fingerprint: source.promptFingerprint,
        quality_cohort_fingerprint: item.cohort, execution_settings: { think: false } };
    const anchor = { ...origin, model: 'foreign', host: 'remote', quality_score: 8, batch_id: 'remote-run',
        quality_cohort_fingerprint: 'remote', execution_target: { mode: 'isolated_model' }, execution_receipt: { finalState: 'succeeded' },
        judge_qualification_contract: contract, scorer_version: SCORER_VERSION, execution_settings: { think: true } };
    const replay = { ...request, sources: [source], state: 'completed', runtimeReleased: true, qualificationContract: contract,
        judgeHost: 'host', judgeModel: 'grader', grades: [{ resultId: source.resultId, promptId: source.promptId,
            responseSha256: source.responseSha256, originalScore: original.quality_score, originalScorer: original.scorer_version,
            score: { quality_score: 7, scorer_version: SCORER_VERSION, scoring_method: 'decomposed', attention_check: { passed: true },
                judge_model: 'grader', judge_host: 'host', judge_qualification_contract: contract } }] };
    const batches = [origin, anchor].map(r => ({ _id: r.batch_id, quality_cohort_fingerprint: r.quality_cohort_fingerprint,
        authority_state: 'authoritative', judge_status: 'completed', prompt_manifest: promptManifest([q]) }));
    const input = { replays: [replay, replay], batches, originals: [origin], prompts: [q], anchors: [anchor], qualification: qual };
    const report = compare(input);
    expect(compare({ ...input, replays: [{ ...replay, purpose: 'numeric-reasoning-v2' }] }).rows).toEqual([]);
    expect(report.rows[0].items).toHaveLength(1);
    expect(report.rows[0].items[0]).toMatchObject({ qualityScore: 7, anchorScore: 8, originalScore: 3 });
    const [grade] = replay.grades;
    for (const change of [{ attention_check: { passed: false } }, { judge_qualification_contract: null }]) {
        const invalid = { ...replay, grades: [{ ...grade, score: { ...grade.score, ...change } }] };
        expect(compare({ ...input, replays: [invalid] }).rows).toEqual([]);
    }
    const renewed = { ...replay, qualificationId: 'b'.repeat(24) };
    expect(compare({ ...input, replays: [renewed] }).rows).toEqual([]);
    expect(compare({ ...input, replays: [renewed], qualifiedIds: new Set([renewed.qualificationId]) })).toEqual(report);
    expect(compare({ ...input, originals: [{ ...origin, response: 'edited' }] }).rows).toEqual([]);
    expect(compare({ ...input, prompts: [{ ...q, prompt: 'new' }] }).anchor).toBeNull();
    expect(compare({ ...input, anchors: [{ ...anchor, judge_qualification_contract: null }] }).anchor).toBeNull();
    expect(compare({ ...input, replays: [{ ...replay, runtimeReleased: false }] }).rows).toEqual([]);
});

test('an unusable verdict is isolated without dropping the other answers or inventing a zero', async () => {
    const second = { ...item, resultId: '4'.repeat(24) };
    const body = { ...request, sources: [item, second] };
    getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(body) });
    Result.find.mockReturnValue({ lean: async () => [original, { ...original, _id: second.resultId }] });
    replayGrade.mockRejectedValueOnce(Object.assign(new Error('attention'), { code: 'GRADE_REPLAY_SCORE', statusCode: 422 }));
    await startReplay(body);
    await new Promise(setImmediate);
    const result = await readReplay(request.requestId);
    expect(result.state).toBe('partial');
    expect(result.runtimeReleased).toBe(true);
    expect(result.grades[0]).toEqual({ resultId: item.resultId, promptId: item.promptId,
        responseSha256: item.responseSha256, rejected: 'GRADE_REPLAY_SCORE' });
    expect(result.grades[1].quality_score).toBe(9);
    expect(Result.updateOne).not.toHaveBeenCalled();
});

test('only the latest usable released grade replaces each answer under an active qualification', async () => {
    const { currentReplays } = require('../../../src/services/benchmark/currentReplays');
    const { validateSource } = require('../../../src/services/benchmark/gradeReplay');
    const renewed = { ...qual, id: 'b'.repeat(24), judge_host: 'host' };
    qualifiedReplayRecords.mockResolvedValue(new Map([[qual.id, renewed]]));
    const score = { scorer_version: SCORER_VERSION, scoring_method: 'decomposed', quality_score: 8,
        attention_check: { passed: true }, judge_model: 'grader', judge_host: 'host', judge_qualification_contract: contract };
    const grade = { ...item, originalScorer: original.scorer_version, originalScore: original.quality_score, score };
    const job = { ...request, state: 'partial', runtimeReleased: true, qualificationContract: contract,
        judgeModel: 'grader', judgeHost: 'host', grades: [grade] };
    const jobs = [job, { ...job, grades: [{ ...grade, score: { ...score, quality_score: 4 } }] }];
    jest.spyOn(Replay, 'find').mockImplementation(filter => {
        expect(filter).toEqual({ purpose: { $exists: false }, state: { $in: ['completed', 'partial'] },
            runtimeReleased: true, scorerVersion: SCORER_VERSION });
        return { sort: (order) => {
            expect(order.finishedAt).toBe(-1);
            return { lean: async () => jobs };
        } };
    });
    const current = await currentReplays();
    expect(current).toHaveLength(1);
    expect(current[0]).toMatchObject({ id: item.resultId, fields: { quality_score: 8,
        scorer_version: SCORER_VERSION, judge_model: 'grader', deterministic_score: null, subjective_score: null } });
    expect(current[0].fields.quality_cohort_fingerprint).not.toBe(item.cohort);
    jobs.pop();
    for (const change of [{ rejected: 'GRADE_REPLAY_SCORE' }, { originalScore: 0 },
        { score: { ...score, attention_check: { passed: false } } }, { score: { ...score, judge_model: 'other' } }]) {
        job.grades = [{ ...grade, ...change }];
        expect(await currentReplays()).toEqual([]);
    }
    job.grades = [grade];
    validateSource.mockImplementationOnce(() => { throw Object.assign(new Error('changed'), { code: 'GRADE_REPLAY_SOURCE' }); });
    expect(await currentReplays()).toEqual([]);
    qualifiedReplayRecords.mockResolvedValue(new Map());
    expect(await currentReplays()).toEqual([]);
});

test('renewal cannot authorize another contract, judge, scorer, or non-independent replay', async () => {
    const { qualifiedReplayJobs } = require('../../../src/services/benchmark/currentReplays');
    const renewed = { ...qual, id: 'b'.repeat(24), judge_host: 'host' };
    qualifiedReplayRecords.mockResolvedValue(new Map([[qual.id, renewed]]));
    const job = { ...request, qualificationContract: contract, judgeModel: 'grader', judgeHost: 'host' };
    const invalid = [{ qualificationId: renewed.id }, { judgeModel: 'other' }, { judgeHost: 'other' },
        { qualificationContract: { key: 'other' } }, { qualificationFingerprint: 'other' }, { scorerVersion: 'old' },
        { sources: [{ model: 'grader:other' }] }, { sources: [] }, { sources: [{ model: '?' }] }];
    expect(await qualifiedReplayJobs([job, ...invalid.map(change => ({ ...job, ...change }))])).toEqual([job]);
});

test('a lower passing repair stays in the native cohort exactly once and disappears on revocation', async () => {
    const { currentReplays } = require('../../../src/services/benchmark/currentReplays');
    const repairContract = { ...contract, artifact: { host: 'host', model: 'grader' } };
    const row = { ...original, scorer_version: SCORER_VERSION, quality_score: 10,
        scoring_method: 'decomposed', attention_check: { passed: false }, judge_model: 'grader',
        judge_host: 'host', judge_qualification_contract: repairContract };
    Result.find.mockReturnValue({ lean: async () => [row] });
    const score = { ...row, quality_score: 2, attention_check: { passed: true } };
    const grade = { ...item, originalScorer: row.scorer_version, originalScore: row.quality_score, score };
    const job = { ...request, state: 'completed', runtimeReleased: true, qualificationContract: repairContract,
        judgeModel: 'grader', judgeHost: 'host', grades: [grade] };
    jest.spyOn(Replay, 'find').mockReturnValue({ sort: () => ({ lean: async () => [job, job] }) });
    qualifiedReplayRecords.mockResolvedValue(new Map([[qual.id, { ...qual, judge_host: 'host' }]]));
    expect(await currentReplays()).toMatchObject([{ id: item.resultId, fields: {
        quality_cohort_fingerprint: item.cohort, attention_check: { passed: true }, quality_score: 2
    } }]);
    expect(row).toMatchObject({ quality_score: 10, attention_check: { passed: false } });
    for (const change of [{ attention_check: { passed: false } }, { attention_check: null },
        { scoring_method: 'quick' }, { judge_qualification_contract: { key: 'other' } }]) {
        job.grades = [{ ...grade, score: { ...score, ...change } }];
        expect(await currentReplays()).toEqual([]);
    }
    job.grades = [grade];
    row.attention_check.passed = true;
    expect(await currentReplays()).toEqual([]);
    row.attention_check.passed = false;
    qualifiedReplayRecords.mockResolvedValue(new Map());
    expect(await currentReplays()).toEqual([]);
});

test.each(['attention_failed', 'attention_missing', 'invalid_score', 'private judge text'])(
    'persists and returns only a bounded reason for a rejected grade (%s)', async rejectionReason => {
        replayGrade.mockRejectedValueOnce(Object.assign(new Error('private explanation'), {
            code: 'GRADE_REPLAY_SCORE', statusCode: 422, rejectionReason, quality_score: 9
        }));
        await startReplay(request);
        await new Promise(setImmediate);
        const expected = { resultId: item.resultId, promptId: item.promptId, responseSha256: item.responseSha256,
            rejected: 'GRADE_REPLAY_SCORE', ...(rejectionReason.startsWith('private') ? {} : { rejectionReason }) };
        expect(record.grades[0]).toEqual({ ...expected, originalScore: original.quality_score, originalScorer: original.scorer_version });
        expect((await readReplay(request.requestId)).grades).toEqual([expected]);
        record.grades[0].rejectionReason = 'private explanation';
        record.grades[0].score = { quality_score: 10, scoring_method: 'decomposed' };
        expect((await readReplay(request.requestId)).grades).toEqual([{ resultId: item.resultId, promptId: item.promptId,
            responseSha256: item.responseSha256, rejected: 'GRADE_REPLAY_SCORE' }]);
    });

test('only a dedicated empty-source qualification intent runs fixed controls and publishes after release', async () => {
    const job = { ...request, purpose: CONTROL_PURPOSE, sources: [] };
    expect(() => validateRequest({ ...job, sources: [item] })).toThrow();
    getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(job) });
    await startReplay(job);
    await new Promise(setImmediate);
    expect(await readReplay(job.requestId)).toMatchObject({ state: 'completed', grades: [], runtimeReleased: true,
        blindQualification: { passed: true } });
    expect(record.reservations).toBeUndefined();
    expect(replayGrade).not.toHaveBeenCalled();
    expect(runBlindControls).toHaveBeenCalledTimes(1);
    expect(lifecycle.complete.mock.invocationCallOrder[0]).toBeLessThan(Replay.updateOne.mock.invocationCallOrder[0]);
    await startReplay(job);
    expect(runBlindControls).toHaveBeenCalledTimes(1);
});

test.each([false, true])('missing or revoked blind qualification cannot publish a proof, mid-run %s', async midRun => {
    const job = { ...request, purpose: 'numeric-reasoning-v2' };
    getHeavyWork.mockResolvedValue({ ...queue, title: 'Replay ' + intentHash(job) });
    Result.find.mockReturnValue({ lean: async () => [{ ...original, scorer_version: SCORER_VERSION, execution_target: { fingerprint: 'a' } }] });
    if (midRun) currentBlindQualification.mockResolvedValueOnce('verified');
    currentBlindQualification.mockResolvedValueOnce(null);
    await startReplay(job);
    await new Promise(setImmediate);
    expect(record).toMatchObject({ state: midRun ? 'failed' : 'refused', runtimeReleased: true, grades: [] });
    expect(beginManagedWorkload).toHaveBeenCalledTimes(midRun ? 1 : 0);
});
