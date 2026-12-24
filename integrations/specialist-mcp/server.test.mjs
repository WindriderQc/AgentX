import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createReader } from './server.mjs';
import { createFinanceTools } from './finance.mjs';
import { createMailTools } from './mail.mjs';

async function fixture(t, tools) {
  const key = randomBytes(32).toString('hex'), records = [];
  const server = createReader({ tools, key, audit: row => records.push(row) });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port + '/mcp';
  const post = (message, headers) => fetch(url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', ...message }),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', ...headers } });
  const rpc = async (method, params) => (await post({ id: 1, method, params })).json();
  const call = (name, args) => rpc('tools/call', { name, arguments: args });
  return { post, rpc, call, records, key };
}

test('authenticated stateless discovery contains only reader tools and rejects ambient origins', async t => {
  const tools = createFinanceTools({ baseUrl: 'http://ledger.invalid', fetchImpl: () => assert.fail() });
  const { post, rpc, call, records, key } = await fixture(t, tools);
  assert.equal((await post({}, { Authorization: '' })).status, 401);
  assert.equal((await post({}, { Origin: 'http://other.invalid' })).status, 403);
  assert.equal((await post({ id: 1, method: 'ping', params: { data: 'a'.repeat(40000) } })).status, 413);
  const hello = await rpc('initialize', { protocolVersion: '2025-06-18' });
  assert.deepEqual(hello.result.capabilities, { tools: {} });
  assert.equal((await post({ method: 'notifications/initialized' })).status, 202);
  const listing = (await rpc('tools/list')).result.tools;
  assert.deepEqual(listing.map(row => row.name), ['finance_ledger', 'finance_plan', 'finance_alerts']);
  assert.ok(listing.every(row => row.annotations.readOnlyHint && !row.annotations.destructiveHint));
  assert.ok(!JSON.stringify(listing).includes(key));
  for (const [name, args] of [
    ['gmail_secretary_read', {}], ['finance_ledger', { action: 'documents' }],
    ['finance_categorize', {}], ['finance_ledger', { action: 'monthly', ledger: 'wrong' }],
    ['finance_plan', { action: 'apply' }], ['finance_alerts', { report: true }],
    ['finance_alerts', { action: 'list', url: 'http://other.invalid' }]
  ]) assert.equal((await call(name, args)).error.code, -32602);
  assert.deepEqual(records, []);
});

test('the two books retain their coverage and amount units and the HTTP calls never refresh or report alerts', async t => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push([url.pathname + url.search, opts.method]);
    const ledger = url.searchParams.get('ledger');
    const coverage = { kind: 'statement_date_coverage', ledger, status: 'partial', complete: false };
    return Response.json({ status: 'success', data: { coverage, amountCents: 12345, alerts: [], scope: { ledger } } });
  };
  const { call, records } = await fixture(t, createFinanceTools({ baseUrl: 'http://ledger.invalid', fetchImpl }));
  for (const ledger of ['perso', 'corp']) {
    const response = await call('finance_ledger', { action: 'monthly', ledger });
    assert.equal(response.result.isError, false);
    const data = JSON.parse(response.result.content[0].text);
    assert.equal(data.scope.ledger, ledger);
    assert.equal(data.coverage.complete, false);
    assert.equal(data.amountDisplay, '123,45 $');
  }
  assert.equal((await call('finance_alerts', { action: 'list' })).result.isError, false);
  assert.equal((await call('finance_plan', { action: 'get' })).result.isError, false);
  assert.deepEqual(seen, [['/api/finance/summary/monthly?ledger=perso', 'GET'],
    ['/api/finance/summary/monthly?ledger=corp', 'GET'], ['/api/finance/alerts?all=true', 'GET'], ['/api/finance/plan', 'GET']]);
  assert.deepEqual(records.at(-1), { tool: 'finance_plan', success: true });
});

test('unverified scope, unsupported filters and upstream errors cannot become empty or partial success', async t => {
  const tools = createFinanceTools({ baseUrl: 'http://ledger.invalid',
    fetchImpl: async () => Response.json({ status: 'success', data: { scope: { ledger: 'corp' }, note: 'private' } }) });
  const { call, records } = await fixture(t, tools);
  for (const args of [{ action: 'monthly', ledger: 'perso' }, { action: 'transactions', ledger: 'corp' },
    { action: 'balances', q: 'private' }]) {
    const res = await call('finance_ledger', args);
    assert.equal(res.result.isError, true);
    assert.doesNotMatch(JSON.stringify([res, records]), /private/);
  }
});

test('mail service cannot be used to reach the ledger, modify messages or impersonate another account', async t => {
  const calls = [];
  const tools = createMailTools({ config: { account: 'synthetic' }, run: async command => {
    calls.push(command); return { messages: [] };
  } });
  const { rpc, call } = await fixture(t, tools);
  assert.deepEqual((await rpc('tools/list')).result.tools.map(row => row.name), ['gmail_secretary_search', 'gmail_secretary_read']);
  for (const [name, args] of [['finance_ledger', { action: 'balances' }], ['gmail_secretary_send', {}],
    ['gmail_secretary_search', { account: 'other', query: 'test' }]]) {
    assert.equal((await call(name, args)).error.code, -32602);
  }
  assert.equal((await call('gmail_secretary_search', { query: 'test' })).result.isError, false);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes('--readonly') && calls[0].args.includes('--gmail-no-send'));
});
