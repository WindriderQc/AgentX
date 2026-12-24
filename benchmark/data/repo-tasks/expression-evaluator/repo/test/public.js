const assert = require('node:assert/strict');
const evaluate = require('../src/evaluate');

assert.equal(evaluate('1 + 2 * 3'), 7);
assert.equal(evaluate('(1 + 2) * 3'), 9);
assert.equal(evaluate('2 * 3 ^ 2'), 18);
assert.equal(evaluate('-3 + 5'), 2);
assert.throws(() => evaluate('1 +'), SyntaxError);
