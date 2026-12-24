const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const evaluate = require('../src/evaluate');

for (const [text, expected] of [
  ['2 ^ 3 ^ 2', 512], ['-2 ^ 2', -4], ['(-2) ^ 2', 4], ['2 ^ -1', 0.5], ['2 ^ -2 ^ 2', 0.0625],
  ['8 / 4 / 2', 1], ['10 - 4 - 3', 3], ['2 * -3', -6], ['--4', 4], ['-+-4', 4], ['3 - -2', 5],
  ['  1.5*4 ', 6], ['((7))', 7], ['2+3*4^2/8-1', 7], ['6 / 2 * 3', 9]
]) assert.equal(evaluate(text), expected, text);
for (const text of ['', '   ', '1 2', '1 + * 2', '(1', '1)', '()', '2(3)', '1.', '.5', '1 $ 2', '1..2', '^2', '3 a']) {
  assert.throws(() => evaluate(text), SyntaxError, JSON.stringify(text));
}
assert.throws(() => evaluate('1 / 0'), RangeError);
assert.throws(() => evaluate('4 / (2 - 2)'), RangeError);
const source = fs.readFileSync(path.join(__dirname, '../src/evaluate.js'), 'utf8');
assert.doesNotMatch(source, /\beval\s*\(|\bFunction\s*\(|require\(/);
