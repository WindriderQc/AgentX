const assert = require('node:assert/strict');
const plan = require('../src/plan');

assert.deepEqual(plan([
  { id: 'build', duration: 4, needs: [] },
  { id: 'test', duration: 2, needs: ['build'] },
  { id: 'docs', duration: 1, needs: [] }
], 2), [
  { id: 'build', worker: 0, start: 0, end: 4 },
  { id: 'docs', worker: 1, start: 0, end: 1 },
  { id: 'test', worker: 0, start: 4, end: 6 }
]);
