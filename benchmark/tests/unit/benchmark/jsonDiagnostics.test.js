'use strict';

const prompts = require('../../../data/benchmark-prompts.json');
const { diagnoseJson } = require('../../../src/services/scoring/jsonDiagnostics');
const { projectResultsExplorerEvidence } = require('../../../src/services/benchmark/resultsExplorerEvidence');

const fenced = payload => '```json\n' + payload + '\n```';
const prompt = name => prompts.find(p => p.name === name);
const exact = {
    expected_answer: '{"id":8,"active":true}',
    output_contract: { type: 'exact', template: '{"id":8,"active":true}' }
};
const check = response => diagnoseJson({ ...exact, response });

test.each([
    'Structured JSON Object', 'Order Aggregation JSON', 'DFA as JSON Specification',
    'Tool Selection As JSON', 'Respect Tool Preconditions', 'Sparse Matrix Vector Product'
])('%s separates recoverable content from raw format regardless of grading path', name => {
    const snapshot = prompt(name);
    const raw = snapshot.expected_answer;
    expect(diagnoseJson({ ...snapshot, response: raw })).toEqual({
        contentCorrect: true, formatCompliant: true, source: 'raw'
    });
    const result = Object.freeze({
        ...snapshot, response: fenced(raw) + '\nExplanation.', quality_score: 4.5, scoring_method: 'quick'
    });
    const projected = projectResultsExplorerEvidence(result);
    expect(projected.json_diagnostics).toEqual({ contentCorrect: true, formatCompliant: false, source: 'wrapped' });
    expect(projected.quality_score).toBe(4.5);
    expect(result.json_diagnostics).toBeUndefined();
});

test('a wrong answer can follow the exact JSON layout', () => {
    expect(check('{"id":24,"active":false}')).toEqual({
        contentCorrect: false, formatCompliant: true, source: 'raw'
    });
    expect(check('{"id":"8","active":true}')).toMatchObject({ contentCorrect: false, formatCompliant: false });
});

test('the exact contract detects wrong key order and whitespace without penalizing content', () => {
    for (const response of ['{"active":true,"id":8}', '{"id":8, "active":true}', ' ' + exact.expected_answer]) {
        expect(check(response)).toEqual({ contentCorrect: true, formatCompliant: false, source: 'raw' });
    }
    const text = JSON.stringify({ outer: { id: 'escaped "quotes" and 42' }, id: '{' });
    expect(diagnoseJson({ expected_answer: text, response: text, output_contract: { type: 'exact' } }))
        .toEqual({ contentCorrect: true, formatCompliant: true, source: 'raw' });
});

test('a schedule can list jobs in any order and still meet its content and schema requirements', () => {
    const schedule = prompt('Constrained Job Shop Schedule');
    const value = JSON.parse(schedule.expected_answer);
    value.schedule.reverse();
    const response = JSON.stringify(value, null, 2);
    expect(diagnoseJson({ ...schedule, response })).toMatchObject({ contentCorrect: true, formatCompliant: true });
    expect(diagnoseJson({ ...schedule, response: 'Times [0,1]\n' + fenced(response) }))
        .toMatchObject({ contentCorrect: true, formatCompliant: false });
    value.makespan += 1;
    expect(diagnoseJson({ ...schedule, response: JSON.stringify(value) }))
        .toMatchObject({ contentCorrect: false, formatCompliant: true });
    value.another = 'key';
    expect(diagnoseJson({ ...schedule, response: JSON.stringify(value) }).formatCompliant).toBe(false);
});

test.each([
    '', 'not JSON', '{"id":8,"active":true', '{"id":2,"id":8,"active":true}',
    '{"id":2,"\\u0069d":8,"active":true}',
    '{} ' + exact.expected_answer, fenced('{}') + fenced(exact.expected_answer)
])('does not select a matching answer in malformed or ambiguous JSON %j', response => {
    expect(check(response)).toEqual({ contentCorrect: false, formatCompliant: false, source: 'invalid' });
});

test('skips unrelated questions, missing references, infrastructure errors and failed requests', () => {
    for (const params of [
        { expected_answer: '4' }, { expected_answer: 'a list' }, { expected_answer: '{bad data}' },
        { output_contract: { type: 'structured_text' } }, { expected_answer: undefined },
        { success: false }, { infra_error: true }, { response: null }, { output_contract: null }
    ]) {
        expect(projectResultsExplorerEvidence({ ...exact, response: exact.expected_answer, ...params }))
            .not.toHaveProperty('json_diagnostics');
    }
});
