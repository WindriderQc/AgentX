'use strict';

// The agent contract for owner notes (POST /api/consumers/nestor/v1/memory/notes).
// An agent never rewrites in place a note written from another source: the note
// would keep its label, for instance "dictated by the owner", over the agent's
// text, and the previous text would be lost (ADR 0003, #207).

const express = require('express');
const request = require('supertest');
const MemoryNote = require('../../models/MemoryNote');
const { operatePersonal } = require('../../src/services/memoryNoteService');

const app = express();
app.use(express.json());
app.use('/api/consumers/nestor/v1', require('../../routes/nestor-consumer-v1')({
  runtimeServices: { inference: { execute: jest.fn() } }, systemHealth: { status: 'ok' } }));
const agent = body => request(app).post('/api/consumers/nestor/v1/memory/notes').send(body);
const row = id => MemoryNote.findById(id).lean();

beforeAll(async () => {
  await MemoryNote.createCollection();
  await MemoryNote.createIndexes();
});
beforeEach(() => MemoryNote.deleteMany({}));

test('an agent correction of an owner-dictated note keeps and links the old note instead of rewriting it', async () => {
  const dictated = await operatePersonal({ operation: 'remember', text: 'Synthetic owner fact: the cabin key is under the blue pot', kind: 'decision' });
  expect((await row(dictated.id)).source).toBe('explicit-ui');

  const fixed = (await agent({ action: 'remember', id: dictated.id, text: 'Synthetic agent text: the cabin key is at the neighbour' }).expect(200)).body.data;
  expect(fixed).toMatchObject({ operation: 'remember', text: 'Synthetic agent text: the cabin key is at the neighbour',
    source: 'nestor-conversation', kind: 'decision', replaces: dictated.id, created: true, changed: true });
  expect(fixed.id).not.toBe(dictated.id);

  // The owner's sentence is still there, under its own label, linked to what replaced it.
  const old = await row(dictated.id);
  expect(old).toMatchObject({ text: 'Synthetic owner fact: the cabin key is under the blue pot', source: 'explicit-ui',
    status: 'active', supersededBy: fixed.id });
  expect(old.invalidatedAt).toBeInstanceOf(Date);
  expect(await row(fixed.id)).toMatchObject({ source: 'nestor-conversation', status: 'active', scope: 'owner', sensitivity: 'private', replaces: dictated.id });

  // Current memory holds the correction only; the explicit history shows both.
  expect((await operatePersonal({ operation: 'list' })).notes.map(note => note.id)).toEqual([fixed.id]);
  expect((await operatePersonal({ operation: 'list', includeHistory: true })).notes.map(note => note.id).sort()).toEqual([dictated.id, fixed.id].sort());

  // A retry after a lost reply returns the same replacement and writes nothing more.
  const retry = (await agent({ action: 'remember', id: dictated.id, text: 'Synthetic agent text: the cabin key is at the neighbour' }).expect(200)).body.data;
  expect(retry).toMatchObject({ id: fixed.id, created: false, changed: false });
  expect(await MemoryNote.countDocuments({})).toBe(2);
  // The replaced note itself takes no further rewrite.
  await agent({ action: 'remember', id: dictated.id, text: 'Synthetic third text' }).expect(409);
  expect((await row(dictated.id)).text).toBe('Synthetic owner fact: the cabin key is under the blue pot');
});

test('an agent still corrects in place a note of its own origin, and a note from another origin is replaced', async () => {
  const own = (await agent({ action: 'remember', text: 'Synthetic agent note: library day is Monday' }).expect(200)).body.data;
  const fixed = (await agent({ action: 'remember', id: own.id, text: 'Synthetic agent note: library day is Tuesday' }).expect(200)).body.data;
  expect(fixed).toMatchObject({ id: own.id, created: false, changed: true, source: 'nestor-conversation' });
  expect(await MemoryNote.countDocuments({})).toBe(1);

  // Text read during a mail review does not land under the conversation label.
  const fromMail = (await agent({ action: 'remember', id: own.id, text: 'Synthetic text read in a mail', provenance: 'mail-review' }).expect(200)).body.data;
  expect(fromMail).toMatchObject({ source: 'nestor-mail-review', replaces: own.id });
  expect(await row(own.id)).toMatchObject({ text: 'Synthetic agent note: library day is Tuesday', source: 'nestor-conversation', supersededBy: fromMail.id });
});

test('the MCP memory tools follow the same rule and say which note was replaced', async () => {
  const { handleMcpMessage } = require('../../src/services/mcpSkillBus');
  const remember = args => handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'memory_remember', arguments: args } })
    .then(response => response.result.structuredContent);
  const dictated = await operatePersonal({ operation: 'remember', text: 'Synthetic owner fact for the general bus' });
  const fixed = await remember({ id: dictated.id, text: 'Synthetic agent text from the general bus' });
  expect(fixed).toMatchObject({ created: true, changed: true, replaces: dictated.id });
  expect(await row(dictated.id)).toMatchObject({ text: 'Synthetic owner fact for the general bus', source: 'explicit-ui', supersededBy: fixed.id });
  expect((await row(fixed.id)).source).toBe('mcp-agent');
  // Its own note is still corrected in place.
  const again = await remember({ id: fixed.id, text: 'Synthetic agent text, second wording' });
  expect(again).toMatchObject({ id: fixed.id, created: false, changed: true });
  expect(again.replaces).toBe(dictated.id);
});

test('an agent changing only the kind or the expiry of an owner note leaves its sentence and label alone', async () => {
  const dictated = await operatePersonal({ operation: 'remember', text: 'Synthetic owner fact kept as is' });
  const changed = (await agent({ action: 'remember', id: dictated.id, text: 'Synthetic owner fact kept as is', kind: 'preference' }).expect(200)).body.data;
  expect(changed).toMatchObject({ id: dictated.id, kind: 'preference', source: 'explicit-ui', created: false, changed: true });
  expect(await MemoryNote.countDocuments({})).toBe(1);
});

test('a replacement carries the requested kind and the expiry the note had', async () => {
  const expiresAt = new Date(Date.now() + 86400000);
  const dictated = await operatePersonal({ operation: 'remember', text: 'Synthetic owner temporary fact', expiresAt: expiresAt.toISOString() });
  const fixed = (await agent({ action: 'remember', id: dictated.id, text: 'Synthetic agent temporary fact', kind: 'preference' }).expect(200)).body.data;
  expect(fixed).toMatchObject({ kind: 'preference', replaces: dictated.id, expiresAt: expiresAt.toISOString() });
});

test('a note that has no replacement path is refused, not rewritten', async () => {
  const legacy = await MemoryNote.create({ packId: 'personal_operator', scopeId: 'personal', text: 'Synthetic legacy note without labels' });
  const sensitive = await MemoryNote.create({ packId: 'personal_operator', scopeId: 'personal', scope: 'private_domain',
    sensitivity: 'highly_private', text: 'Synthetic sensitive owner note' });
  for (const note of [legacy, sensitive]) {
    const refused = await agent({ action: 'remember', id: String(note._id), text: 'Synthetic agent overwrite' }).expect(409);
    expect(refused.body.message).toMatch(/owner/i);
    expect((await row(note._id)).text).toBe(note.text);
  }
  expect(await MemoryNote.countDocuments({})).toBe(2);
});

test('the request body names an agent origin at most, and only the contract fields reach the note', async () => {
  const validFrom = '2020-01-01T00:00:00.000Z';
  const forged = (await agent({ action: 'remember', text: 'Synthetic forged fields', provenance: 'explicit-ui', source: 'voix-explicit',
    sensitivity: 'highly_private', validFrom, sourceRefs: [{ system: 'gmail', id: 'synthetic-message-1' }],
    scope: 'household', scopeId: 'family', packId: 'kidx_nestor', status: 'forgotten' }).expect(200)).body.data;
  const stored = await row(forged.id);
  expect(stored).toMatchObject({ source: 'nestor-conversation', scope: 'owner', sensitivity: 'private', scopeId: 'personal',
    packId: 'personal_operator', status: 'active', validFrom: null });
  expect(stored.sourceRefs || []).toEqual([]);

  // The integration's session may still say which agent job wrote the note (#207).
  const fromMail = (await agent({ action: 'remember', text: 'Synthetic fact read in a mail review', provenance: 'mail-review' }).expect(200)).body.data;
  expect(fromMail.source).toBe('nestor-mail-review');
  // Reads keep their documented fields.
  const found = (await agent({ action: 'search', query: 'forged fields', limit: 1, lexicalOnly: 'ignored' }).expect(200)).body.data;
  expect(found.notes.map(note => note.id)).toEqual([forged.id]);
});

test('no provenance value yields the owner label, including a name every object inherits', async () => {
  for (const provenance of ['constructor', 'toString', '__proto__', 'explicit-ui', '', null, 7, ['mail-review'], { conversation: true }]) {
    const text = `Synthetic odd provenance ${JSON.stringify(provenance)}`;
    const saved = (await agent({ action: 'remember', text, provenance }).expect(200)).body.data;
    expect([text, saved.source]).toEqual([text, 'nestor-conversation']);
  }
  // The same holds for a trusted server caller that passes the value on.
  const direct = await operatePersonal({ operation: 'remember', text: 'Synthetic inherited provenance', provenance: 'hasOwnProperty' });
  expect((await row(direct.id)).source).toBe('nestor-conversation');
});

test('owner paths keep rewriting in place', async () => {
  const dictated = await operatePersonal({ operation: 'remember', text: 'Synthetic owner first wording' });
  const reworded = await operatePersonal({ operation: 'remember', id: dictated.id, text: 'Synthetic owner second wording' });
  expect(reworded).toMatchObject({ id: dictated.id, created: false, changed: true, source: 'explicit-ui' });
  // The owner also corrects in place a note an agent wrote; the label stays the agent's.
  const written = (await agent({ action: 'remember', text: 'Synthetic agent wording' }).expect(200)).body.data;
  const corrected = await operatePersonal({ operation: 'remember', id: written.id, text: 'Synthetic owner correction of the agent' });
  expect(corrected).toMatchObject({ id: written.id, created: false, changed: true });
  expect(await MemoryNote.countDocuments({})).toBe(2);
});
