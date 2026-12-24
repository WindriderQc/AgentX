const assert = require('node:assert/strict');
const applyPatch = require('../src/applyPatch');

const one = (document, op, path, value) => applyPatch(document, [op === 'remove' ? { op, path } : { op, path, value }]);
assert.deepEqual(one([1, 2, 3], 'remove', '/1'), [1, 3]);
assert.deepEqual(one([1], 'add', '/-', 2), [1, 2]);
assert.deepEqual(one([1], 'add', '/1', 2), [1, 2]);
assert.deepEqual(one([1, 2], 'replace', '/0', 9), [9, 2]);
assert.deepEqual(one({ 'a/b': 1, 'm~n': 2, '~1': 3 }, 'remove', '/a~1b'), { 'm~n': 2, '~1': 3 });
assert.deepEqual(one({ 'm~n': 2 }, 'replace', '/m~0n', 3), { 'm~n': 3 });
assert.deepEqual(one({ '~1': 3 }, 'replace', '/~01', 4), { '~1': 4 });
assert.deepEqual(one({ '': 1 }, 'replace', '/', 2), { '': 2 });
assert.deepEqual(one({ a: 1 }, 'replace', '', [1]), [1]);
assert.deepEqual(one({ a: null }, 'replace', '/a', false), { a: false });
assert.deepEqual(one({ a: 1 }, 'add', '/a', 2), { a: 2 });
assert.deepEqual(one({ a: { x: 1, y: [2] } }, 'test', '/a', { y: [2], x: 1 }), { a: { x: 1, y: [2] } });

for (const [document, op, path, value] of [
  [[1], 'add', '/2', 0], [[1], 'add', '/01', 0], [[1], 'add', '/x', 0], [[1], 'replace', '/1', 0],
  [[1], 'replace', '/-', 0], [[1], 'remove', '/-'], [[1], 'remove', '/length'], [{}, 'replace', '/a', 1],
  [{}, 'add', '/a/b', 1], [{ a: 1 }, 'add', '/a/b', 1], [{}, 'remove', '/toString'], [{}, 'add', 'a', 1],
  [{}, 'add', '/a~2', 1], [{ a: 1 }, 'test', '/a', '1'], [{ a: [1, 2] }, 'test', '/a', [2, 1]],
  [{ a: [] }, 'test', '/a', {}], [{ a: 1 }, 'test', '/b', 1], [{ a: 1 }, 'move', '/a', 1], [{ a: 1 }, 'remove', '']
]) assert.throws(() => one(document, op, path, value), Error, JSON.stringify([document, op, path, value]));
assert.throws(() => applyPatch({ a: 1 }, [{ op: 'add', path: '/b' }]), Error);

// A failed list leaves the input untouched, and results share nothing with inputs.
const source = { a: { b: [1] }, keep: { x: 1 } };
const before = structuredClone(source);
assert.throws(() => applyPatch(source, [
  { op: 'add', path: '/a/b/-', value: 2 }, { op: 'test', path: '/a/b/0', value: 'no' }
]), Error);
assert.deepEqual(source, before);
const value = { deep: [1] };
const operations = [{ op: 'add', path: '/n', value }, { op: 'add', path: '/n/deep/-', value: 2 }];
const result = applyPatch(source, operations);
assert.deepEqual(result.n, { deep: [1, 2] });
assert.deepEqual(value, { deep: [1] });
result.keep.x = 2;
assert.deepEqual(source, before);
