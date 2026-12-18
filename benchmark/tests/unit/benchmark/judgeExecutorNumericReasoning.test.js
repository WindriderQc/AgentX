'use strict';

jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('node-fetch', () => jest.fn());
jest.mock('../../../src/services/benchmark/workloadYield', () => ({
    enterInference: async () => ({ release() {} })
}));
jest.mock('../../../src/services/benchmark/judgeQualification', () => ({ assessJudgeCategories: jest.fn() }));
jest.mock('../../../src/services/benchmark/blindQualification', () => ({ currentBlindQualification: jest.fn() }));
jest.mock('../../../src/services/benchmark/blindReasoning', () => {
    const actual = jest.requireActual('../../../src/services/benchmark/blindReasoning');
    return { ...actual, scoreBlindReasoning: jest.fn(actual.scoreBlindReasoning) };
});

const fetch = require('node-fetch');
const Result = require('../../../models/BenchmarkResult');
const { workloadAdmissionById } = require('../../../src/clients/coreProofState');
const { judgeResult } = require('../../../src/services/benchmark/judgeExecutor');
const { freezeJudgeConfig } = require('../../../src/services/benchmark/judgeExecutionContract');
const { assessJudgeCategories } = require('../../../src/services/benchmark/judgeQualification');
const { buildJudgeQualificationContract, qualificationContractFingerprint } = require('../../../src/services/benchmark/judgeQualificationContract');
const { currentBlindQualification } = require('../../../src/services/benchmark/blindQualification');
const { blindInput, scoreBlindReasoning } = require('../../../src/services/benchmark/blindReasoning');
const { numericAssessment } = require('../../../src/services/benchmark/numericAssessment');
const decomposedJudge = require('../../../src/services/decomposedJudge');

const judge = { model: 'grader:latest', host: 'http://judge:11434', seed: 13, num_ctx: 8192 };
const artifact = { ...judge, hostId: 'judge', digest: 'qualified', runtimeFingerprint: 'runtime',
    identityQualified: true, registryQualified: true };
const inference = { version: 'agentx.inference-contract.v1', artifact, contextBudget: { windowTokens: judge.num_ctx } };
const responseData = (response, contract = inference) => ({
    ok: true, status: 200, json: async () => ({ agentx_contract: contract, response })
});
const validated = { math: { status: 'validated', record_id: 'qualification' } };
let row, config, controller;

beforeEach(async () => {
    controller = new AbortController();
    controller.signal.workloadId = 'native-batch';
    workloadAdmissionById.set('native-batch', { admissionId: 'admission', generation: 4 });
    config = await freezeJudgeConfig({ ...judge, signal: controller.signal }, { resolveContract: async () => inference });
    row = new Result({
        success: true, response: '11 + 8 = 19.\nFinal answer: 19', thinking: 'private reasoning',
        prompt: 'Add 11 and 8. Show your work.', prompt_snapshot_embedded: true,
        prompt_category: 'math', scoring_type: 'math', prompt_level: 2,
        deterministic_scoring: { type: 'numeric' }, expected_answer: '19', evaluation_authority: 'deterministic',
        scoring_method: 'pending', quality_score: null, model: 'candidate:latest',
        judge_host: judge.host, judge_model: judge.model
    });
    jest.spyOn(Result, 'findById').mockResolvedValue(row);
    jest.spyOn(Result, 'updateOne').mockResolvedValue({ matchedCount: 1 });
    jest.spyOn(decomposedJudge, 'score');
    scoreBlindReasoning.mockClear();
    assessJudgeCategories.mockReset().mockResolvedValue(validated);
    currentBlindQualification.mockReset().mockResolvedValue('blind-qualification');
    fetch.mockReset().mockImplementation(async (_url, options) => {
        const { prompt } = JSON.parse(options.body);
        if (prompt.includes('completely empty, with no characters at all') || prompt.includes('word PUBLISHED?')) return responseData('NO');
        return responseData(prompt.includes('Answer ONLY one of') ? '0' : 'YES');
    });
});

afterEach(() => {
    workloadAdmissionById.delete('native-batch');
    jest.restoreAllMocks();
});

async function score() {
    await judgeResult(row.id, config);
    expect(Result.updateOne).toHaveBeenCalledTimes(1);
    return Result.updateOne.mock.calls[0][1].$set;
}

test.each([
    ['19', 10, '19', 10],
    ['21', 0, '19', 2], // A transcription error only affects the answer.
    ['21', 0, '21', 1.3] // A false equality in the working also refutes rigor.
])('one native write for answer %s (score %i) and calculation %s', async (answer, scoreValue, sum, rankingScore) => {
    row.response = `11 + 8 = ${sum}.\nFinal answer: ${answer}`;
    row.reference_answer = 'Private reference solution';
    row.output_contract = { type: 'number_only' };
    const { text } = blindInput(row.response, row);
    const saved = await score();
    expect(decomposedJudge.score).not.toHaveBeenCalled();
    expect(scoreBlindReasoning).toHaveBeenCalledTimes(1);
    expect(assessJudgeCategories).toHaveBeenCalledTimes(2);
    expect(assessJudgeCategories).toHaveBeenCalledWith({
        host: judge.host, model: judge.model, qualification_contract: buildJudgeQualificationContract(config)
    }, ['math']);
    expect(currentBlindQualification).toHaveBeenCalledTimes(2);
    expect(currentBlindQualification).toHaveBeenCalledWith('qualification',
        qualificationContractFingerprint(buildJudgeQualificationContract(config)));
    expect(fetch).toHaveBeenCalled();
    for (const [, options] of fetch.mock.calls) {
        expect(JSON.parse(options.body)).toMatchObject({
            host: judge.host, model: judge.model, workloadAdmissionId: 'admission', workloadGeneration: 4,
            prompt: expect.stringContaining(text), callerDetail: 'benchmark-decomposed-judge'
        });
        expect(options.body).not.toContain(row.thinking);
        expect(options.body).not.toContain(row.reference_answer);
        expect(JSON.parse(options.body).prompt).not.toMatch(/\b(?:19|21)\b/);
    }
    expect(saved).toMatchObject({
        quality_score: scoreValue, deterministic_score: scoreValue, deterministic_pass: scoreValue === 10,
        matched_expected: scoreValue === 10, semantic_score: scoreValue, format_compliant: false,
        scoring_method: 'decomposed', correctness_source: 'deterministic', composite_formula: 'deterministic_only',
        quality_breakdown: { method: expect.any(Number), rigor: expect.any(Number), clarity: expect.any(Number),
            answer_correctness: scoreValue },
        decomposed_breakdown: { blind_protocol: 'blind-math/v2', blind_math_record: 'qualification',
            blind_qualification: 'blind-qualification' },
        attention_check: { passed: true }, judge_confidence: expect.any(Number), judge_error: null,
        judge_qualification_contract: buildJudgeQualificationContract(config)
    });
    row.set(saved);
    expect(numericAssessment(row.toObject())).toMatchObject({
        answerScore: scoreValue, recordedScore: scoreValue, reasoningScore: expect.any(Number),
        rankingScore, calculationChecks: { judgeReasoningScore: saved.subjective_score, failed: sum === '21' ? 1 : 0 }
    });
    const calls = fetch.mock.calls.length;
    await judgeResult(row.id, config);
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(Result.updateOne).toHaveBeenCalledTimes(1);
});

test.each([
    ['strict scoring', () => { row.deterministic_scoring = { type: 'numeric', strict: true }; }],
    ['skipLLM', () => { config.skipLLM = true; }],
    ['no working requested', () => { row.prompt = 'Add 11 and 8.'; }],
    ['other category', () => { row.prompt_category = row.scoring_type = 'reasoning'; }],
    ['uncertain answer', () => { row.response = 'Final answer: 19\n20'; }],
    ['truncated answer', () => { row.truncation = { response_truncated: true }; }],
    ['short judge window', () => { config.response_char_budget = 3; }],
    ['historical result', () => { row.scoring_method = 'deterministic'; row.quality_score = 10; }],
    ['human grade', () => { row.human_score = 0; }],
    ['judging its own answer', () => { row.model = judge.model; }],
    ['same model family', () => { row.model = 'grader2:big'; }],
    ['another judge', () => { row.judge_model = 'different'; }],
    ['multi-judge', () => { config.multi_judge = { enabled: true }; }],
    ['no frozen execution', () => { delete config.execution_contract; }],
    ['no admission', () => { workloadAdmissionById.clear(); }],
    ['admission changed during qualification', () => {
        assessJudgeCategories.mockImplementation(async () => {
            workloadAdmissionById.set('native-batch', { admissionId: 'admission', generation: 5 });
            return validated;
        });
    }],
    ['math not validated', () => { assessJudgeCategories.mockResolvedValue({ math: { status: 'failed' } }); }],
    ['qualification unavailable', () => { assessJudgeCategories.mockRejectedValue(new Error('unavailable')); }],
    ['blind qualification missing', () => { currentBlindQualification.mockResolvedValue(null); }],
    ['blind qualification unavailable', () => { currentBlindQualification.mockRejectedValue(new Error('unavailable')); }]
])('no supplementary calls for %s', async (_, change) => {
    change();
    const saved = await score();
    expect(saved).toMatchObject({ scoring_method: 'deterministic', quality_score: 10, subjective_score: null });
    expect(fetch).not.toHaveBeenCalled();
    expect(decomposedJudge.score).not.toHaveBeenCalled();
});

test('a wrong numeric conclusion with no blind qualification stays pending without any judge', async () => {
    currentBlindQualification.mockResolvedValue(null);
    row.response = 'I considered 19.\nFinal answer: 21';
    const saved = await score();
    expect(saved).toMatchObject({
        scoring_method: 'deterministic', quality_score: 0, matched_expected: false, subjective_score: null
    });
    expect(numericAssessment({ ...row.toObject(), ...saved })).toMatchObject({
        answerScore: 0, reasoningScore: null, rankingScore: null
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(decomposedJudge.score).not.toHaveBeenCalled();
});

test('a visible final answer without working receives only the probe calls', async () => {
    row.response = 'Final answer: 21';
    const saved = await score();
    expect(saved).toMatchObject({ scoring_method: 'decomposed', subjective_score: 0, quality_score: 0 });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(decomposedJudge.score).not.toHaveBeenCalled();
});

test.each([
    ['unknown protocol', reading => { reading.decomposed_breakdown.blind_protocol = 'legacy'; }],
    ['wrong input length', reading => { reading.response_chars = row.response.length; }],
    ['partial reading', reading => { reading.judge_window_chars--; }]
])('rejects incomplete evidence of the blind reading (%s)', async (_, mutate) => {
    scoreBlindReasoning.mockImplementationOnce(async (...args) => {
        const reading = await jest.requireActual('../../../src/services/benchmark/blindReasoning').scoreBlindReasoning(...args);
        mutate(reading);
        return reading;
    });
    const saved = await score();
    expect(saved).toMatchObject({ quality_score: 10, subjective_score: null, needs_review: true });
    expect(saved.decomposed_breakdown.blind_qualification).toBeUndefined();
    expect(numericAssessment({ ...row.toObject(), ...saved }).rankingScore).toBeNull();
});

test('an ordinary non-proof decomposed grade never triggers another reading', async () => {
    row.prompt = 'Add 11 and 8.';
    row.response = 'Final answer: 21';
    expect((await score()).scoring_method).toBe('decomposed');
    expect(decomposedJudge.score).toHaveBeenCalledTimes(1);
    expect(assessJudgeCategories).not.toHaveBeenCalled();
});

test('a failed probe retains the attempted judge, probe answers and raw evidence for review', async () => {
    fetch.mockImplementation(async () => responseData('YES'));
    const saved = await score();
    expect(saved).toMatchObject({
        deterministic_score: 10, quality_score: 10, subjective_score: null, needs_review: true,
        judge_model: judge.model, judge_host: judge.host, scoring_method: 'decomposed',
        attention_check: { passed: false, probes: expect.arrayContaining([expect.objectContaining({
            key: 'expects_no', expected: false, answer: true, correct: false
        })]) }
    });
    expect(saved.judge_prompt).toContain('completely empty');
    expect(JSON.parse(saved.judge_raw_response).calls.length).toBeGreaterThan(2);
    expect(numericAssessment({ ...row.toObject(), ...saved })).toBeNull();
    row.set(saved);
    const calls = fetch.mock.calls.length;
    await expect(judgeResult(row.id, config)).resolves.toMatchObject({ scoring_method: 'decomposed', needs_review: true });
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(Result.updateOne).toHaveBeenCalledTimes(1);
});

test.each([
    ['math revoked', () => assessJudgeCategories.mockResolvedValueOnce(validated).mockResolvedValue({ math: { status: 'failed' } })],
    ['math replaced', () => assessJudgeCategories.mockResolvedValueOnce(validated)
        .mockResolvedValue({ math: { status: 'validated', record_id: 'replacement' } })],
    ['blind revoked', () => currentBlindQualification.mockResolvedValueOnce('blind-qualification').mockResolvedValue(null)],
    ['blind replaced', () => currentBlindQualification.mockResolvedValueOnce('blind-qualification').mockResolvedValue('replacement')],
    ['admission changed', () => currentBlindQualification.mockResolvedValueOnce('blind-qualification').mockImplementation(() => {
        workloadAdmissionById.set('native-batch', { admissionId: 'admission', generation: 5 });
        return 'blind-qualification';
    })]
])('losing authority during the reading leaves working pending (%s)', async (_, change) => {
    change();
    const saved = await score();
    expect(saved).toMatchObject({ quality_score: 10, subjective_score: null, needs_review: true, attention_check: { passed: true } });
    expect(saved.decomposed_breakdown.blind_qualification).toBeUndefined();
    expect(numericAssessment({ ...row.toObject(), ...saved })).toMatchObject({ rankingScore: null, reasoningScore: null });
});

test('a cancelled qualification check cannot dispatch or write a score', async () => {
    assessJudgeCategories.mockImplementation(async () => { controller.abort(); return validated; });
    await expect(score()).rejects.toMatchObject({ code: 'BENCHMARK_BATCH_STOPPED' });
    expect(fetch).not.toHaveBeenCalled();
    expect(Result.updateOne).not.toHaveBeenCalled();
});

test('a changed judge runtime invalidates the whole native verdict', async () => {
    fetch.mockImplementation(async () => responseData('YES', { ...inference, artifact: { ...artifact, digest: 'different' } }));
    await expect(score()).rejects.toMatchObject({ code: 'JUDGE_EXECUTION_CONTRACT_MISMATCH' });
    expect(Result.updateOne).not.toHaveBeenCalled();
});
