'use strict';

const { numericConclusion } = require('../../../src/services/scoring/numericConclusion');

function read(response, expected = '17', config = {}) {
    return numericConclusion({ response, expected_answer: expected, deterministic_scoring: { type: 'numeric', ...config } });
}

describe('numericConclusion', () => {
    test('matches a selection count to its restated sample and population', () => {
        const answer = 'C(7, 2) = 21\nThere are **21** ways to choose a team of 2 students from a class of 7.';
        expect(read(answer, 21).correct).toBe(true);
        expect(read(answer, 7)).toEqual({ correct: false, value: 21, expected: 7 });
        expect(read('C(7,2) = 21\nThere are 21 different ways to choose the team.', 21).correct).toBe(true);
    });

    test.each([
        'There are 20 ways to choose 2 from 7.',
        'There are 21 different ways to choose 3 from 7.',
        'There are 21 ways to choose 2 from 8.',
        'There are 21 ways to choose a minimum of 2 students from a class of 7.',
        'There are 21 ways to choose 2 from 7 or 8.',
        'There are 21 ways to choose 2 from 7, maybe 22.',
        'There are 21 ways to choose 2 from 7. Actually, 19.'
    ])('abstains on an inconsistent selection summary %s', summary => {
        expect(read('C(7, 2) = 21\n' + summary, 21).value).toBeNull();
    });

    const probability = '### 2. Final result:\n$$P(Y = 4) = \\frac{6}{16} = \\frac{3}{8}$$\n'
        + '**Decimal form:** $0.375$\n**Percentage:** $37.50\\%$';
    test('requires exact agreement between every form in a final probability block', () => {
        expect(read(probability, 0.375).correct).toBe(true);
        expect(read(probability, 4)).toEqual({ value: 0.375, expected: 4, correct: false });
        expect(read('Answer: P(Z=0) = 0/2\nDecimal: 0.0\nPercentage: 0%', 0).correct).toBe(true);
    });

    test.each([
        ...['Ignore this ', 'No ', 'An alternative ', 'Ignore. '].map(prefix => prefix + probability.slice(7)),
        probability.replace('6}', '5}'), probability.replace('8}', '0}'),
        probability.replace('0.375', '0.37500000000000001'),
        probability.replace('37.50', '37.49999999999999999'),
        probability.replace('37.50\\%', '37.50'),
        probability.replace('3}{8}', '3}{8} = P(Y=5) = 3/8'),
        probability.replace('0.375', '0.375 or 0.37'),
        'Answer: 0.2.\n' + probability, probability + '\nAnother result: 0.2.',
        'Answer: P(X=1) = 5/2\nDecimal: 2.5\nPercentage: 250%'
    ])('rejects ambiguous, impossible or conflicting probability forms %s', answer => {
        expect(read(answer, 0.375, { numeric_tolerance: 1 }).value).toBeNull();
    });

    test.each([
        ['17', 17],
        ['seventeen', 17],
        ['The final result is minus thirty-five.', -35],
        ['Using the earlier count, we get exactly sixty-four as our final answer.', 64],
        ['Answer: nineteen.', 19],
        ['**Final Answer:**\nThe sum is **1,432**.', 1432],
        ['Final answer: The product equals 56.', 56],
        ['zero', 0],
        ['x=6. Final answer 13', 13],
        ['**-11**', -11],
        ['\x60+4.5\x60', 4.5],
        ['−1,234.125', -1234.125],
        ['2.4e-3', 0.0024],
        ['x = -3', -3],
        ['\\[\\boxed{-.5}\\]', -0.5],
        ['The answer is 7/8.', 0.875],
        ['Final answer: 21/5, 4.2', 4.2],
        ['Answer: $-0.250$, $\\frac{-1}{4}$.', -0.25],
        ['0 / 7, 0.0', 0],
        ['Final result: €2,567.44', 2567.44],
        ['The final value is 24.32 dollars.', 24.32],
        ['**Answer:** $\\dfrac{7}{20}$ ≈ 0.35 (about 35%)', 0.35],
        ['Final answer:\n\\[\\boxed{\\frac{3}{8}=0.375=37.5\\%}\\]', 0.375],
        ['The fraction is 3/4 or 75%.', 0.75],
        ['The rate is 45 percent.', 0.45],
        ['Final answer: 8 percentage points.', 8],
        ['The floor area is exactly 13 square feet.', 13],
        ['The price is $16.80.', 16.8],
        ['9 + 10 = **19**', 19],
        ['**Result:**\n\n\\boxed{2+4+6=12}', 12],
        ['The rate is 8%. The final value is $14.50.', 14.5],
        ['The net cost = $14 - $3 = **$11**', 11],
        ['A count of 3 is wrong. The final answer is 7.', 7],
        ['The cost was $15.\r\n\r\n**4**', 4],
        ['x = 4\nFinal answer:\n\n**6**', 6],
        ['Final answer: 0. Check: 6 - 6 = 0.', 0]
    ])('selects a conclusion independently of the reference in %s', (response, value) => {
        expect(read(response, value)).toEqual({ correct: true, value, expected: value });
        expect(read(response, -987)).toEqual({ correct: false, value, expected: -987 });
    });

    test.each([
        null, {}, '', '  ', 'I measured 17 samples.', 'Cannot answer.',
        'Final answer: The sum is 17 or 18.', 'Final answer:\nThe sum is not 17.',
        'Final answer: The sum is 17.\nFinal answer: 18.',
        'The answer is not 17.', '17 is wrong.', 'The answer is 17. This is incorrect.',
        'The answer is 17 or 16.', '17 or\n16', 'The answer is 17.\nOr maybe 19.',
        'The final answer is 17.\nActually, 18.', 'Answer: 17. It could be 18.',
        'The answer is 17 and 18.', 'The answer is at most 17.', 'It is between 16 and 17.',
        'The answer is not:\n17', 'Final answer: 17?\n', 'Maybe the answer is 17.',
        '17\n18', 'Final answer: 17.\n18', 'Final answer: 17. Final answer: 18.',
        'The answer is 17. The result is 18.', '\\boxed{17} or \\boxed{18}',
        'x = 17, y = 18', 'x = 17 or x = 18', '17–18', '17 - 18', '17/0', '17,23',
        'x = 17\nFinal answer: I cannot tell.', 'x = 17\nFinal answer:\n18 or 19',
        'x=4. It is 17 or 18.', '17. 18.', 'The answer is 17. Actually, it is 18.',
        'x=5. I have no answer.', 'Final answer: 17. But 18 is also possible.',
        '50% = 0.7', '7/0 = 8', 'The result is 17. The result is ...',
        'Final answer: 21/5, 4.2001', 'Final answer: 4.2, 22/5', '1/3, 0.3333333333333333',
        'Final answer: 0/0, 0.0', '1/2, 0.5, 0.5', '1/2,0.5', '1/2, 0,5', '17, 17',
        'There is 1 tile and there are 2 segments.', 'x=3. Try 4.',
        'Answer: one hundred and five.', 'The answer is twelve or ten.',
        'This gives twenty or thirty as the answer.', 'two hundred', 'twenty-thirteen',
        '17.8.1', '17:32', '1e350', '1e-400', '9007199254740993', '17^2', '17**2',
        'Final answer: 17 + 2', 'The answer is 17 million.', 'Final answer: 16 = 17',
        'x=4. x=17. x=17.', '17.42% or 17', 'Final answer: 25% = 0.75', '17'.repeat(40000)
    ])('abstains on disputed, ambiguous or unsupported input %#', response => {
        expect(read(response)).toEqual({ correct: null, value: null, expected: 17 });
    });

    test('takes a time series measurement only for an explicit scalar aggregation', () => {
        const data = 'Readings: (14:10, 3), (14:15, 26). ';
        const row = {
            prompt: data + 'Give the mean reading.',
            output_contract: { type: 'number_only' },
            deterministic_scoring: { type: 'numeric' },
            expected_answer: '14.5', response: '(14:20, 14.5)'
        };
        expect(numericConclusion(row)).toEqual({ value: 14.5, expected: 14.5, correct: true });
        expect(numericConclusion({ ...row, expected_answer: '10' })).toEqual({ value: 14.5, expected: 10, correct: false });
        for (const patch of [
            { prompt: 'Give the median.' }, { prompt: data + 'When is the maximum?' },
            { prompt: data + 'Find the mean time.' }, { prompt: data + 'Return the pair with minimum reading.' },
            { output_contract: null }, { response: '(24:65, 14.5)' }, { response: '(14:20, 14,5)' },
            { response: '(14:20, 13) or (14:21, 14.5)' }, { response: '14:20' }
        ]) expect(numericConclusion({ ...row, ...patch }).correct).toBeNull();
    });

    test('never reads the grade, hidden reasoning or a leaked key in the steps', () => {
        const row = {
            deterministic_scoring: { type: 'numeric' }, expected_answer: '17',
            response: '4 + 13 = 17. Final answer: 6.', thinking: '17', matched_expected: true,
            quality_score: 10, deterministic_score: 10, deterministic_details: '17'
        };
        expect(numericConclusion(row)).toEqual({ correct: false, value: 6, expected: 17 });
        expect(numericConclusion({ ...row, response: '' }).value).toBeNull();
        expect(numericConclusion({ ...row, response_truncated: true }).value).toBeNull();
        expect(numericConclusion({ ...row, truncation: { response_truncated: true } }).value).toBeNull();
        expect(numericConclusion({ ...row, deterministic_scoring: { type: 'exact' } }).correct).toBeNull();
    });

    test('resolves authored keys separately and abstains on an unreadable key', () => {
        expect(read('17', '$17. Work: 20 - 3.').correct).toBe(true);
        expect(read('0.4', 'p = 8/20 = 2/5 = 0.4').correct).toBe(true);
        expect(read('17', '17 or 18')).toEqual({ correct: null, value: 17, expected: null });
        expect(read('17', null)).toEqual({ correct: null, value: 17, expected: null });
    });

    test('honors absolute, relative, default and zero tolerance, including zero as the key', () => {
        expect(read('17.0002').correct).toBe(true);
        expect(read('17.0002', 17, { numeric_tolerance: 0 }).correct).toBe(false);
        expect(read('16.75', '17', { numeric_tolerance: 0.25 }).correct).toBe(true);
        const relative = { numeric_tolerance: 0.05, relative_match: true };
        expect(read('-21', -20, relative).correct).toBe(true);
        expect(read('-21.1', -20, relative).correct).toBe(false);
        expect(read('0.03', 0, relative).correct).toBe(true);
        expect(read('17', '17', { numeric_tolerance: -1 }).correct).toBeNull();
    });
});
