const assert = require('node:assert/strict');
const applyPatch = require('../src/applyPatch');

const source = { list: ['a', 'c'], name: 'old' };
const result = applyPatch(source, [
  { op: 'add', path: '/list/1', value: 'b' },
  { op: 'replace', path: '/name', value: 'new' }
]);
assert.deepEqual(result, { list: ['a', 'b', 'c'], name: 'new' });
assert.deepEqual(source, { list: ['a', 'c'], name: 'old' });
assert.throws(() => applyPatch(source, [{ op: 'remove', path: '/missing' }]));
