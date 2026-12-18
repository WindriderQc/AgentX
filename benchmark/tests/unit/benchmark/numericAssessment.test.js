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

describe('exact proof checks for the ranking', () => {
    const reading = Object.freeze({ ...proof,
        quality_breakdown: Object.freeze({ method: 10, rigor: 10, clarity: 10 }),
        response: 'T = 1 + 2 + ... + 30\n2T = 31 × 15\nFinal answer: 16' });

    test('a contradictory setup overrides only rigor in direct and replayed assessments', () => {
        for (const grade of [numericAssessment(reading),
            numericAssessment({ ...reading, scoring_method: 'deterministic' }, { supplement: reading })]) {
            expect(grade).toMatchObject({ policy: 'numeric-answer-80-20/v3', method: 10,
                rigor: 0, clarity: 10, reasoningScore: 6.7, answerScore: 0, rankingScore: 1.3,
                calculationChecks: { status: 'contradiction', judgeRigor: 10, judgeReasoningScore: 10,
                    examples: [{ kind: 'finite-sum', left: '930', right: '465' }] } });
        }
        expect(reading.quality_breakdown.rigor).toBe(10);
    });

    test('a correct conclusion cannot erase a visible error', () => {
        const grade = numericAssessment({ ...reading, response: '4 × 3 = 14\nFinal answer: 17' });
        expect(grade).toMatchObject({ answerScore: 10, reasoningScore: 6.7, rankingScore: 9.3 });
    });

    test('no double charge for a final typo or a hidden draft', () => {
        const response = '<think>5 + 8 = 14</think>\nT = 1 + 2 + ... + 30\n2T = 31 × 30\nFinal answer: 16';
        expect(numericAssessment({ ...reading, response, thinking: '3 + 9 = 14' })).toMatchObject({
            answerScore: 0, reasoningScore: 10, rankingScore: 2, calculationChecks: { failed: 0 }
        });
    });

    test('a checker never promotes partial or unauthorized readings', () => {
        expect(numericAssessment({ ...reading, response: '3 × 4 = 12\nFinal answer: 17',
            quality_breakdown: { method: 10, rigor: 5, clarity: 10 } }).rigor).toBe(5);
        expect(numericAssessment({ ...reading, scoring_method: 'deterministic' }).rankingScore).toBeNull();
        expect(numericAssessment({ ...reading, prompt: 'Return the number.' })).not.toHaveProperty('calculationChecks');
        const reviewed = numericAssessment({ ...reading, human_score: 3, quality_score: 3 });
        expect(reviewed).not.toHaveProperty('calculationChecks');
        expect(reviewed.rankingScore).toBe(3);
    });
});
