import test from 'node:test';
import assert from 'node:assert/strict';
import { createCoreJournalClient } from '../core-journal.js';

const entry = { id: 'a'.repeat(24), threadId: 'thread-1', occurredAt: '2026-09-30T12:00:00.000Z', summary: 'Synthetic school notice' };

test('mail_journal forwards only journal fields and validates the Core receipt', async () => {
  let captured;
  const client = createCoreJournalClient({ baseUrl: 'http://127.0.0.1:3180', fetchImpl: async (url, options) => {
    captured = { url: String(url), body: JSON.parse(options.body), redirect: options.redirect };
    return { ok: true, json: async () => ({ status: 'success', data: { ok: true, authority: 'agentx.core', action: 'record', recorded: true, entry } }) };
  } });
  const result = await client({ action: 'record', threadId: 'thread-1', occurredAt: entry.occurredAt, summary: entry.summary, scope: 'household', collection: 'x' });
  assert.equal(result.entry.id, entry.id);
  assert.equal(captured.url, 'http://127.0.0.1:3180/api/consumers/nestor/v1/mail-journal');
  assert.deepEqual(captured.body, { action: 'record', threadId: 'thread-1', occurredAt: entry.occurredAt, summary: entry.summary });
  assert.equal(captured.redirect, 'error');
});

test('mail_journal refuses unknown actions, failures and foreign receipts', async () => {
  const ok = data => createCoreJournalClient({ baseUrl: 'http://127.0.0.1:3180', fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'success', data }) }) });
  await assert.rejects(ok({})({ action: 'delete' }), /Unsupported/);
  const failing = createCoreJournalClient({ baseUrl: 'http://127.0.0.1:3180', fetchImpl: async () => ({ ok: false, status: 503 }) });
  await assert.rejects(failing({ action: 'search', query: 'x' }), /unavailable \(503\)/);
  await assert.rejects(ok({ ok: true, authority: 'openclaw', action: 'search', entries: [] })({ action: 'search' }), /invalid/);
  await assert.rejects(ok({ ok: true, authority: 'agentx.core', action: 'record', recorded: true, entry: { ...entry, threadId: 'other' } })(
    { action: 'record', threadId: 'thread-1', occurredAt: entry.occurredAt, summary: 'x' }), /invalid/);
  const found = await ok({ ok: true, authority: 'agentx.core', action: 'search', entries: [entry], total: 1 })({ action: 'search', query: 'school' });
  assert.equal(found.entries.length, 1);
});

test('mail_journal forwards a recall reference and an exact continuation, and detects ignored filters', async () => {
  const sent = [];
  const data = { ok: true, authority: 'agentx.core', action: 'search', entries: [entry], total: 1, pagination: { offset: 0 } };
  const client = createCoreJournalClient({ baseUrl: 'http://core.invalid', fetchImpl: async (_, options) => {
    sent.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ status: 'success', data }) };
  } });
  const lookup = { action: 'search', entryId: entry.id.toUpperCase(), offset: 0 };
  assert.equal((await client(lookup)).entries[0].id, entry.id);
  assert.deepEqual(sent[0], lookup);
  await assert.rejects(client({ action: 'search', entryId: 'b'.repeat(24) }), /invalid/);
  const page = { action: 'search', query: 'school', limit: 10, offset: 10 };
  await assert.rejects(client(page), /invalid/);
  data.pagination.offset = 10;
  data.total = 11;
  assert.equal((await client(page)).pagination.offset, 10);
  assert.deepEqual(sent.at(-1), page);
  data.entries = [];
  data.total = 0;
  data.pagination.offset = 0;
  assert.deepEqual((await client(lookup)).entries, []);
});

test('mail_journal refuses invalid references and continuation fields on records before transport', async () => {
  const client = createCoreJournalClient({ baseUrl: 'http://core.invalid', fetchImpl: () => assert.fail('unexpected request') });
  await assert.rejects(client({ action: 'search', id: entry.id }), /Use entryId/);
  for (const extra of [{ entryId: 'bad' }, { entryId: null }, { entryId: { $ne: '' } }, { offset: -1 }, { offset: null }]) {
    await assert.rejects(client({ action: 'search', ...extra }), /requires a search/);
  }
  for (const extra of [{ entryId: entry.id }, { offset: 0 }]) {
    await assert.rejects(client({ action: 'record', ...extra }), /requires a search/);
  }
});
