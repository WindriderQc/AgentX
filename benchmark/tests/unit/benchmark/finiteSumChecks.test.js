'use strict';

const { finiteSumChecks } = require('../../../src/services/scoring/finiteSumChecks');

const sum = 'T = 3 + 4 + … + 13 + 14';

describe('explicit finite sum identities', () => {
    test('detects a wrong number of pairs even if the product itself is correct', () => {
        const work = [
            'To find $T = 3 + 4 + \\dots + 14$ using pairs:',
            '$$ T = 14 + 13 + 12 + \\cdots + 4 + 3 $$',
            '$$ 2T = 17 \\times 6 = 102 $$'
        ].join('\n');
        expect(finiteSumChecks(work)).toEqual([{
            kind: 'finite-sum', expression: '2T = 17 × 6', left: '204', right: '102', valid: false
        }]);
    });

    test('accepts both pairing methods and a general integer multiplier', () => {
        expect(finiteSumChecks([
            'Let \\(T = \\quad\\; 3 + 4 + \\ldots + 14\\)',
            '\\[ T = 17 \\cdot 6 \\]',
            '$2 T = 12 * 17 = [masked]$',
            '3 × T = 18 · 17.',
            '3T = 18 × 17 = 306'
        ].join('\n'))).toEqual([
            expect.objectContaining({ expression: 'T = 17 × 6', left: '102', valid: true }),
            expect.objectContaining({ expression: '2T = 12 × 17', left: '204', valid: true }),
            expect.objectContaining({ expression: '3T = 18 × 17', left: '306', valid: true })
        ]);
    });

    test('keeps exact products above the floating-point integer limit', () => {
        const checks = finiteSumChecks('Q = 0 + 1 + ... + 999999999999\nQ = 999999999999 × 500000000000');
        expect(checks[0]).toMatchObject({ valid: true, left: '499999999999500000000000' });
    });

    test('abstains on conflicting declarations without losing an unrelated sum', () => {
        const work = [sum, 'T = 3 × 4', 'K = 9 + 8 + ... + 5', 'K = 5 × 7', 'T = 1 + 2 + ... + 7'];
        expect(finiteSumChecks(work.join('\n'))).toEqual([
            expect.objectContaining({ expression: 'K = 5 × 7', valid: true })
        ]);
    });

    test.each([
        'T = 1 + ... + 14', 'T = 2 + 4 + ... + 14', 'T = 4 + 3 + ... + 14',
        'T = 3 + 4 + 5 + ... + 4 + 5', 'T = 3 + 4 + ... + 12 + 14',
        'T = 3 + 4 + ... + 5 + ... + 14', 'T = 3 + 4 + ... + 14.5',
        'T = -3 + 4 + ... + 14', '2T = 3 + 4 + ... + 14', 'T = 3 + 4 + ... + n'
    ])('does not infer a range from %s', declaration => {
        expect(finiteSumChecks(declaration + '\nT = 3 × 4')).toEqual([]);
    });

    test.each([
        'T = 103', '17 × 6 = 103', 't = 3 * 4', 'T_1 = 3 * 4', 'T₂ = 3 * 4', '2T₁ = 3 * 4',
        '-2T = 3 * 4', '1/2T = 3 * 4', 'U + 2T = 3 * 4', 'T = 3 * 4 + 90', 'T = 3 × 4.5',
        'T = 3 × 4 \\pmod{5}', 'T = 3 × 4 = 12 (mod 5)', 'T = 3 × 4?', 'If $T = 3 × 4$',
        'Correction:\nT = 3 × 4', 'T = 3 × 4 × 2', 'T = 3 × (4)', 'T = 3 × 4^2'
    ])('does not infer a product from %s', claim => {
        expect(finiteSumChecks(sum + '\n' + claim)).toEqual([]);
    });

    test('does not bind a later definition retroactively or use incomplete input', () => {
        expect(finiteSumChecks('T = 3 × 4\n' + sum)).toEqual([]);
        expect(finiteSumChecks(null)).toEqual([]);
        expect(finiteSumChecks(sum + '\nT = 3 × 4\n' + 'X'.repeat(65536))).toEqual([]);
    });
});
