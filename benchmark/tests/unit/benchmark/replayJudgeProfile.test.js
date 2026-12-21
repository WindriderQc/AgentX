'use strict';

jest.mock('../../../models/JudgeCalibrationSeries', () => ({ findById: jest.fn() }));
jest.mock('../../../src/helpers/ollamaHostConfig', () => ({ getHostResidency: jest.fn() }));
jest.mock('../../../src/clients/coreApiClient', () => ({ getDedicationStatuses: jest.fn() }));
jest.mock('../../../src/clients/ollamaClient', () => ({ listRunning: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeExecutionContract', () => ({ freezeJudgeConfig: jest.fn() }));
jest.mock('../../../src/services/benchmark/judgeReadiness', () => ({ resolveReadyJudgeTarget: jest.fn() }));
jest.mock('../../../src/services/benchmark/workloadAdmissionLifecycle', () => ({ beginManagedWorkload: jest.fn() }));
jest.mock('../../../src/services/benchmark/scoreCalibrationCases', () => ({ scoreCalibrationCases: jest.fn() }));

const Series = require('../../../models/JudgeCalibrationSeries');
const { fingerprint } = require('../../../../shared/workerContract');
const { getHostResidency } = require('../../../src/helpers/ollamaHostConfig');
const { getDedicationStatuses } = require('../../../src/clients/coreApiClient');
const { listRunning } = require('../../../src/clients/ollamaClient');
const { resolveReadyJudgeTarget } = require('../../../src/services/benchmark/judgeReadiness');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { scoreCalibrationCases } = require('../../../src/services/benchmark/scoreCalibrationCases');
const { beginManagedWorkload } = require('../../../src/services/benchmark/workloadAdmissionLifecycle');
const { intentHash } = require('../../../src/services/benchmark/calibrationSeriesRequest');
const { loadReferenceSet, currentReferenceFingerprint } = require('../../../src/services/benchmark/judgeQualification');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { CANDIDATE_SCORER_VERSION } = require('../../../src/services/scoring/candidateRubric');
const { buildJudgeQualificationContract, qualificationContractFingerprint } =
    require('../../../src/services/benchmark/judgeQualificationContract');
const { replayJudgeProfile } = require('../../../src/services/benchmark/replayJudgeProfile');

const seriesId = 'review-' + '1'.repeat(32);
const host = 'http://judge.test:11434';
const model = 'temporary:small';
const judge = { host, model, num_ctx: 8192, num_predict: 800, timeout: 60000, think: false, temperature: 0.1,
    seed: 7, voting_count: 1, max_retries: 2 };
const digest = 'a'.repeat(64);
const judgeDigest = 'b'.repeat(64);
const refs = loadReferenceSet();
const publicationId = 'f'.repeat(24);
const pin = { model: 'pinned:small', contextSize: 4096, digest: 'sha256:' + digest };
const secondary = { name: model, digest: judgeDigest, context_length: judge.num_ctx, size_vram: 0 };

function config() {
    return { ...judge, execution_contract: { schema: 'agentx.benchmark-judge-execution/v1', num_ctx: judge.num_ctx,
        artifact: { host, model, hostId: 'test', digest: 'sha256:' + judgeDigest, runtimeFingerprint: 'runtime' } } };
}

function series(state = 'ready') {
    const published = ['publishing', 'completed'].includes(state);
    const offset = published ? refs.length : 2;
    const judgeConfig = config();
    const contractFingerprint = qualificationContractFingerprint(buildJudgeQualificationContract(judgeConfig));
    const results = refs.slice(0, offset).map(({ id, category, gold_score }) => ({ id, category, gold_score, judge_score: 1 }));
    const steps = [];
    function step(start, count) {
        const row = { requestId: 'step-' + String(start).padStart(32, '0'), offset: start, count };
        return { ...row, intentHash: intentHash({ ...row, seriesId, judge }) };
    }
    for (let start = 0; start < offset; start += 4) {
        const slice = results.slice(start, start + 4);
        steps.push({ ...step(start, slice.length), state: 'completed', runtimeReleased: true, release: { released: true },
            contractFingerprint, resultsFingerprint: fingerprint(slice) });
    }
    if (state === 'running') steps.push({ ...step(offset, 1), state, runtimeReleased: false });
    return { _id: seriesId, protocol: 'agentx.judge-calibration-series/v1', scorerVersion: SCORER_VERSION, state,
        offset, total: refs.length, judge, judgeConfig, contractFingerprint, steps, results,
        referenceFingerprint: currentReferenceFingerprint(), ...(published && { publicationId }) };
}

let doc, pref, models;
beforeEach(() => {
    jest.clearAllMocks();
    doc = series();
    pref = { hostUrl: host, maxConcurrentModels: 2, status: 'ready', benchmarkClaim: { batchId: null },
        pinnedModels: [{ model: pin.model, contextSize: pin.contextSize, keepAlive: -1, autoRestore: true }],
        live: { online: true, observation: { status: 'fresh' }, allPinnedLoaded: true,
            gpuHealth: { status: 'healthy', residency: 'cpu' } } };
    models = [{ name: pin.model, digest, context_length: pin.contextSize, size_vram: 0, expires_at: '2319-01-01T00:00:00Z' }];
    Series.findById.mockReturnValue({ lean: async () => doc });
    getHostResidency.mockReturnValue('cpu');
    resolveReadyJudgeTarget.mockResolvedValue({ ready: true, target: { host, model } });
    freezeJudgeConfig.mockResolvedValue(config());
    getDedicationStatuses.mockResolvedValue([pref]);
    listRunning.mockResolvedValue({ models });
});

const reject = () => expect(replayJudgeProfile(seriesId)).rejects.toMatchObject({
    statusCode: 409, code: expect.stringMatching(/^REPLAY_JUDGE_PROFILE_/)
});

test('the candidate selector binds every step but stays outside the model execution profile', async () => {
    doc = series('running');
    doc.judge = { ...judge, scorerVersion: CANDIDATE_SCORER_VERSION };
    doc.scorerVersion = CANDIDATE_SCORER_VERSION;
    for (const step of doc.steps) {
        await reject();
        step.intentHash = intentHash({ ...step, seriesId, judge: doc.judge });
    }
    expect(freezeJudgeConfig).not.toHaveBeenCalled();
    await expect(replayJudgeProfile(seriesId)).resolves.toMatchObject({
        contractFingerprint: doc.contractFingerprint, offset: 2, qualificationId: null
    });
    expect(freezeJudgeConfig).toHaveBeenCalledWith(judge);
    doc.scorerVersion = SCORER_VERSION;
    await reject();
    expect(freezeJudgeConfig).toHaveBeenCalledTimes(1);
});

test('a settled interruption can attest the unchanged profile but cannot publish a qualification', async () => {
    doc = series('failed');
    const step = { offset: doc.offset, count: 1, requestId: 'slice-' + '2'.repeat(32) };
    doc.steps.push({ ...step, state: 'failed', runtimeReleased: true, errorCode: 'JUDGE_INFERENCE_TERMINALITY_UNKNOWN',
        intentHash: intentHash({ ...step, seriesId, judge }),
        release: { released: true, workloadId: 'judge-accuracy-calibration:' + step.requestId,
            admissionId: 'admission', generation: 'generation', recoveryId: 'recovery' },
        settlement: { admissionId: 'admission', receiptSha256: 'a'.repeat(64) } });
    await expect(replayJudgeProfile(seriesId)).resolves.toMatchObject({
        state: 'failed', slotFree: true, offset: doc.offset, qualificationId: null
    });
    doc.steps.at(-1).settlement.admissionId = 'another';
    await reject();
});

test('a loaded judge keeps the same identity through publication but never reports its slot free', async () => {
    const identity = { seriesId, host, model, contextSize: judge.num_ctx, contractFingerprint: doc.contractFingerprint, pin };
    const profileFingerprint = fingerprint(identity);
    doc = series('running');
    models.unshift(secondary);
    await expect(replayJudgeProfile(seriesId)).resolves.toEqual({ ...identity, profileFingerprint, state: 'running',
        offset: 2, total: refs.length, qualificationId: null, slotFree: false });
    models.shift();
    doc = series('publishing');
    await expect(replayJudgeProfile(seriesId)).resolves.toMatchObject({ profileFingerprint, slotFree: true, qualificationId: null });
    doc.state = 'completed';
    await expect(replayJudgeProfile(seriesId)).resolves.toEqual({ ...identity, profileFingerprint, state: 'completed',
        offset: refs.length, total: refs.length, qualificationId: publicationId, slotFree: true });
    expect(resolveReadyJudgeTarget).toHaveBeenCalledWith({ host, model });
    expect(freezeJudgeConfig).toHaveBeenCalledWith(judge);
    expect(listRunning).toHaveBeenCalledWith(host);
    expect(beginManagedWorkload).not.toHaveBeenCalled();
    expect(scoreCalibrationCases).not.toHaveBeenCalled();
});

test.each([
    ['no series', () => { doc = null; }],
    ['no consumed step', () => { Object.assign(doc, { steps: [], results: [], offset: 0 }); }],
    ['unsupported protocol', () => { doc.protocol = 'old'; }],
    ['old scorer', () => { doc.scorerVersion = 'old'; }],
    ['changed suite', () => { doc.referenceFingerprint = 'old'; }],
    ['changed execution contract', () => { doc.judgeConfig.seed++; }],
    ['edited result', () => { doc.results[0].judge_score++; }],
    ['unreleased step', () => { doc.steps[0].release.released = false; }],
    ['uncertain series', () => { doc.state = 'uncertain'; }],
    ['invalid running cursor', () => { doc = series('running'); doc.steps.at(-1).offset++; }],
    ['premature publication', () => { Object.assign(doc, { state: 'completed', publicationId }); }],
    ['invalid publication ID', () => { doc = series('completed'); doc.publicationId = 'oops'; }]
])('rejects %s before contacting the judge host', async (_reason, mutate) => {
    mutate();
    await reject();
    expect(resolveReadyJudgeTarget).not.toHaveBeenCalled();
    expect(listRunning).not.toHaveBeenCalled();
});

test.each([
    ['GPU in Benchmark', () => getHostResidency.mockReturnValue('gpu')],
    ['GPU in Core', () => { pref.live.gpuHealth.residency = 'gpu'; }],
    ['changed target', () => resolveReadyJudgeTarget.mockResolvedValue({ ready: true, target: { host, model: 'other' } })],
    ['changed runtime', () => {
        const next = config();
        next.execution_contract.artifact.runtimeFingerprint = 'new';
        freezeJudgeConfig.mockResolvedValue(next);
    }],
    ['no second slot', () => { pref.maxConcurrentModels = 1; }],
    ['third slot', () => { pref.maxConcurrentModels = 3; }],
    ['multiple pins', () => { pref.pinnedModels.push({ model }); }],
    ['nonpermanent pin', () => { pref.pinnedModels[0].keepAlive = 0; }],
    ['stale observations', () => { pref.live.observation.status = 'stale'; }],
    ['degraded pin', () => { pref.live.gpuHealth.status = 'degraded'; }],
    ['missing pin', () => { pref.live.allPinnedLoaded = false; }],
    ['benchmark claim', () => { pref.benchmarkClaim.batchId = 'busy'; }],
    ['finalizer', () => { pref.benchmarkClaim.finalizing = true; }],
    ['session hold', () => { pref.sessionHold = { holdId: 'busy' }; }],
    ['pin expiry', () => { models[0].expires_at = '2030-01-01'; }],
    ['pin digest missing', () => { delete models[0].digest; }],
    ['pin context drift', () => { models[0].context_length++; }],
    ['other occupant', () => models.push({ ...secondary, name: 'other' })],
    ['resident judge digest drift', () => models.push({ ...secondary, digest })],
    ['resident judge context drift', () => models.push({ ...secondary, context_length: 4096 })],
    ['resident judge GPU spill', () => models.push({ ...secondary, size_vram: 1 })],
    ['unavailable inventory', () => listRunning.mockRejectedValue(new Error('offline'))]
])('rejects %s', async (_reason, mutate) => {
    mutate();
    await reject();
});

test('a replaced pin artifact invalidates the prepared identity', async () => {
    const previous = await replayJudgeProfile(seriesId);
    models[0].digest = 'c'.repeat(64);
    expect((await replayJudgeProfile(seriesId)).profileFingerprint).not.toBe(previous.profileFingerprint);
});
