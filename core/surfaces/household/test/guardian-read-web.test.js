'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { forTurn } = require('../guardian-read-tools');
const call = query => ({ function: { name: 'web_search', arguments: { query } } });
test('guardian search needs the same Family grant, and allows only one bounded read', async () => {
  const env = { HOUSEHOLD_GUARDIAN_TOOLS: 'math' };
  const opts = { backend: 'agentx', packId: 'kidx_nestor' };
  assert.deepEqual(forTurn(env, opts).names, ['math']);
  const queries = [];
  const familyTools = { names: ['web_search'], definitions: [{ type: 'function', function: { name: 'web_search' } }],
    execute: async input => {
      queries.push(input.function.arguments.query);
      return { message: { role: 'tool', content: 'Public result' }, receipt: { status: 'completed' } };
    } };
  assert.deepEqual(forTurn(env, { ...opts, packId: 'personal_operator', familyTools }).names, ['math']);
  const tools = forTurn(env, { ...opts, familyTools });
  assert.equal((await tools.execute(call('x'.repeat(351)))).receipt.status, 'refused');
  assert.equal((await tools.execute(call('  lunar orbit  '))).receipt.status, 'completed');
  assert.equal((await tools.execute(call('lunar orbit'))).receipt.status, 'completed');
  assert.equal((await tools.execute(call('a different query'))).receipt.status, 'refused');
  assert.deepEqual(queries, ['lunar orbit']);
});
