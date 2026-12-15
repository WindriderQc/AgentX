'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { bind } = require('../family-screen-read');
const { familyToolset } = require('../family-tools');

const card = { contract: 'agentx.presentation/v1', id: 'sample', kind: 'text', status: 'visible', title: 'Note' };

test('the Family screen read only binds a currently visible, non-secret modern card', () => {
  const { signal } = new AbortController();
  for (const view of [null, {}, { ...card, status: 'loading' }, { ...card, kind: 'secret' },
    { ...card, status: 'unavailable', observation: 'historical_reference' }]) assert.equal(bind(view, null, signal), null);
});

test('screen arguments cannot substitute another observation or escape its data fields', () => {
  const controller = new AbortController();
  const tool = bind({ ...card, text: 'selected text' }, null, controller.signal);
  for (const args of [{ section: 'details', id: 'foreign' }, { section: 'selection', field: 'text' },
    { section: 'details', offset: -1 }, { section: 'unknown' }]) assert.equal(tool.execute(args).error, 'INVALID_ARGUMENTS');
  assert.equal(tool.execute({ section: 'details', field: '__proto__' }).error, 'UNKNOWN_FIELD');
  assert.equal(tool.execute({ section: 'details', field: 'text' }).value, 'selected text');
  controller.abort();
  assert.equal(tool.execute({ section: 'details' }).error, 'TURN_CANCELLED');
});

test('a missing or expired ecosystem receipt cannot be dereferenced from the saved text', () => {
  const tool = bind({ ...card, kind: 'page', page: 'ecosystem', read: { contract: 'agentx.presentation-read/v1',
    status: 'available', source: 'graphysx.ecosystem', id: 'view_' + 'a'.repeat(64), revision: 'a'.repeat(64),
    narration: 'obsolete rendered data' } }, null, new AbortController().signal);
  const result = tool.execute({ section: 'details' });
  assert.equal(result.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /obsolete rendered data/);
});

test('large requested details survive the Family result budget and can be resumed', async () => {
  const text = 'some "quotation" with a backslash \\ and a newline\n'.repeat(158);
  const tool = bind({ ...card, text }, null, new AbortController().signal);
  const set = familyToolset({ HOUSEHOLD_FAMILY_TOOLS: '' }, { screenRead: tool });
  let offset = 0, full = '', parts = 0;
  do {
    const reply = await set.execute({ function: { name: 'family_read_screen', arguments: { section: 'details', offset } } });
    assert.equal(reply.receipt.status, 'completed');
    assert.ok(reply.message.content.length <= 8000);
    const part = JSON.parse(reply.message.content);
    assert.equal(part.format, 'partial_json_text');
    assert.equal(part.offset, offset);
    full += part.fragment;
    offset = part.nextOffset;
    parts++;
  } while (offset);
  assert.equal(parts, 2);
  assert.equal(JSON.parse(full).text, text);
});

test('refreshing observation timestamps leaves only real changes in the reported display state', () => {
  const node = (state, time) => ({ id: 'server', source: 'synthetic', state, freshness: 'current', observedAt: time });
  const previous = { ...card, read: { live: { data: { nodes: [node('online', 'earlier')] } } } };
  const current = structuredClone(previous);
  current.read.live.data.nodes[0] = { ...node('online', 'later'), effectiveFreshness: 'current' };
  const compare = () => bind(current, previous, new AbortController().signal).execute({ section: 'changes' }).changed;
  assert.deepEqual(compare(), []);
  current.read.live.data.nodes[0].state = 'offline';
  assert.deepEqual(compare(), [{ path: ['read', 'live', 'data', 'nodes', '0', 'state'], before: 'online', after: 'offline' }]);
  current.read.live.data.nodes[0].effectiveFreshness = 'stale';
  assert.ok(compare().some(row => row.path.at(-1) === 'freshness' && row.after === 'stale'));
});
