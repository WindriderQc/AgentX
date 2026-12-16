import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { stageJournal, commitJournal, flushJournal } from '../lib/journal-outbox.js';
import { assertFullyRead, readSelectedMessage } from '../lib/backlog-reading.js';
import { nextBacklogMessage, continueBacklogMessage } from '../lib/backlog.js';

const entry = { threadId: 'thread001', messageId: 'message001', category: 'Needs Reply', occurredAt: '2026-01-01T00:00:00Z',
  subject: 'Synthetic', counterpart: 'Synthetic sender', summary: 'Synthetic request to return a form.' };
const success = data => ({ ok: true, json: async () => ({ status: 'success', data: { ok: true, ...data } }) });
async function config(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'gmail-journal-outbox-'));
  t.after(() => rm(root, { recursive: true }));
  return { account: 'synthetic', coreUrl: 'http://synthetic.invalid', triageStateFile: path.join(root, 'cursor.json') };
}

test('the exact Gmail receipt time survives backlog pagination, date-only triage and a journal outage', async t => {
  const settings = await config(t);
  const message = { id: entry.messageId, threadId: entry.threadId, from: 'sender@example.invalid',
    date: 'Sun, 13 Dec 2026 23:58:00 -0500', internalDate: '1797255737321', sourceHash: 'a'.repeat(64),
    body: 'First', bodyTruncated: true, nextOffset: 5, totalChars: 9 };
  await nextBacklogMessage(settings, 'recent', async ({ args }) => args.includes('search')
    ? { messages: [{ id: message.id, threadId: message.threadId }] } : message, { rules: async () => [] });
  await continueBacklogMessage({ id: message.id, sourceHash: message.sourceHash, offset: 5 }, settings, async () => ({
    threadId: message.threadId, sourceHash: message.sourceHash, offset: 5, totalChars: 9, body: 'Last', bodyTruncated: false }));
  const reading = await assertFullyRead(settings, entry.threadId, entry.messageId);
  const staged = await stageJournal(settings, { ...entry, category: 'Newsletters', occurredAt: '2026-12-14' }, reading);
  const result = await commitJournal(settings, staged, async () => { throw new Error('Synthetic outage'); });
  assert.equal(result.queued, true);
  const writes = [];
  await flushJournal(settings, { fetchImpl: async (_, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'record') writes.push(body);
    return success(body.action === 'search' ? { entries: [] } : { recorded: true });
  } });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].occurredAt, '2026-12-14T13:42:17.321Z');
  assert.equal(new Intl.DateTimeFormat('en-CA', { day: 'numeric', timeZone: 'America/Toronto' })
    .format(new Date(writes[0].occurredAt)), '14');
});

test('direct reading keeps the zoned header when Gmail time is absent and never invents a midnight instant', async t => {
  const settings = await config(t);
  const read = async date => {
    await readSelectedMessage(settings, { id: entry.messageId }, async () => ({ id: entry.messageId,
      threadId: entry.threadId, sourceHash: 'b'.repeat(64), date, body: 'Text', bodyTruncated: false, totalChars: 4 }));
    return assertFullyRead(settings, entry.threadId, entry.messageId);
  };
  const reading = await read('Mon, 14 Dec 2026 15:04:02 -0500 (EST)');
  const staged = await stageJournal(settings, { ...entry, occurredAt: '2026-12-14T00:00:00Z' }, reading);
  assert.equal(staged.receipt.entry.occurredAt, '2026-12-14T20:04:02.000Z');
  assert.equal((await stageJournal(settings, { ...entry, occurredAt: undefined }, reading)).receipt.id, staged.receipt.id);
  await assert.rejects(stageJournal(settings, { ...entry, messageId: 'other' }, reading), /selected message/);
  const missing = await read('2026-12-14');
  await assert.rejects(stageJournal(settings, { ...entry, occurredAt: '2026-12-14' }, missing), /time zone/);
  await assert.rejects(stageJournal(settings, { ...entry, occurredAt: '2026-12-14T15:04:02' }, missing), /time zone/);
  assert.ok(await stageJournal(settings, entry, missing));
});

test('a classified message whose digest failed is delivered on a later empty-mail turn', async t => {
  const settings = await config(t), staged = await stageJournal(settings, entry);
  const failed = await commitJournal(settings, staged, async () => { throw new Error('Synthetic Core unavailable'); });
  assert.equal(failed.queued, true);
  const writes = [];
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'record') writes.push(body);
    return success(body.action === 'search' ? { entries: [] } : { recorded: true });
  };
  assert.deepEqual(await flushJournal(settings, { fetchImpl, applied: () => assert.fail('ready delivery needs no provider read') }), { pending: 0, delivered: 1 });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].messageId, entry.messageId);
  assert.deepEqual(await flushJournal(settings, { fetchImpl }), { pending: 0, delivered: 0 });
});

test('an interrupted prepared classification needs exact native confirmation before publishing its digest', async t => {
  const settings = await config(t);
  await stageJournal(settings, entry);
  assert.equal((await flushJournal(settings, { applied: async () => false, fetchImpl: () => assert.fail('no premature digest') })).pending, 1);
  let writes = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'record') writes++;
    return success(body.action === 'search' ? { entries: [] } : { recorded: true });
  };
  assert.equal((await flushJournal(settings, { applied: async (_config, source) => source.messageId === entry.messageId, fetchImpl })).pending, 0);
  assert.equal(writes, 1);
});

test('a lost Core acknowledgement replays by exact message identity without replacing an existing digest', async t => {
  const settings = await config(t), staged = await stageJournal(settings, entry);
  let recorded = false, writes = 0;
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === 'search') return success({ entries: recorded ? [{ threadId: entry.threadId, messageId: entry.messageId }] : [] });
    writes++; recorded = true;
    throw new Error('Synthetic response lost after commit');
  };
  assert.equal((await commitJournal(settings, staged, fetchImpl)).queued, true);
  assert.equal((await flushJournal(settings, { fetchImpl })).delivered, 1);
  assert.equal(writes, 1);
});

test('a hidden expired digest or a transport error cannot acknowledge a pending delivery', async t => {
  const settings = await config(t), staged = await stageJournal(settings, entry);
  const stale = async (_url, init) => success(JSON.parse(init.body).action === 'search'
    ? { entries: [] } : { recorded: false, reason: 'already journaled' });
  assert.equal((await commitJournal(settings, staged, stale)).queued, true);
  const failed = async () => { throw new Error('already journaled'); };
  assert.deepEqual(await flushJournal(settings, { fetchImpl: failed }), { pending: 1, delivered: 0 });
  let readable = false;
  const race = async (_url, init) => {
    if (JSON.parse(init.body).action === 'search') return success({ entries: readable ? [entry] : [] });
    readable = true;
    return success({ recorded: false, reason: 'already journaled' });
  };
  assert.deepEqual(await flushJournal(settings, { fetchImpl: race }), { pending: 0, delivered: 1 });
  assert.deepEqual(await flushJournal(settings, { fetchImpl: race }), { pending: 0, delivered: 0 });
});

test('round-robin retries do not let unconfirmed classifications starve ready digests', async t => {
  const settings = await config(t), staged = [];
  for (let n = 0; n < 4; n++) staged.push(await stageJournal(settings, { ...entry, messageId: `message00${n}` }));
  staged.sort((a, b) => a.file.localeCompare(b.file));
  await commitJournal(settings, staged.at(-1), async () => { throw new Error('Synthetic outage'); });
  let delivered = 0;
  for (let n = 0; n < 4; n++) {
    const value = await flushJournal(settings, { limit: 1, applied: async () => false,
      fetchImpl: async (_url, init) => success(JSON.parse(init.body).action === 'search' ? { entries: [] } : { recorded: true }) });
    delivered += value.delivered;
  }
  assert.equal(delivered, 1);
});
