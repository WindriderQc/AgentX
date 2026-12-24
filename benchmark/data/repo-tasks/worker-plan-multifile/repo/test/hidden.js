const assert = require('node:assert/strict');
const plan = require('../src/plan');

const task = (id, duration, needs = [], priority) => ({ id, duration, needs, ...(priority === undefined ? {} : { priority }) });
const rows = (tasks, workers) => plan(tasks, workers).map(({ id, worker, start, end }) => [id, worker, start, end]);

assert.deepEqual(rows([], 1), []);
// Priority applies among ready tasks only, then input order.
assert.deepEqual(rows([task('a', 2), task('b', 1, [], 5), task('c', 1, ['a'], 9), task('d', 1)], 1),
  [['b', 0, 0, 1], ['a', 0, 1, 3], ['c', 0, 3, 4], ['d', 0, 4, 5]]);
assert.deepEqual(rows([task('low', 1, [], -1), task('none', 1)], 1), [['none', 0, 0, 1], ['low', 0, 1, 2]]);
// A free worker never waits for a better task while another one is ready.
assert.deepEqual(rows([task('long', 5), task('short', 1), task('next', 3, ['short'], 1), task('fill', 1)], 2),
  [['long', 0, 0, 5], ['short', 1, 0, 1], ['next', 1, 1, 4], ['fill', 1, 4, 5]]);
// A free worker may have to stay idle; the lowest free worker is used.
assert.deepEqual(rows([task('root', 3), task('x', 1, ['root']), task('y', 1, ['root'])], 3),
  [['root', 0, 0, 3], ['x', 0, 3, 4], ['y', 1, 3, 4]]);
assert.deepEqual(rows([task('late', 1, ['p', 'q']), task('p', 2), task('q', 4)], 2),
  [['p', 0, 0, 2], ['q', 1, 0, 4], ['late', 0, 4, 5]]);
// Zero-length work releases its dependents and its worker at once.
assert.deepEqual(rows([task('gate', 0), task('after', 2, ['gate'])], 1), [['gate', 0, 0, 0], ['after', 0, 0, 2]]);

assert.throws(() => plan([task('a', 1, ['b']), task('b', 1, ['a'])], 1), Error);
assert.throws(() => plan([task('a', 1, ['a'])], 1), Error);
assert.throws(() => plan([task('a', 1, ['ghost'])], 1), Error);
assert.throws(() => plan([task('a', 1), task('a', 2)], 1), Error);
for (const workers of [0, -1, 1.5, '2', undefined]) assert.throws(() => plan([task('a', 1)], workers), RangeError);

const input = [task('b', 1, ['a']), task('a', 1)];
const before = structuredClone(input);
plan(input, 1);
assert.deepEqual(input, before);
