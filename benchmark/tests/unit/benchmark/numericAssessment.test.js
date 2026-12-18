'use strict';

const { numericAssessment, needsProof, NUMERIC_POLICY } = require('../../../src/services/benchmark/numericAssessment');

const plain = Object.freeze({
    deterministic_scoring: { type: 'numeric' }, prompt: 'How many? Return only the number.',
    response: '16', expected_answer: '17', success: true, quality_score: 4.9,
    scoring_type: 'math', scoring_method: 'decomposed', attention_check: { passed: true },
    quality_breakdown: Object.freeze({ correctness: 9, method: 7.5, rigor: 3.8, clarity: 6 })
});
const proof = { ...plain,
    decomposed_breakdown: { blind_protocol: 'blind-math/v2', blind_qualification: 'verified', blind_math_record: 'math' },
    prompt: 'How many? Show the full derivation step by step.' };

describe('numeric ranking policy', () => {
    test.each([
        ['Give your reasoning.', true], ['Show all intermediate steps.', true],
        ['Explain the calculation. Show your work.', true], ['Derive the result.', true],
        ['No need to show steps.', false], ['How many steps?', false],
        ['Give both a fraction and a decimal.', false], ['Show your work (optional).', false],
        ['A number only.\n\nAnswer contract: Show your work.', false],
        ['Do not explain your reasoning.', false], [null, false]
    ])('explicit demand for working in %p', (prompt, expected) => {
        expect(needsProof({ prompt, scoring_type: 'math' })).toBe(expected);
    });

    test('a correct answer without a request for working gets all points regardless of format or rubric', () => {
        const row = { ...plain, response: '**17**', format_score: 0, deterministic_mismatch: true };
        expect(numericAssessment(row)).toMatchObject({
            policy: NUMERIC_POLICY, rule: 'answer-only', answerScore: 10, reasoningScore: null,
            correct: true, rankingScore: 10, recordedScore: 4.9, replayed: false
        });
        expect(row.quality_score).toBe(4.9);
    });

    test('no judge credit or private thinking can make up for an incorrect number', () => {
        expect(numericAssessment({ ...plain, thinking: '17', deterministic_score: 10 })).toMatchObject({
            correct: false, answerScore: 0, reasoningScore: null, rankingScore: 0
        });
    });

    test('normalizes the three non-correctness weights, then rounds the blend only once', () => {
        expect(numericAssessment(proof)).toMatchObject({
            correct: false, answerScore: 0, rankingScore: 1.2, reasoningScore: 6, rule: 'blended',
            method: 7.5, rigor: 3.8, clarity: 6, recordedScore: 4.9
        });
        const yes = { ...proof, response: '17', quality_breakdown: { method: 10, rigor: 10, clarity: 10, correctness: 0 } };
        expect(numericAssessment(yes).rankingScore).toBe(10);
        expect(numericAssessment({ ...yes, response: '16' }).rankingScore).toBe(2);
        const zero = { method: 0, rigor: 0, clarity: 0 };
        expect(numericAssessment({ ...yes, quality_breakdown: zero }).rankingScore).toBe(8);
    });

    test('only an accepted rubric fills missing evidence, without replacing a measured zero', () => {
        const base = { ...proof, scoring_method: 'deterministic', quality_score: 10, response: '17', thinking: 'work' };
        expect(numericAssessment(base)).toMatchObject({ correct: true, reasoningScore: null, rankingScore: null });
        expect(numericAssessment(base, { supplement: proof })).toMatchObject({
            rankingScore: 9.2, recordedScore: 10, replayed: true
        });
        const measured = { ...proof, quality_breakdown: { method: 0, rigor: 0, clarity: 0 } };
        expect(numericAssessment(measured, { supplement: proof }).rankingScore).toBe(0);
    });

    test.each([
        { quality_breakdown: { method: 4, clarity: 6 } }, { attention_check: undefined },
        { judge_reliable: false }, { failed_dimensions: ['method'] }, { response_truncated_for_judge: true },
        { quality_breakdown: { method: 15, rigor: 8, clarity: 5 } }, { truncation: { judge_truncated: true } }
    ])('an incomplete reading is pending %j', override => {
        expect(numericAssessment({ ...proof, ...override }).rankingScore).toBeNull();
    });

    test('an ambiguous answer is neither incorrect nor ranked with its recorded grade', () => {
        expect(numericAssessment({ ...plain, response: '16 or 17' })).toMatchObject({
            correct: null, answerScore: null, rankingScore: null
        });
    });

    test('a valid human grade, including zero, wins over machine grading', () => {
        const row = { ...proof, response: '17', attention_check: { passed: false }, human_score: 0, quality_score: 0 };
        expect(numericAssessment(row)).toMatchObject({ rule: 'human', rankingScore: 0 });
        expect(numericAssessment({ ...row, human_review_status: 'rejected' })).toBeNull();
    });

    test.each([
        { deterministic_scoring: { type: 'json' } }, { deterministic_scoring: { type: 'numeric', answer_numbers: [1, 2] } },
        { evaluation_authority: 'executable' }, { excluded_from_leaderboard: true }, { success: false },
        { response: 16 }, { infra_error: true }, { quality_score: null }, { judge_error: 'failed' }
    ])('does not reclassify unrelated or unusable results %j', override => {
        expect(numericAssessment({ ...proof, ...override })).toBeNull();
    });
});

test('legacy reasoning and unqualified markers no longer authorize a grade, even on wrong answers', () => {
    for (const decomposed_breakdown of [null, { blind_protocol: 'blind-math/v2' },
        { blind_qualification: 'verified', blind_math_record: 'math' }]) {
        expect(numericAssessment({ ...proof, decomposed_breakdown })).toMatchObject({
            answerScore: 0, reasoningScore: null, rankingScore: null
        });
    }
});
