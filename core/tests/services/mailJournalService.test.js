'use strict';

const MailJournalEntry = require('../../models/MailJournalEntry');
const journal = require('../../src/services/mailJournalService');

const now = new Date('2026-10-02T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

describe('mail journal with real Mongo', () => {
  beforeAll(async () => {
    await MailJournalEntry.createCollection();
    await MailJournalEntry.createIndexes();
  });
  beforeEach(() => MailJournalEntry.deleteMany({}));

  test('records one entry per thread/message, replaces it on repeat and expires it from the mail date', async () => {
    const input = { threadId: 'thread-1', occurredAt: '2026-09-30T08:00:00Z', counterpart: 'Synthetic school',
      subject: 'Field trip', summary: 'Synthetic field trip on Friday, signed form needed', tags: ['School', 'school'] };
    const first = await journal.record(input, { now, days: 365 });
    expect(first).toMatchObject({ recorded: true, created: true, entry: { threadId: 'thread-1', tags: ['school'] } });
    expect(new Date(first.entry.expiresAt).getTime()).toBe(new Date(input.occurredAt).getTime() + 365 * DAY);

    const again = await journal.record({ ...input, summary: 'Synthetic field trip moved to Monday' }, { now, days: 365 });
    expect(again).toMatchObject({ created: false, entry: { id: first.entry.id, summary: 'Synthetic field trip moved to Monday' } });
    await journal.record({ ...input, messageId: 'msg-2', summary: 'Synthetic reminder' }, { now, days: 365 });
    expect(await MailJournalEntry.countDocuments()).toBe(2);
  });

  test('skips mail already past retention and keeps entries forever when retention is 0', async () => {
    const old = { threadId: 'old', occurredAt: '2024-01-01T00:00:00Z', summary: 'Synthetic old notice' };
    expect(await journal.record(old, { now, days: 365 })).toMatchObject({ recorded: false });
    expect((await journal.record(old, { now, days: 0 })).entry.expiresAt).toBeNull();
  });

  test('conditional deliveries admit one concurrent digest and never replace a richer correction', async () => {
    const input = { threadId: 'concurrent-thread', messageId: 'same-message', occurredAt: '2026-09-30T08:00:00Z',
      summary: 'Synthetic delayed classification', preserveExisting: true };
    const deliveries = await Promise.all([journal.record(input, { now }), journal.record(input, { now })]);
    expect(deliveries.filter(result => result.created)).toHaveLength(1);
    expect(deliveries.find(result => !result.created)).toMatchObject({ recorded: false, reason: 'already journaled' });
    await journal.record({ ...input, preserveExisting: false, summary: 'Synthetic richer owner correction', tags: ['corrected'] }, { now });
    const late = await journal.record(input, { now });
    expect(late).toMatchObject({ recorded: false, reason: 'already journaled',
      entry: { summary: 'Synthetic richer owner correction', tags: ['corrected'] } });
    expect(await MailJournalEntry.countDocuments()).toBe(1);
    await expect(journal.record({ ...input, preserveExisting: 'true' }, { now })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('conditional retry only preserves live digests while Mongo TTL deletion is pending', async () => {
    // Use a future clock so the TTL monitor cannot physically remove this row during the test.
    const cutoff = new Date(Date.now() + 7 * DAY);
    const input = { threadId: 'retry-thread', messageId: 'retry-message',
      occurredAt: new Date(+cutoff - DAY), summary: 'Expired digest', sourceRef: 'fixture:expired' };
    const old = await journal.record(input, { now: input.occurredAt, days: 1 });
    const options = { now: cutoff, days: 2 };
    expect((await journal.search({ entryId: old.entry.id }, options)).entries).toEqual([]);
    const retry = { ...input, summary: 'Replayed digest', sourceRef: 'fixture:retry', preserveExisting: true };
    const results = await Promise.all([journal.record(retry, options), journal.record(retry, options)]);
    expect(results.filter(row => row.recorded)).toHaveLength(1);
    expect(results.find(row => !row.recorded)).toMatchObject({ reason: 'already journaled' });
    const page = await journal.search({ threadId: retry.threadId, messageId: retry.messageId }, options);
    expect(page.entries).toMatchObject([{ summary: retry.summary, sourceRef: retry.sourceRef,
      occurredAt: input.occurredAt, expiresAt: new Date(+cutoff + DAY) }]);
    expect(await MailJournalEntry.countDocuments()).toBe(1);
  });

  test('a delayed delivery cannot refresh or overwrite a permanent owner correction', async () => {
    const input = { threadId: 'saved-thread', messageId: 'saved-message',
      occurredAt: now, summary: 'Permanent correction' };
    const saved = await journal.record(input, { now, days: 0 });
    const retry = await journal.record({ ...input, summary: 'Delayed digest', preserveExisting: true }, { now, days: 7 });
    expect(retry).toMatchObject({ recorded: false, created: false, reason: 'already journaled', entry: saved.entry });
  });

  test('search by words, thread and date range, newest first', async () => {
    await journal.record({ threadId: 't1', occurredAt: '2026-09-01T00:00:00Z', summary: 'Synthetic invoice from the plumber' }, { now, days: 0 });
    await journal.record({ threadId: 't2', occurredAt: '2026-09-20T00:00:00Z', summary: 'Synthetic invoice paid', counterpart: 'Plumber' }, { now, days: 0 });
    await journal.record({ threadId: 't3', occurredAt: '2026-09-25T00:00:00Z', summary: 'Synthetic hockey schedule' }, { now, days: 0 });
    expect((await journal.search({ query: 'plumber' })).entries.map(e => e.threadId)).toEqual(['t2', 't1']);
    expect((await journal.search({ query: 'invoice', since: '2026-09-10' })).entries.map(e => e.threadId)).toEqual(['t2']);
    expect((await journal.search({ threadId: 't3' })).total).toBe(1);
    expect((await journal.search({ query: '(.*' })).total).toBe(0);
  });

  test('validates input and the consumer operation', async () => {
    await expect(journal.record({ occurredAt: '2026-09-01', summary: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(journal.record({ threadId: 't', occurredAt: 'soon', summary: 'x' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(journal.record({ threadId: 't', occurredAt: '2027-01-01', summary: 'x' }, { now })).rejects.toMatchObject({ statusCode: 400 });
    await expect(journal.operate({ action: 'delete' })).rejects.toMatchObject({ code: 'MAIL_JOURNAL_INVALID' });
    expect((await journal.operate({ action: 'search' })).action).toBe('search');
    expect(journal.retentionDays({})).toBe(365);
    expect(journal.retentionDays({ MAIL_JOURNAL_RETENTION_DAYS: '0' })).toBe(0);
    expect(journal.retentionDays({ MAIL_JOURNAL_RETENTION_DAYS: '365d' })).toBe(365);
    await expect(journal.record({ threadId: 'a\nb', occurredAt: '2026-09-01', summary: 'x' }, { now })).rejects.toMatchObject({ statusCode: 400 });
  });

  test('a digest for another member of the thread cannot satisfy an exact message lookup', async () => {
    for (const messageId of ['message-1', 'message-2']) await journal.record({
      threadId: 'same-thread', messageId, occurredAt: '2026-09-25T00:00:00Z', summary: `Synthetic ${messageId}`
    }, { now, days: 0 });
    expect((await journal.search({ threadId: 'same-thread', messageId: 'message-1' })).entries.map(row => row.messageId)).toEqual(['message-1']);
    expect((await journal.search({ threadId: 'same-thread', messageId: 'message-3' })).total).toBe(0);
  });

  test('counts and pages exclude non-owner and expired rows even before Mongo removes them', async () => {
    // Use a future clock so even a running TTL monitor will leave all five rows in place.
    const cutoff = new Date('2099-10-01T00:00:00Z');
    const rows = await MailJournalEntry.collection.insertMany([
      { scope: 'owner', expiresAt: null }, { scope: 'owner', expiresAt: new Date(+cutoff + 1) },
      { scope: 'owner', expiresAt: cutoff }, { scope: 'owner', expiresAt: new Date(+cutoff - 1) },
      { scope: 'family', expiresAt: null }
    ].map((fields, i) => ({ ...fields, key: 'key-' + i, threadId: 'thread-' + i, occurredAt: now, summary: 'Synthetic invoice' })));
    const search = input => journal.search(input, { now: cutoff });
    expect(await search({})).toMatchObject({ total: 2, pagination: { returned: 2, nextOffset: null } });
    expect(await search({ query: 'invoice', limit: 1, offset: 1 })).toMatchObject({
      total: 2, pagination: { returned: 1, nextOffset: null }
    });
    for (const i of [2, 3, 4]) {
      expect(await search({ entryId: String(rows.insertedIds[i]) })).toMatchObject({ total: 0, entries: [] });
    }
    expect(await MailJournalEntry.countDocuments()).toBe(5);
  });

  test('OpenClaw retries after an outage, and owner recall opens the replaced digest once', async () => {
    const { stageJournal, commitJournal, flushJournal } = await import('../../../integrations/openclaw/gmail-secretary/lib/journal-outbox.js');
    const fs = require('node:fs/promises');
    const path = require('node:path');
    const express = require('express');
    const request = require('supertest');
    const { handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
    const { attach } = require('../../src/services/ownerContextLinks');
    const prefix = '/api/consumers/nestor/v1';
    const execute = jest.fn();
    const app = express();
    app.use(prefix, express.json(), require('../../routes/nestor-consumer-v1')({ runtimeServices: { inference: { execute } } }));
    const fetchImpl = async (url, init) => {
      const response = await request(app).post(new URL(url).pathname).send(JSON.parse(init.body)).expect(200);
      return { ok: true, json: async () => response.body };
    };
    const evidenceRoot = await fs.mkdtemp(path.join(require('node:os').tmpdir(), 'journal-replay-'));
    const config = { evidenceRoot, account: 'synthetic', coreUrl: 'http://core.invalid' };
    try {
      const cutoff = Date.now() + 7 * DAY;
      const ids = { threadId: 'thread123', messageId: 'message123' };
      const occurredAt = new Date(cutoff - DAY).toISOString();
      await journal.record({ ...ids, occurredAt, summary: 'Expired digest' }, { now: new Date(occurredAt), days: 1 });
      jest.useFakeTimers({ now: cutoff, doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate',
        'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
      const staged = await stageJournal(config, { ...ids, occurredAt, summary: 'Recovered digest', category: 'Newsletters' });
      await expect(commitJournal(config, staged, async () => { throw new Error('Synthetic outage'); })).resolves.toMatchObject({ queued: true });
      await expect(flushJournal(config, { fetchImpl })).resolves.toEqual({ pending: 0, delivered: 1 });
      await expect(flushJournal(config, { fetchImpl })).resolves.toEqual({ pending: 0, delivered: 0 });
      const { results } = await attach([{ metadata: { source: 'owner-recall', provenance: ids } }]);
      const links = results[0].links.filter(link => link.system === 'mail_journal' && link.relation === 'same_message');
      expect(links).toHaveLength(1);
      const { result } = await handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'mail_journal', arguments: { action: 'search', entryId: links[0].id } } });
      expect(result.structuredContent).toMatchObject({ total: 1, entries: [{ ...ids, summary: 'Recovered digest' }] });
      expect(execute).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
      await fs.rm(evidenceRoot, { recursive: true, force: true });
    }
  });

  test('a recall link opens just its own digest through the Nestor HTTP route and owner MCP', async () => {
    const express = require('express');
    const request = require('supertest');
    const routes = require('../../routes/nestor-consumer-v1');
    const { handleOwnerMcp } = require('../../src/services/mcpOwnerTools');
    const { attach } = require('../../src/services/ownerContextLinks');
    const app = express();
    const path = '/api/consumers/nestor/v1';
    const execute = jest.fn();
    app.use(path, express.json(), routes({ runtimeServices: { inference: { execute } } }));
    const post = args => request(app).post(path + '/mail-journal').send(args);
    const mcp = args => handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'mail_journal', arguments: args } }).then(reply => reply.result);
    const threadId = 'synthetic-shared';
    const base = { action: 'record', threadId, occurredAt: new Date().toISOString(), subject: 'Synthetic shared subject' };
    const first = await post({ ...base, messageId: 'm1', summary: 'First digest', sourceRef: 'fixture:m1' }).expect(200);
    await post({ ...base, messageId: 'm2', summary: 'Second digest' }).expect(200);
    const { results } = await attach([{ metadata: { source: 'owner-recall', provenance: { threadId, messageId: 'm1' } } }]);
    const link = results[0].links.find(row => row.system === 'mail_journal' && row.relation === 'same_message');
    expect(link.id).toBe(first.body.data.entry.id);
    const args = { action: 'search', entryId: link.id };
    const exact = await post(args).expect('Cache-Control', 'no-store').expect(200);
    expect(exact.body.data).toMatchObject({ entries: [first.body.data.entry], total: 1 });
    expect(await mcp(args)).toMatchObject({ isError: false, structuredContent:
      { entries: [{ id: link.id, messageId: 'm1', summary: 'First digest', sourceRef: 'fixture:m1' }], total: 1 } });
    for (const other of [{ messageId: 'm2' }, { threadId: 'another' }, { query: 'Second' }, { entryId: '0'.repeat(24) }]) {
      expect((await post({ ...args, ...other }).expect(200)).body.data).toMatchObject({ entries: [], total: 0 });
    }
    const page = await mcp({ action: 'search', threadId, limit: 1 });
    expect(page.structuredContent.pagination.nextOffset).toBe(1);
    const continuation = { action: 'search', threadId, limit: 1, offset: page.structuredContent.pagination.nextOffset };
    const next = await post(continuation).expect(200);
    expect(next.body.data).toMatchObject({ entries: [{ id: link.id }], pagination: { offset: 1, nextOffset: null } });
    expect(JSON.parse((await mcp(continuation)).content[0].text)).toEqual(next.body.data);
    const invalid = [{ entryId: '' }, { entryId: null }, { entryId: 'z'.repeat(24) }, { entryId: { $ne: null } },
      { offset: false }, { offset: -1 }, { offset: 0.5 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { id: link.id },
      { preserveExisting: true }, { summary: 'x' }, { scope: 'family' }, { operation: 'record' }];
    for (const extra of invalid) {
      expect((await post({ action: 'search', ...extra }).expect(400)).body.code).toBe('MAIL_JOURNAL_INVALID');
    }
    for (const extra of [{ entryId: link.id }, { offset: 0 }]) {
      await post({ ...base, messageId: 'm1', summary: 'Invalid replacement', ...extra }).expect(400);
    }
    expect((await post(args).expect(200)).body.data.entries).toEqual([first.body.data.entry]);
    expect(execute).not.toHaveBeenCalled();
  });
});
