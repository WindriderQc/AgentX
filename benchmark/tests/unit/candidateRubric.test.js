'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('node-fetch', () => jest.fn());
jest.mock('../../src/helpers/httpAgent', () => ({ getFetchOptions: (_, opts) => opts }));

const fetch = require('node-fetch');
const { withCandidateRubric, usingCandidateRubric, CANDIDATE_SCORER_VERSION } = require('../../src/services/scoring/candidateRubric');
const { askBinaryQuestion, attentionCheck, ATTENTION_PROBES } = require('../../src/services/decomposedJudge');
const { MISSING_COUNT } = require('../../src/services/decomposedJudgeQuestions');
const { scoreCalibrationCases } = require('../../src/services/benchmark/scoreCalibrationCases');
const { summarizeAccuracyCalibration, qualificationFailures } = require('../../src/services/benchmark/judgeCalibration');

const config = { model: 'test-judge', host: 'http://judge:11434', voting_count: 1, max_retries: 0 };
const context = { task: 'Return the sum of two and two in digits.', expected: '4' };
const ask = (question, opts) => askBinaryQuestion('3', question, config, context, opts);
const body = n => JSON.parse(fetch.mock.calls[n][1].body);
const reply = response => ({ ok: true, status: 200, json: async () => ({ done: true, done_reason: 'stop', response }) });
beforeEach(() => fetch.mockReset());

test('concurrent active calls cannot opt into the candidate using a request field', async () => {
    fetch.mockResolvedValue(reply('YES'));
    await Promise.all([
        withCandidateRubric(async () => {
            await Promise.resolve();
            expect(usingCandidateRubric()).toBe(true);
            await ask('Is the candidate in digits?');
        }),
        askBinaryQuestion('3', 'Is the active answer in digits?', { ...config, scorerVersion: CANDIDATE_SCORER_VERSION }, context)
    ]);
    const prompts = [body(0).prompt, body(1).prompt];
    expect(prompts.find(p => p.includes('active answer'))).toContain('Judge only what the TASK asks for');
    expect(prompts.find(p => p.includes('candidate in digits'))).toContain('Check format separately');
    expect(usingCandidateRubric()).toBe(false);
});

test('both known-answer probes see the same full evidence as an ordinary question and a wrong NO is final', async () => {
    fetch.mockResolvedValue(reply('NO'));
    const result = await withCandidateRubric(async () => {
        await ask('Does the answer match?');
        return attentionCheck('3', config, context);
    });
    expect(result.passed).toBe(false);
    expect(result.probes.map(p => p.answer)).toEqual([false, false]);
    expect(fetch).toHaveBeenCalledTimes(3);
    const prompts = [body(0).prompt, body(1).prompt, body(2).prompt];
    expect(CANDIDATE_SCORER_VERSION).toBe('2.25.0-rc.2');
    expect(new Set(prompts.map(p => p.replace(/Evaluation question: [^\n]+/, ''))).size).toBe(1);
    for (const p of prompts) {
        expect(p.match(/Evaluation question:/g)).toHaveLength(1);
        expect(p.indexOf('Evaluation question:')).toBeLessThan(p.indexOf('TASK:'));
        expect(p).toContain(context.task);
        expect(p).toContain('EXPECTED ANSWER:\n4');
        expect(p).toContain('RESPONSE_START\n3\nRESPONSE_END');
        expect(p).not.toMatch(/Judge only what the TASK|expects_yes|expects_no|attention|gold_score/);
    }
    ATTENTION_PROBES.forEach((p, i) => expect(prompts[i + 1]).toContain(p.q));
});

test('conditional and counted checks have distinct, unambiguous output rules', async () => {
    fetch.mockResolvedValueOnce(reply('NA')).mockResolvedValueOnce(reply('1'));
    await withCandidateRubric(async () => {
        expect(await ask('If units are required, are they correct?', { conditional: true })).toBe('NA');
        expect(await ask('How many are missing?', { graded: MISSING_COUNT })).toBe('1');
    });
    expect(body(0).prompt).toContain('If it is false, answer NA');
    expect(body(1).prompt).toContain('An extra claim is not another omission');
    expect(body(1).prompt).not.toMatch(/\bYES\b|\bNA\b/);
});

test.each(['NO\nFinal answer: YES', 'NA', 'YES or NO'])('an invalid unconditional verdict %j gets one constrained retry', async raw => {
    fetch.mockResolvedValueOnce(reply(raw)).mockResolvedValueOnce(reply('"NO"'));
    expect(await withCandidateRubric(() => ask('Is it exact?'))).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(body(1).prompt).toBe(body(0).prompt);
    expect(body(1).format.enum).toEqual(['YES', 'NO']);
});

test('an unanswered probe cannot qualify as a complete judgment', async () => {
    fetch.mockImplementation(async (_, options) => {
        const prompt = JSON.parse(options.body).prompt;
        return reply(prompt.includes(ATTENTION_PROBES[0].q) ? 'unknown'
            : prompt.includes(ATTENTION_PROBES[1].q) ? 'NO'
                : prompt.includes('Count only the units') ? '0' : 'YES');
    });
    const cases = [{ id: 'sample', category: 'agent', prompt: 'Diagnose the delay.',
        expected_answer: 'The switch was off.', response: 'The switch was off. Turn it on.', gold_score: 9 }];
    const result = await withCandidateRubric(() => scoreCalibrationCases(cases, config));
    expect(result[0]).toMatchObject({ scoring_method: 'decomposed', success: false,
        judge_score: null, error: 'Incomplete attention check', attention_check: { passed: null } });
    expect(qualificationFailures(summarizeAccuracyCalibration(result, 1))).toContain('incomplete');
});
