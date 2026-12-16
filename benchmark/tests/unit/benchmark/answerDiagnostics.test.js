'use strict';

const fs = require('node:fs');
const vm = require('node:vm');
const { diagnoseAnswer } = require('../../../src/services/scoring/answerDiagnostics');
const { projectResultsExplorerEvidence: project } = require('../../../src/services/benchmark/resultsExplorerEvidence');

const number = {
    expected_answer: '12',
    deterministic_scoring: { type: 'numeric', numeric_tolerance: 0 },
    output_contract: { type: 'number_only', allow_latex: false }
};
const tuple = {
    expected_answer: '12,8',
    deterministic_scoring: { type: 'exact', semantic_validator: 'numeric_tuple' },
    output_contract: { type: 'exact', template: '12,8' }
};
const exact = {
    expected_answer: 'VALID,INVALID',
    deterministic_scoring: { type: 'exact', case_sensitive: true },
    output_contract: { type: 'regex', pattern: '^(VALID|INVALID),(VALID|INVALID)$' },
    format_compliant: true
};
const json = { expected_answer: '{"key":3}', output_contract: { type: 'exact' } };

test.each([
    ['12', true, true], ['12.0', true, true], ['12.0001', false, true],
    ['**12**', true, false], ['`12`', true, false], ['```text\n12\n```', true, false],
    ['$$\\boxed{12}$$', true, false], ['**13**', false, false],
    ['12 or 13', null, false], ['It is not 12', null, false], ['13\n12', null, false],
    ['12.0000000000000001', null, true], ['9007199254740993', null, true]
])('checks a complete numeric response %j without searching for the key', (response, contentCorrect, formatCompliant) => {
    expect(diagnoseAnswer({ ...number, response })).toEqual({ kind: 'number', contentCorrect, formatCompliant });
});

test('respects recorded numeric tolerance and the allowed LaTeX format', () => {
    const result = {
        ...number, response: '$12.1$', output_contract: { type: 'number_only', allow_latex: true },
        deterministic_scoring: { type: 'numeric', numeric_tolerance: 0.01, relative_match: true }
    };
    expect(diagnoseAnswer(result)).toEqual({ kind: 'number', contentCorrect: true, formatCompliant: true });
    result.deterministic_scoring.relative_match = false;
    expect(diagnoseAnswer(result).contentCorrect).toBe(false);
    expect(diagnoseAnswer({ ...number, expected_answer: 0, response: '0' }).contentCorrect).toBe(true);
});

test.each(['^-?[0-9]+$', '^\\d+$'])('checks integer syntax separately for %s', pattern => {
    const snapshot = { ...number, output_contract: { type: 'regex', pattern } };
    expect(diagnoseAnswer({ ...snapshot, response: '12.0' }))
        .toEqual({ kind: 'number', contentCorrect: true, formatCompliant: false });
    expect(diagnoseAnswer({ ...snapshot, response: '13' }))
        .toEqual({ kind: 'number', contentCorrect: false, formatCompliant: true });
});

test.each([
    ['12,8', true, true], ['8,12', false, true], ['12, 8', true, false],
    ['Covered = 12, Uncovered = 8.', true, false], ['Covered: 12 Uncovered: 9', false, false],
    ['**12,8**', true, false], ['12,8 or 4,16', null, false], ['12,8\n4,16', null, false],
    ['```9\n12,8\n```', null, false], ['12,8.0000000000000001', null, true]
])('uses the tuple validator and checks shape independently for %j', (response, contentCorrect, formatCompliant) => {
    expect(diagnoseAnswer({ ...tuple, response })).toEqual({ kind: 'tuple', contentCorrect, formatCompliant });
});

test('preserves the original grade and exclusion while reporting a whole-key mismatch', () => {
    const result = Object.freeze({
        ...exact, response: 'INVALID,INVALID', quality_score: 9, matched_expected: true,
        excluded_from_leaderboard: true, format_score: 10
    });
    expect(project(result)).toMatchObject({
        ...result, answer_diagnostics: { kind: 'exact', contentCorrect: false, formatCompliant: true }
    });
    expect(result).not.toHaveProperty('answer_diagnostics');
});

test('checks a closed key without executing saved patterns or inferring a missing format verdict', () => {
    const result = { ...exact, output_contract: { type: 'regex', pattern: '^[$' }, format_compliant: null };
    expect(diagnoseAnswer({ ...result, response: exact.expected_answer }))
        .toEqual({ kind: 'exact', contentCorrect: true, formatCompliant: null });
    expect(diagnoseAnswer({ ...result, response: 'unrelated' }).contentCorrect).toBeNull();
    expect(diagnoseAnswer({ ...exact, response: 'valid,invalid' }).contentCorrect).toBe(false);
    expect(diagnoseAnswer({
        ...exact, deterministic_scoring: { type: 'exact', case_sensitive: false },
        response: '```\nvalid,invalid\n```', format_compliant: false
    })).toEqual({ kind: 'exact', contentCorrect: true, formatCompliant: false });
    for (const response of ['Probably VALID,INVALID', 'INVALID,INVALID\nVALID,INVALID']) {
        expect(diagnoseAnswer({ ...exact, response, format_compliant: false }).contentCorrect).toBeNull();
    }
});

test('skips unrelated grading contracts, free-form references and unsafe integer patterns', () => {
    for (const snapshot of [
        { ...number, expected_answer: '12, because 3 times 4 is 12.' },
        { ...number, expected_answer: '9007199254740993' },
        { ...number, output_contract: { type: 'regex', pattern: '^(a+)+$' } },
        { ...number, deterministic_scoring: { type: 'numeric', semantic_validator: 'numeric_answer' } },
        { ...exact, output_contract: { type: 'regex', pattern: 'VALID' } },
        { ...exact, expected_answer: 'one\ntwo' }, json, {}
    ]) {
        expect(diagnoseAnswer({ ...snapshot, response: '12' })).toBeNull();
    }
});

test('withholds checks on missing, failed or incomplete generations including JSON', () => {
    expect(diagnoseAnswer(null)).toBeNull();
    for (const snapshot of [number, tuple, exact, json]) {
        for (const failure of [
            { response: null }, { response: '   ' }, { success: false }, { error: 'failed' }, { infra_error: true },
            { truncation: { input_truncated: true } }, { truncation: { truncation_invalidates_score: true } },
            { truncation: { thinking_only_response: true } }, { truncation: { response_truncated: true } },
            { truncation: { done_reason: 'length' } }
        ]) {
            const result = { ...snapshot, response: snapshot.expected_answer, ...failure };
            expect(diagnoseAnswer(result)).toBeNull();
            expect(project(result)).not.toHaveProperty('answer_diagnostics');
            expect(project(result)).not.toHaveProperty('json_diagnostics');
        }
    }
});

test('explorer describes key and format evidence separately and preserves unknowns', () => {
    const source = fs.readFileSync(require.resolve('../../../public/js/results-explorer.js'), 'utf8');
    const render = vm.runInNewContext(source + '\nrenderAnswerChecks;', {
        window: {}, document: { addEventListener: jest.fn() }
    });
    const labelled = render(project({ ...tuple, response: 'Covered=12,Uncovered=8', quality_score: 5 }));
    expect(labelled).toContain('Number pair · Matches key');
    expect(labelled).toContain('Output format · Fail');
    expect(labelled).toContain('recorded grade unchanged');
    const wrong = render(project({ ...exact, response: 'INVALID,INVALID' }));
    expect(wrong).toContain('Full line · Differs from key');
    expect(wrong).toContain('Recorded format · Pass');
    expect(render(project({ ...exact, response: exact.expected_answer, format_compliant: null })))
        .toContain('Recorded format · Unknown');
    expect(render(project({ ...number, response: '12 or 13' }))).toContain('Number · Unknown');
    const invalid = render(project({ ...json, response: '{broken' }));
    expect(invalid).toContain('JSON content · Unknown');
    expect(invalid).not.toContain('Incorrect');
});
