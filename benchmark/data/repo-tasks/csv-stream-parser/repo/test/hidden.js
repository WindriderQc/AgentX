const assert = require('node:assert/strict');
const CsvStream = require('../src/CsvStream');

function read(chunks) {
  const stream = new CsvStream();
  return [...chunks.flatMap((chunk) => stream.push(chunk)), ...stream.end()];
}
const cases = [
  ['a,b\r\nc,d', [['a', 'b'], ['c', 'd']]],
  ['"say ""hi""",2\n', [['say "hi"', '2']]],
  ['"line1\nline2",x\r\n', [['line1\nline2', 'x']]],
  ['"keep\r\ncrlf"\n', [['keep\r\ncrlf']]],
  ['a\n\nb\n', [['a'], [''], ['b']]],
  ['a,\n,b', [['a', ''], ['', 'b']]],
  ['a,', [['a', '']]],
  ['""', [['']]],
  ['"",""\n', [['', '']]],
  ['5" pipe,ok\n', [['5" pipe', 'ok']]],
  ['a\rb,c\n', [['a\rb', 'c']]],
  ['tail\r', [['tail\r']]],
  ['', []]
];
for (const [text, expected] of cases) {
  assert.deepEqual(read([text]), expected, JSON.stringify(text));
  assert.deepEqual(read([...text]), expected, 'by character ' + JSON.stringify(text));
  for (let cut = 1; cut < text.length; cut += 1) {
    assert.deepEqual(read([text.slice(0, cut), text.slice(cut)]), expected, `cut ${cut} ${JSON.stringify(text)}`);
  }
}
const early = new CsvStream();
assert.deepEqual(early.push('a\r'), []);
assert.deepEqual(early.push('\nb'), [['a']]);
assert.deepEqual(early.end(), [['b']]);
assert.throws(() => read(['"open']), SyntaxError);
assert.throws(() => read(['"a"b\n']), SyntaxError);
assert.throws(() => read(['"a" \n']), SyntaxError);
const closed = new CsvStream();
closed.end();
assert.throws(() => closed.push('a'), Error);
