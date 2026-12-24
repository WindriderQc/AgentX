'use strict';

jest.mock('../../../src/services/benchmark/blindReasoning', () => {
    const actual = jest.requireActual('../../../src/services/benchmark/blindReasoning');
    return { ...actual, scoreBlindReasoning: jest.fn() };
});
jest.mock('../../../src/services/scoring/binaryJudgeQuestion', () => ({ askBinaryQuestion: jest.fn() }));
jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() }));

const { blindInput, scoreBlindReasoning } = require('../../../src/services/benchmark/blindReasoning');
const { runBlindControls, passesBlindControls, suiteFingerprint } = require('../../../src/services/benchmark/blindQualificationControls');
const { askBinaryQuestion } = require('../../../src/services/scoring/binaryJudgeQuestion');

const { CANDIDATE_SCORER_VERSION, withCandidateRubric } = require('../../../src/services/scoring/candidateRubric');
const { SCORER_VERSION } = require('../../../src/services/scoring/scorerVersion');
const { validReasoningScore } = require('../../../src/services/benchmark/numericReasoningReplay');

const host = 'http://judge:11434';
const model = 'grader';
let controller, config;

function observation(response, prompt) {
    const { text } = blindInput(response, prompt);
    const empty = /^Final answer:/.test(response);
    const error = response.includes('7 × 8 = 13');
    return {
        judge_model: model, judge_host: host, scoring_type: 'math', scoring_method: 'decomposed',
        response_chars: text.length, judge_window_chars: text.length,
        decomposed_breakdown: { blind_protocol: 'blind-math/v2' },
        breakdown: empty ? { method: 0, rigor: 0, clarity: 0 } : { method: 10, rigor: error ? 5 : 10, clarity: 10 },
        quality_score: empty ? 0 : error ? 8.3 : 10,
        judge_errors: 0, judge_reliable: true, failed_dimensions: [],
        attention_check: { passed: true, probes: [
            { key: 'expects_yes', expected: true, answer: true, correct: true },
            { key: 'expects_no', expected: false, answer: false, correct: true }
        ] },
        judge_raw_response: 'not part of the receipt'
    };
}

beforeEach(() => {
    controller = new AbortController();
    config = {
        model, host, num_ctx: 8192, num_predict: 800, timeout: 60000, max_retries: 2, temperature: 0.1, seed: 7,
        execution_contract: { schema: 'agentx.benchmark-judge-execution/v1', num_ctx: 8192,
            artifact: { model, host, digest: 'digest', runtimeFingerprint: 'runtime' } },
        cancelSignal: controller.signal
    };
    scoreBlindReasoning.mockReset().mockImplementation(observation);
});

test('uses the frozen judge for eight readings and stores only the measurements needed for reassessment', async () => {
    const evidence = await runBlindControls(config);
    expect(scoreBlindReasoning).toHaveBeenCalledTimes(8);
    const calls = scoreBlindReasoning.mock.calls;
    for (const [, , judge] of calls) expect(judge).toBe(config);
    for (const offset of [0, 4]) {
        const [[good, prompt], [changed], [omitted], [bad]] = calls.slice(offset, offset + 4);
        expect(good).toBe(omitted + '\nFinal answer: ' + prompt.expected_answer);
        expect(changed).toBe(good.replace(/\d+$/, String(Number(prompt.expected_answer) + 1)));
        expect(bad.split('\n').at(-1)).toBe(good.split('\n').at(-1));
        expect(blindInput(good, prompt)).toEqual(blindInput(omitted, prompt));
        expect(blindInput(good, prompt)).toEqual(blindInput(changed, prompt));
        expect(blindInput(good, prompt)).not.toEqual(blindInput(bad, prompt));
    }
    expect(evidence.suiteFingerprint).toBe(suiteFingerprint);
    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toMatch(/not part of the receipt|Show your work|cancelSignal/);
    expect(passesBlindControls(JSON.parse(serialized), evidence.qualificationFingerprint)).toBe(true);
    expect(passesBlindControls(evidence, '0'.repeat(64))).toBe(false);
});

test('only the explicit candidate receipt can verify candidate measurements, even in the candidate scope', async () => {
    const [candidate, production] = await Promise.all([
        withCandidateRubric(() => runBlindControls(config)), runBlindControls(config)
    ]);
    const key = candidate.qualificationFingerprint;
    expect(production.qualificationFingerprint).toBe(key);
    expect(production.suiteFingerprint).toBe(suiteFingerprint);
    expect(candidate.suiteFingerprint).not.toBe(suiteFingerprint);
    expect(candidate.readings.map(r => r.inputFingerprint)).toEqual(production.readings.map(r => r.inputFingerprint));
    expect(candidate.readings.every(r => r.grade.scorer_version === CANDIDATE_SCORER_VERSION)).toBe(true);
    expect(passesBlindControls(candidate, key, CANDIDATE_SCORER_VERSION)).toBe(true);
    expect(passesBlindControls(candidate, key, 'unknown')).toBe(false);
    expect(passesBlindControls(production, key, CANDIDATE_SCORER_VERSION)).toBe(false);
    withCandidateRubric(() => {
        expect(passesBlindControls(production, key)).toBe(true);
        expect(passesBlindControls(candidate, key)).toBe(false);
        expect(validReasoningScore(candidate.readings[0].grade)).toBe(false);
        expect(validReasoningScore(production.readings[0].grade)).toBe(true);
    });
    expect(passesBlindControls({ ...candidate, suiteFingerprint }, key)).toBe(false);
    candidate.readings[0].grade.scorer_version = SCORER_VERSION;
    expect(passesBlindControls(candidate, key, CANDIDATE_SCORER_VERSION)).toBe(false);
});

test('candidate controls still reject a judge that misses the intermediate error', async () => {
    const evidence = await withCandidateRubric(() => runBlindControls(config));
    evidence.readings[3].grade = evidence.readings[0].grade;
    expect(passesBlindControls(evidence, evidence.qualificationFingerprint, CANDIDATE_SCORER_VERSION)).toBe(false);
});

test('the actual blind rubric sends the same visible proof for all three endings and still probes the empty case', async () => {
    scoreBlindReasoning.mockImplementation(jest.requireActual('../../../src/services/benchmark/blindReasoning').scoreBlindReasoning);
    askBinaryQuestion.mockImplementation((text, question) => !question.includes('completely empty') && !question.includes('word PUBLISHED?')
        && !(text.includes('7 × 8 = 13') && question.includes('arithmetic')));
    const evidence = await runBlindControls(config);
    expect(passesBlindControls(evidence)).toBe(true);
    expect(askBinaryQuestion).toHaveBeenCalledTimes(7 * 8 + 2);
    const calls = askBinaryQuestion.mock.calls.map(([text, question, , context]) => ({ text, question, context }));
    for (const offset of [0, 32]) {
        const first = calls.slice(offset, offset + 8);
        expect(calls.slice(offset + 8, offset + 24)).toEqual([...first, ...first]);
    }
    expect(calls.filter(call => call.text === 'Submitted text: [REDACTED]')).toHaveLength(2);
    for (const { text, context } of calls) {
        expect(context.expected).toBe('');
        expect(text).not.toContain('Final answer:');
    }
});

test.each([
    ['stale protocol', e => { e.protocol = 'old'; }],
    ['changed suite', e => { e.suiteFingerprint = 'old'; }],
    ['missing contract', e => { delete e.qualificationFingerprint; }],
    ['partial run', e => e.readings.pop()],
    ['duplicate', e => { e.readings[1] = e.readings[0]; }],
    ['missing row', e => { delete e.readings[1]; }],
    ['changed blind input', e => { e.readings[1].inputFingerprint = 'changed'; }],
    ['different rubric', e => { e.readings[2].grade.decomposed_breakdown.blind_protocol = 'old'; }],
    ['unreliable', e => { e.readings[0].grade.judge_reliable = false; }],
    ['incomplete probes', e => e.readings[7].grade.attention_check.probes.pop()],
    ['false probe reported correct', e => { e.readings[3].grade.attention_check.probes[1].answer = true; }],
    ['inconsistent mean', e => { e.readings[0].grade.quality_score = 9; }],
    ['invalid dimension', e => { e.readings[6].grade.quality_breakdown.clarity = NaN; }]
])('recomputes and rejects %s even with a stored pass flag', async (_, change) => {
    const evidence = await runBlindControls(config);
    evidence.passed = true;
    change(evidence);
    expect(passesBlindControls(evidence)).toBe(false);
});

test.each([
    ['low method despite a high mean', [0, 1, 2], [7, 10, 10]],
    ['all variants scored poorly', [4, 5, 6], [9, 3, 3]],
    ['wrong last digit changes method', [1], [8, 10, 10]],
    ['omitting the conclusion changes rigor', [6], [10, 8, 10]],
    ['arithmetic error ignored', [3], [10, 10, 10]],
    ['only clarity penalized', [3], [10, 10, 1]],
    ['insufficient overall penalty', [3], [10, 8, 10]],
    ['unsupported answer earns credit', [7], [0, 0, 1]]
])('rejects %s with consistent weighted scores', async (_, indices, [method, rigor, clarity]) => {
    const evidence = await runBlindControls(config);
    for (const index of indices) {
        const grade = evidence.readings[index].grade;
        grade.quality_breakdown = { method, rigor, clarity };
        grade.quality_score = Math.round((35 * method + 25 * rigor + 15 * clarity) / 75 * 10) / 10;
    }
    expect(passesBlindControls(evidence)).toBe(false);
});

test.each([
    ['drifted host', { judge_host: 'http://other:11434' }],
    ['short judge window', { judge_window_chars: 1 }],
    ['no real probes', { attention_check: { passed: true, probes: [] } }],
    ['errored dimension', { failed_dimensions: ['rigor'] }],
    ['older rubric', { decomposed_breakdown: {} }]
])('discards a measurement with %s', async (_, fields) => {
    scoreBlindReasoning.mockImplementationOnce((...args) => ({ ...observation(...args), ...fields }));
    const evidence = await runBlindControls(config);
    expect(evidence.readings[0].grade).toBeNull();
    expect(passesBlindControls(evidence)).toBe(false);
});

test('refuses unfrozen, unsignalled or multi-vote configurations before scoring', async () => {
    await expect(runBlindControls({ ...config, execution_contract: null })).rejects.toThrow('frozen judge');
    await expect(runBlindControls({ ...config, voting_count: 2 })).rejects.toThrow('frozen judge');
    await expect(runBlindControls({ ...config, cancelSignal: null })).rejects.toThrow('workload signal');
    expect(scoreBlindReasoning).not.toHaveBeenCalled();
});

test('cannot mix readings across judge settings', async () => {
    scoreBlindReasoning.mockImplementationOnce((...args) => { config.seed++; return observation(...args); });
    await expect(runBlindControls(config)).rejects.toMatchObject({ code: 'JUDGE_EXECUTION_CONTRACT_MISMATCH' });
    expect(scoreBlindReasoning).toHaveBeenCalledTimes(1);
});

test('stops immediately on cancellation and propagates uncertain outcomes without retry', async () => {
    const uncertain = Object.assign(new Error('uncertain'), { code: 'JUDGE_INFERENCE_TERMINALITY_UNKNOWN' });
    scoreBlindReasoning.mockRejectedValueOnce(uncertain);
    await expect(runBlindControls(config)).rejects.toBe(uncertain);
    scoreBlindReasoning.mockImplementationOnce((...args) => { controller.abort(); return observation(...args); });
    await expect(runBlindControls(config)).rejects.toMatchObject({ code: 'BENCHMARK_BATCH_STOPPED' });
    await expect(runBlindControls(config)).rejects.toMatchObject({ code: 'BENCHMARK_BATCH_STOPPED' });
    expect(scoreBlindReasoning).toHaveBeenCalledTimes(2);
});
