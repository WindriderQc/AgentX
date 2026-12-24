'use strict';

jest.mock('../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../../src/services/benchmark/http', () => ({ benchmarkFetch: jest.fn() }));

const { benchmarkFetch } = require('../../src/services/benchmark/http');
const { score } = require('../../src/services/referenceScorer');
const { withCandidateRubric } = require('../../src/services/scoring/candidateRubric');

const config = { model: 'synthetic-judge', host: 'http://judge:11434' };
const bug = {
  category: 'coding',
  prompt: 'Diagnose and fix function add(a,b) { return a - b; }',
  reference_answer: 'The operator subtracts. Use return a + b.',
  judge_criteria: ['Identifies subtraction', 'Supplies a working addition fix']
};
const diagnosis = 'The operator subtracts.';
const prompts = result => JSON.parse(result.judge_prompt).map(call => call.prompt);

// The test supplies the verdicts. It checks the instructions actually sent
// and the scoring contract, without assuming a model will follow them.
function scriptedJudge({ conflict = false, language = true } = {}) {
  benchmarkFetch.mockImplementation(async (_url, options) => {
    const { callerDetail, prompt } = JSON.parse(options.body);
    let response;
    if (callerDetail === 'benchmark-ref-overall') response = 'One deliverable is absent.\nRATING: PARTIAL';
    else if (callerDetail === 'benchmark-ref-contradictions') response = conflict ? 'VERDICT: YES' : 'VERDICT: NO';
    else if (prompt.includes('Is the response written in the language')) response = language ? 'YES' : 'NO';
    else response = /KEY POINT: (Identifies subtraction|Reports arrival)/.test(prompt) ? 'YES' : 'NO';
    return { ok: true, status: 200, json: async () => ({ response, done: true }) };
  });
}

test('only scoped requests ask for evidence from the submitted fix, even during concurrent scoring', async () => {
  scriptedJudge();
  const grade = () => score(diagnosis, bug, config);
  const [candidate, active] = await Promise.all([withCandidateRubric(grade), grade()]);
  const [diagnosisPrompt, fix, conflict, similarity] = prompts(candidate);
  expect(diagnosisPrompt).toContain('even if other parts are wrong');
  expect(fix).toContain('Use only the response as evidence');
  expect(fix).toContain('KEY POINT: Supplies a working addition fix');
  expect(fix).toContain('RESPONSE_START\n' + diagnosis + '\nRESPONSE_END');
  expect(fix).not.toContain(bug.reference_answer);
  for (const request of prompts(candidate)) {
    expect(request).toContain('A diagnosis alone supplies no fix');
    expect(request).toContain('Implicit behavior and equivalent implementations count');
  }
  expect(conflict).toContain('two incompatible claims or behaviors');
  expect(similarity).toContain('A missing required part is a gap');
  expect(candidate.breakdown).toMatchObject({ coverage_percent: 50, has_contradictions: false });
  expect(candidate.quality_score).toBe(5);
  expect(candidate.quality_score).toBe(active.quality_score);
  expect(prompts(active)[0]).toContain('Judge observable behavior');
  expect(prompts(active).join('\n')).not.toContain('A diagnosis alone supplies no fix');
  expect(prompts(await grade())).toEqual(prompts(active));
});

test.each([
  ['omission', 'Il arrive.', false, true, 5],
  ['incompatible time', 'Il arrive à midi.', true, true, 3],
  ['wrong language', 'He arrives.', false, false, 1]
])('candidate translation keeps coverage, contradiction and language separate for %s', async (_name, answer, conflict, language, expected) => {
  scriptedJudge({ conflict, language });
  const result = await withCandidateRubric(() => score(answer, {
    category: 'translation',
    prompt: 'Translate to French: He arrives at four.',
    reference_answer: 'Il arrive à quatre heures.',
    judge_criteria: ['Reports arrival', 'Gives time as four']
  }, config));
  const requests = prompts(result);
  expect(requests).toHaveLength(5);
  expect(requests.join('\n')).not.toMatch(/For code|Trace only code/);
  expect(requests[2]).toContain('An omission alone is a gap in coverage');
  expect(requests[2]).toContain('two incompatible claims or behaviors, one in each answer');
  expect(requests[2]).toContain('MODEL ANSWER:\n' + answer);
  expect(requests[3]).toContain('what the MODEL ANSWER supplies');
  expect(result.breakdown).toMatchObject({ coverage_percent: 50, has_contradictions: conflict });
  expect(result.gates[0].answer).toBe(language);
  expect(result.quality_score).toBe(expected);
});
