'use strict';

const { suiteFor, diagnosticReport } = require('../../../src/services/benchmark/calibrationDiagnosticSuite');
const { currentReferenceFingerprint, referenceSetFingerprint } = require('../../../src/services/benchmark/judgeQualification');
const { isIdentityCase } = require('../../../src/services/benchmark/judgeCalibration');
const { CANDIDATE_SCORER_VERSION } = require('../../../src/services/scoring/candidateRubric');

const candidate = { scorerVersion: CANDIDATE_SCORER_VERSION };
const transfer = { ...candidate, diagnosticSuite: 'transfer-v1' };

test('the transfer set has distinct questions, answer quality bands and identity controls in each domain', () => {
    const official = suiteFor(candidate);
    expect(official.cases).toHaveLength(43);
    expect(official.diagnostic).toBe(false);
    expect(official.referenceFingerprint).toBe(currentReferenceFingerprint());
    const { cases, diagnostic, referenceFingerprint } = suiteFor(transfer);
    expect(diagnostic).toBe(true);
    expect(referenceFingerprint).toBe(referenceSetFingerprint(cases));
    expect(referenceFingerprint).not.toBe(official.referenceFingerprint);
    expect(cases).toHaveLength(12);
    for (const key of ['id', 'prompt', 'response']) {
        const existing = new Set(official.cases.map(c => c[key]));
        const values = cases.map(c => c[key]);
        expect(new Set(values).size).toBe(12);
        expect(values.every(v => v.trim() && !existing.has(v))).toBe(true);
    }
    for (const [category, count] of Object.entries({ agent: 6, reasoning: 3, translation: 3 })) {
        const group = cases.filter(c => c.category === category);
        expect(group).toHaveLength(count);
        expect(group.some(isIdentityCase)).toBe(true);
        expect(group.map(c => c.gold_score).sort((a, b) => a - b)).toEqual(count === 6 ? [1, 1, 5, 5, 10, 10] : [1, 5, 10]);
    }
    expect(cases.every(c => !c.reference_tests && !c.reference_answer && c.tolerance === undefined)).toBe(true);
});

test('no alternate path or noncandidate version selects the transfer cases', () => {
    expect(() => suiteFor({ diagnosticSuite: 'transfer-v1' })).toThrow('CALIBRATION_INVALID_SUITE');
    expect(() => suiteFor({ ...candidate, diagnosticSuite: 'another-set' })).toThrow('CALIBRATION_INVALID_SUITE');
});

test('an incomplete probe remains incomplete, with no raw response or error text in the result', () => {
    const [row] = suiteFor(transfer).cases;
    const diagnostic = diagnosticReport([{
        ...row, judge_score: null, success: false, error: 'private call error',
        attention_check: { passed: null, probes: [
            { key: 'expects_yes', expected: true, answer: null, correct: false, question: 'private question' }
        ] }
    }], 1);
    expect(diagnostic.qualificationFailures).toContain('incomplete');
    expect(diagnostic.cases[0]).toMatchObject({ judge_score: null, attention_passed: null, probes: [
        { key: 'expects_yes', expected: true, answer: null, correct: false }
    ] });
    expect(JSON.stringify(diagnostic)).not.toMatch(/private|prompt|response|expected_answer|question/);
});
