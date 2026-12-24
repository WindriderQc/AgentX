const assert = require('node:assert/strict');
const CsvStream = require('../src/CsvStream');

const stream = new CsvStream();
assert.deepEqual(stream.push('a,b\n1,'), [['a', 'b']]);
assert.deepEqual(stream.push('"x,y"\n'), [['1', 'x,y']]);
assert.deepEqual(stream.end(), []);
