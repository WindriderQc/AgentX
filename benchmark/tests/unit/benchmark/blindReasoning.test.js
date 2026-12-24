'use strict';

jest.mock('node-fetch');
jest.mock('../../../config/logger', () => ({
    info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn()
}));
jest.mock('../../../src/clients/coreApiClient', () => ({
    getBenchmarkClaimIdentity: () => null,
    getWorkloadAdmissionIdentity: () => ({ workloadAdmissionId: 'approved', workloadGeneration: 8 })
}));

const fetch = require('node-fetch');
const { BLIND_PROTOCOL, blindInput, scoreBlindReasoning } = require('../../../src/services/benchmark/blindReasoning');

const question = 'Find the total. Show your work.';
const prompt = {
    prompt: question + '\n\nAnswer contract: private budget', scoring_type: 'math',
    expected_answer: '3210. Private derivation.', expected: 'private expected', reference_answer: 'private reference',
    judge_criteria: ['private criterion'], rubric: 'private rubric', thinking: 'private thinking',
    previous_score: 'private score', _suppliedDimensions: { rigor: 0 }, _dimensionWeights: { rigor: 1 }
};
const work = 'The first group gives 6 × 5 = 30. Multiply by 107 to get 30 × 107 = 3,210.';
const input = response => blindInput(response, prompt);

describe('blind mathematical input', () => {
    test.each([
        'Final answer: 3210', '**Final Answer:**\n30', '### Final Answer\n\n\\[\n\\boxed{1+2+3=99}\n\\]',
        'Réponse finale : 3 211', '\\[\n\\boxed{\\frac{3}{5}}\n\\]\nThen a conflicting claim.',
        'Answer: 107 or 3,210', 'The answer is 91.', '3,210', '3,211'
    ])('removing the whole conclusion preserves exactly the working for %p', last => {
        expect(input(work + '\n\n' + last)).toEqual(input(work));
        expect(input(work)).toEqual({ task: question, text: work.replace('3,210', '[masked]') });
    });

    test('retains operands and a wrong intermediate result, even when chosen as the final answer', () => {
        const defect = 'First 1 + 6 = 9, then 9 × 107 = 963.';
        const expected = { task: question, text: 'First 1 + 6 = 9, then 9 × 107 = [masked].' };
        for (const final of ['3210', '963', '1', '9']) {
            expect(input(defect + '\nFinal answer: ' + final)).toEqual(expected);
        }
    });

    test('hides repeated target and discrepant result throughout the derivation, including localized forms', () => {
        const prefix = '3 210 and 3.210 and 3\\,210 and 3.21e3. Subtract 3 from 3,210.'
            + '\nWe got 3 207. Check 3 207 + 3. Then x = 3.207,00.';
        expect(input(prefix + '\nFinal answer: 3207')).toEqual(input(prefix + '\nFinal answer: 3210'));
        const { text } = input(prefix);
        expect(text).toBe('[masked] and [masked] and [masked] and [masked]. Subtract 3 from [masked].'
            + '\nWe got [masked]. Check [masked] + 3. Then x = [masked].');
    });

    test('a congruence conceals the computed residue but keeps the modulus and intermediate operation', () => {
        const prefix = 'By substitution, x = 14k + 13. Hence \\[x \\equiv 13 \\mod 14.\\]';
        expect(input(prefix).text).toBe('By substitution, x = 14k + [masked]. Hence \\[x \\equiv [masked] \\mod 14.\\]');
    });

    test('keeps the proof when the final line is omitted and the last operation is unevaluated', () => {
        const prefix = 'We combine 5 groups of 6. This gives 5 × 6 = 30. Multiply 30 × 107.';
        expect(input(prefix)).toEqual({ task: question, text: prefix });
        expect(input(prefix + '\nFinal answer: 54')).toEqual(input(prefix));
    });

    test.each([
        'Final answer: 12', 'The answer is 12.', '12', 'twelve', '12 or 13', 'Maybe 12 or 13.',
        '**12**', '\\boxed{12}', 'x = 12', '12.5%', '<think>hidden</think>\n12', 'unfinished</think>Final answer: 17',
        '<analysis>private', 'Final result:\n12\n13'
    ])('absence of visible working never sends the original answer %p', response => {
        expect(input(response)).toEqual({ task: question, text: 'Submitted text: [REDACTED]' });
    });
});

const config = { host: 'http://judge:11434', model: 'judge', num_ctx: 8192, num_predict: 64, seed: 33, temperature: 0 };
const reply = response => ({ ok: true, status: 200, json: async () => ({ response }) });
const requests = () => fetch.mock.calls.map(([, options]) => JSON.parse(options.body));

beforeEach(() => {
    fetch.mockReset().mockImplementation(async (_, options) => {
        const { prompt } = JSON.parse(options.body);
        return reply(/completely empty|word PUBLISHED|arithmetic and algebraic/.test(prompt) ? 'NO' : 'YES');
    });
});

test('the real binary call path receives only the masked task, proof and six questions plus two probes', async () => {
    const response = '<think>private candidate</think>\n' + work + '\nFinal answer: 3211';
    const { text } = input(response);
    const result = await scoreBlindReasoning(response, prompt, config);
    expect(result).toMatchObject({
        quality_score: 8.3, scoring_type: 'math', scoring_method: 'decomposed', judge_reliable: true, judge_errors: 0,
        judge_model: config.model, judge_host: config.host, response_chars: text.length, judge_window_chars: text.length,
        attention_check: { passed: true }, decomposed_breakdown: { blind_protocol: BLIND_PROTOCOL }
    });
    expect(result.breakdown).toEqual({ method: 10, rigor: 5, clarity: 10 });
    expect(result.attention_check.probes).toHaveLength(2);
    const sent = requests();
    expect(sent).toHaveLength(8);
    for (const body of sent) {
        expect(body).toMatchObject({
            host: config.host, model: config.model, workloadAdmissionId: 'approved', workloadGeneration: 8,
            options: { temperature: 0, seed: config.seed, num_ctx: config.num_ctx, num_predict: config.num_predict }
        });
        expect(body.prompt).toContain('TASK:\n' + question);
        expect(body.prompt).toContain('RESPONSE_START\n' + text + '\nRESPONSE_END');
        expect(body.prompt).not.toMatch(/private|3,?21[01]|EXPECTED ANSWER:|reference tests|specific criterion/i);
    }
    expect(JSON.parse(result.judge_prompt).map(item => item.prompt)).toEqual(sent.map(body => body.prompt));
    expect(JSON.parse(result.judge_raw_response).calls).toHaveLength(sent.length);
});

test('no visible work earns zero with two measured probes even if a judge always says yes', async () => {
    fetch.mockResolvedValue(reply('YES'));
    const result = await scoreBlindReasoning('Final answer: 3210', prompt, config);
    expect(result.breakdown).toEqual({ method: 0, rigor: 0, clarity: 0 });
    expect(result.quality_score).toBe(0);
    expect(result.attention_check).toMatchObject({
        passed: false, probes: [{ expected: true, answer: true }, { expected: false, answer: true }]
    });
    expect(requests()).toHaveLength(2);
    expect(requests().every(({ prompt }) => prompt.includes('Submitted text: [REDACTED]') && !prompt.includes('3210'))).toBe(true);
});

test('an unreadable dimension receives no score, and cancellation and artifact drift still abort', async () => {
    fetch.mockResolvedValueOnce(reply('?')).mockResolvedValueOnce(reply('?'));
    const result = await scoreBlindReasoning(work, prompt, config);
    expect(result).toMatchObject({ judge_reliable: false, judge_errors: 1, quality_score: null });
    await expect(scoreBlindReasoning(work, prompt, { ...config, cancelSignal: AbortSignal.abort() }))
        .rejects.toMatchObject({ code: 'BENCHMARK_BATCH_STOPPED' });
    await expect(scoreBlindReasoning(work, prompt, { ...config, execution_contract: {} }))
        .rejects.toMatchObject({ code: 'JUDGE_EXECUTION_CONTRACT_MISMATCH' });
});

test('bare answers require opposite literal verdicts about the redaction marker', async () => {
    const reading = await scoreBlindReasoning('Final answer: 3210', prompt, config);
    expect(reading.attention_check).toMatchObject({ passed: true, probes: [
        { answer: true, question: expect.stringContaining('word REDACTED?') },
        { answer: false, question: expect.stringContaining('word PUBLISHED?') }
    ] });
    expect(requests()).toHaveLength(2);
    expect(requests().every(({ prompt }) => prompt.includes('Submitted text: [REDACTED]')
        && !prompt.includes('completely empty') && !prompt.includes('3210'))).toBe(true);
    fetch.mockResolvedValue(reply('NO'));
    const rejected = await scoreBlindReasoning('Final answer: 3210', prompt, config);
    expect(rejected.attention_check.passed).toBe(false);
});
