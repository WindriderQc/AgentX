'use strict';

const { intermediateChecks } = require('../../../src/services/scoring/intermediateChecks');

describe('exact intermediate claims', () => {
    test.each([
        ['6 × (9 + 2) = 66', true],
        ['(2 + 6) × 4 = 40', false],
        ['3 + 2 * 5 = 13', true],
        ['-2^4 = -16', true],
        ['(-2)^4 = 16', true],
        ['$$ 12 \\div 3 = 7 $$', false],
        ['First $4 \\cdot 6 = 24$ and then $24 + 7 = 32$.', false],
        ['\\[\\frac{15}{3} = 4\\]', false],
        ['1 - 5 ≡ 3 (mod 7)', true],
        ['1 - 5 ≡ 4 (mod 7)', false],
        ['\\( 3^{8} \\equiv 1 \\pmod{10} \\)', true],
        ['\\( 3^{8} \\equiv 2 \\mod 10 \\)', false],
        ['$$ 3^4 = 81 \\equiv 1 \\pmod{10} $$', true],
        ['9007199254740993 = 9007199254740992', false],
        ['\\[ 2^{1024} \\equiv 1 \\pmod{3} \\]', true],
        ['2 * 3 = 4 * 2 = 8', false]
    ])('%s', (text, valid) => {
        const result = intermediateChecks(text);
        expect(result.status).toBe(valid ? 'no-conflict' : 'contradiction');
        expect(result.failed).toBe(valid ? 0 : 1);
    });

    test('reports the first divergent intermediate values, not the expected answer', () => {
        expect(intermediateChecks('4 × 9 = 36 ≡ 3 (mod 7)')).toMatchObject({
            checked: 2, failed: 1, examples: [{ kind: 'congruence', left: '1', right: '3' }]
        });
    });

    test.each([
        'Modulo 7:\n- $5^2 = 4$',
        'Modulo 7:\n$5^2 = 4$',
        'Since $25 = 4$ (mod 7), proceed.',
        '$2+2 = 5$ is invalid.',
        'Modulo 7, $5^2 = 4$.'
    ])('avoids treating a qualified claim as an unconditional equality %s', text => {
        expect(intermediateChecks(text).failed).toBe(0);
    });

    test('limits an explicit order heading to its own list', () => {
        const work = '**Find the order of 3 mod 10.**\n\n- $3^2 = 9$\n- $3^4 = 81 ≡ 4$\n\n- $17 ≡ 8$';
        expect(intermediateChecks(work)).toMatchObject({
            checked: 3, failed: 1, examples: [{ kind: 'congruence', left: '1', right: '4' }]
        });
    });

    test.each([
        '', '9.3 × 3 = 7.6', 'x − 3 + 6 = 4', '3 + 2 = 5 + x', '12 = 18 ≈ 19',
        '1/3 = 0.33', '1/0 = 5', '21 ≡ 6', '3 ≡ 0 (mod 0)', '10,000 - 1 = 9',
        '2^3^4 = 5', '3^60000 = 0', '0^0 = 0', '-3! = 4', '5% = 2', '00 = 1',
        '1e4 = 3', '2(4-3) = 5', 'Correction: $5+3=6$ was wrong. $5+3=8$',
        'Not sure $8 = 6$?', 'It is not true that $4 = 6$.', '- 3 × 5 = 15', '1 \\neq 3', '2 + 4 = 8 or 6', '$1+2=4$ is incorrect.',
        'globalThis.flag() = 3', '(1+4)×(1+2 = 17', '('.repeat(1000) + '2 = 1'
    ])('abstains for unsupported or ambiguous input %s', text => {
        expect(intermediateChecks(text).status).toBe('unchecked');
    });

    test('bounds work per response and diagnostic data', () => {
        const repeated = '5+8=14\n'.repeat(500);
        expect(intermediateChecks(repeated)).toMatchObject({ checked: 128, failed: 128 });
        expect(intermediateChecks(repeated).examples).toHaveLength(3);
        expect(intermediateChecks(repeated.repeat(8)).status).toBe('unchecked');
    });
});
