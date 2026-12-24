import assert from 'node:assert/strict';
import test from 'node:test';
import Ajv from 'ajv';
import { createFinanceActions } from './finance-actions.mjs';

function fixture(...data) {
  const calls = [];
  const fetchImpl = async (url, { method, body, redirect }) => {
    calls.push({ path: url.pathname, method, redirect, body: body && JSON.parse(body) });
    const result = data.shift();
    if (result instanceof Error) throw result;
    return Response.json({ status: 'success', data: result });
  };
  const [categorize, plan] = createFinanceActions({ baseUrl: 'http://ledger.invalid', fetchImpl });
  return { calls, categorize, plan };
}

const id = 'a'.repeat(24);
const category = 'Épicerie';
const tags = ['test-1'];
const transaction = { scope: 'transaction', id, category, tags };
const add = { op: 'add', section: 'watch', label: 'Test échéance', dueDate: '2028-02-29' };
const update = { ...add, op: 'update', section: 'openItems', expectedDueDate: null };
const row = { title: update.label, detail: 'private', dueDate: null, recurrence: 'monthly' };

test('strict action schemas reject dual writes, raw operations and ambiguous scopes before any request', async () => {
  const { categorize, plan, calls } = fixture();
  assert.deepEqual([categorize.name, plan.name], ['finance_categorize', 'finance_apply_plan']);
  const ajv = new Ajv({ strict: true, ownProperties: true });
  for (const [tool, inputs] of [
    [categorize, [
      { ...transaction, pattern: 'shop' }, { ...transaction, scope: 'all_ledgers_past_and_future' },
      { ...transaction, createdBy: 'other' }, { ...transaction, ledger: 'perso' },
      { ...transaction, category: null }, { ...transaction, category: '' }, { ...transaction, tags: ['a', 'a'] },
      { ...transaction, id: 'wrong' }, { ...transaction, tags: Array(9).fill('tag') },
      { ...transaction, tags: ['test-1234'] }, { ...transaction, rules: [{ pattern: 'shop', category }] },
      { transactions: [transaction, transaction] }, { rules: [{ pattern: 'shop', category }] }
    ]],
    [plan, [
      { ...add, op: 'done' }, { ...add, op: 'remove' }, { ...add, op: 'set' }, { ...add, section: 'assets' },
      { ...add, expectedDueDate: null }, { ...add, op: 'update' }, { ...add, label: ' ' },
      { ...add, label: 'x'.repeat(121) }, { ...add, label: 'test\ntext' }, { ...add, dueDate: '2028-29-01' },
      { ...update, index: 1 }, { ...update, match: 'test' }, { ...update, amountCents: 100 },
      { ...update, item: { kind: 'payment' } }, { ...update, ops: [add] }
    ]]
  ]) {
    const validate = ajv.compile(tool.inputSchema);
    for (const args of inputs) {
      assert.equal(validate(args), false);
      await assert.rejects(tool.execute(args), /Invalid/);
    }
  }
  await assert.rejects(plan.execute({ ...add, dueDate: '2027-02-29' }), /Invalid/);
  await assert.rejects(plan.execute({ ...update, expectedDueDate: '2027-04-31' }), /Invalid/);
  assert.deepEqual(calls, []);
});

test('one Core decision changes no rule and never returns the description, id or category', async () => {
  const { categorize, calls } = fixture({ saved: [{ id, category, tags, description: 'private' }], transactionsUpdated: 0 });
  assert.deepEqual(await categorize.execute(transaction),
    { authority: 'agentx.core', scope: 'transaction', saved: 1, transactionsUpdated: 0 });
  assert.deepEqual(calls, [{ path: '/api/finance/transactions/decisions', method: 'POST', redirect: 'error',
    body: { transactions: [{ id, category, tags }], createdBy: 'comptable' } }]);
});

test('a missing, wrong or unverifiable decision receipt is never retried or forwarded', async () => {
  for (const [saved, transactionsUpdated] of [
    [[], 0], [[transaction, transaction], 1], [[{ ...transaction, id: 'b'.repeat(24) }], 1],
    [[transaction], 2], [[transaction], 'private'], [[{ ...transaction, tags: [] }], 1],
    [[{ ...transaction, category: 'Autres' }], 1], [[{ ...transaction, cleared: true }], 1]
  ]) {
    const { categorize, calls } = fixture({ saved, transactionsUpdated });
    await assert.rejects(categorize.execute(transaction), /Unverified finance write/);
    assert.equal(calls.length, 1);
  }
  const { categorize, calls } = fixture(new Error('private'));
  await assert.rejects(categorize.execute(transaction), /^Error: Unverified finance write\. Check Core before any retry\.$/);
  assert.equal(calls.length, 1);
});

test('add creates exactly one dated task and returns only a minimal verified receipt', async () => {
  const task = { what: add.label, dueDate: add.dueDate, kind: 'task' };
  const { plan, calls } = fixture({ watch: [] }, {
    applied: [{ op: 'add', section: 'watch', index: 0 }], plan: { watch: [{ ...task, status: '' }], phase: 'private' }
  });
  assert.deepEqual(await plan.execute(add), { authority: 'agentx.core', op: 'add', section: 'watch', applied: 1 });
  assert.deepEqual(calls, [{ method: 'GET', path: '/api/finance/plan', redirect: 'error', body: undefined },
    { method: 'POST', path: '/api/finance/plan/ops', redirect: 'error',
      body: { ops: [{ op: 'add', section: 'watch', item: task }] } }]);
});

test('update verifies the unique exact target, changes only dueDate and checks the resulting row', async () => {
  const other = { title: 'Test 2', detail: 'private', dueDate: '2028-01-01' };
  const { plan, calls } = fixture({ openItems: [other, row] }, {
    applied: [{ op: 'update', section: 'openItems', index: 1 }],
    plan: { openItems: [other, { ...row, dueDate: update.dueDate }] }
  });
  assert.deepEqual(await plan.execute(update), { authority: 'agentx.core', op: 'update', section: 'openItems', applied: 1 });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].body, { ops: [{ op: 'update', section: 'openItems', match: update.label,
    item: { dueDate: update.dueDate } }] });
});

test('no write on stale dates, duplicates, malformed plans, missing or ambiguous labels, or a full section', async () => {
  for (const [args, before] of [
    [add, { watch: [{ what: add.label.toUpperCase() }] }], [add, { watch: Array(40).fill({ what: 'other' }) }],
    [update, {}], [update, { openItems: [] }], [update, { openItems: [null] }], [update, { openItems: [row, row] }],
    [update, { openItems: [{ ...row, dueDate: '2028-02-28' }] }],
    [update, { openItems: [{ ...row, title: row.title + ' extra' }] }],
    [update, { openItems: [row, { title: 'other', detail: row.title }] }],
    [update, new Error('private')]
  ]) {
    const { plan, calls } = fixture(before);
    await assert.rejects(plan.execute(args), /Invalid or ambiguous finance action/);
    assert.deepEqual(calls.map(call => call.method), ['GET']);
  }
});

test('do not claim success or repeat a plan write after a conflicting receipt or lost response', async () => {
  const applied = [{ op: 'update', section: 'openItems', index: 0 }];
  const updated = { ...row, dueDate: update.dueDate };
  for (const result of [
    { applied, plan: { openItems: [row] } }, { applied: [], plan: { openItems: [updated] } },
    { applied, plan: { openItems: [{ ...updated, title: 'other' }] } },
    { applied, plan: { openItems: [{ ...updated, detail: 'changed' }] } },
    { applied, plan: { openItems: [updated, row] } }, new Error('private')
  ]) {
    const { plan, calls } = fixture({ openItems: [row] }, result);
    await assert.rejects(plan.execute(update), /^Error: Unverified finance write\. Check Core before any retry\.$/);
    assert.deepEqual(calls.map(call => call.method), ['GET', 'POST']);
  }
});
