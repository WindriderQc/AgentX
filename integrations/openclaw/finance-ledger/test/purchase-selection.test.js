import test from 'node:test';
import assert from 'node:assert/strict';
import { createPurchaseSelection } from '../purchase-selection.js';

const context = id => ({ agentId: 'books', sessionKey: 'agent:books:subagent:' + id });
const first = { id: 'first', date: '2024-03-01', description: 'Test shop', flowCents: -2300 };
const second = { ...first, id: 'second', date: '2024-04-02', flowCents: -1700 };
const read = (rows, extra) => ({ authority: 'agentx.core', action: 'transactions', requested: { q: 'Test shop' },
  totals: { count: rows.length }, truncated: false, rows, ...extra });
const decision = (...rows) => ({ transactions: rows.map(({ id }) => ({ id, category: 'food' })) });

test('even a one-row request, a split batch or a later narrower guess cannot pick an ambiguous purchase', () => {
  for (const requested of [decision(first), decision(second, first)]) {
    const guard = createPurchaseSelection(), child = context('a');
    const note = guard.observe(child, read([second, first])).purchaseSelection;
    assert.deepEqual(note.candidates.map(c => [c.date, c.flowCents]), [[second.date,-1700],[first.date,-2300]]);
    assert.equal(guard.beforeDecision(child, { rules: [{ pattern: 'shop', category: 'food' }] }).status, 'selection_required');
    guard.observe(child, read([first], { requested: { from: first.date, to: first.date } }));
    assert.equal(guard.beforeDecision(child, requested).status, 'selection_required');
    assert.equal(guard.beforeDecision(child, { rules: [{pattern:'test shop',category:'food'}] }).transactionsUpdated, 0);
    const followup = context('b');
    assert.equal(guard.beforeDecision(followup, decision(first)).status, 'lookup_required');
    guard.observe(followup, read([second], { requested: { from: second.date, to: second.date } }));
    assert.equal(guard.beforeDecision(followup, decision(second)), undefined);
    assert.equal(guard.beforeDecision(followup, decision(first, second)).status, 'lookup_required');
    guard.end(followup.sessionKey);
    assert.equal(guard.beforeDecision(followup, decision(second)).status, 'lookup_required');
  }
});

test('paging cannot authorize a row, separate exact purchases can be submitted together, and direct callers retain their scope', () => {
  const guard = createPurchaseSelection(), child=context('c');
  guard.observe(child, read([first], {totals:{count:2}, truncated:true}));
  assert.equal(guard.beforeDecision(child, decision(first)).status,'selection_required');
  const other=context('d');
  guard.observe(other, read([first],{requested:{}, totals:{count:1}}));
  assert.equal(guard.beforeDecision(other,decision(first)).status,'lookup_required');
  guard.observe(other, read([first]));guard.observe(other, read([second]));
  assert.equal(guard.beforeDecision(other,decision(first,second)), undefined);
  assert.equal(guard.beforeDecision({agentId:'books',sessionKey:'agent:books:main'}, decision(first,second)),undefined);
});
