'use strict';

const MemoryNote = require('../../models/MemoryNote');
const { handleMcpMessage } = require('../../src/services/mcpSkillBus');
const { forSpace } = require('../../src/services/memoryNoteService');
const express = require('express');
const request = require('supertest');

const call = (name, args) => handleMcpMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  .then(response => response.result);

describe('Core MCP owner memory tools with real Mongo', () => {
  beforeAll(async () => {
    await MemoryNote.createCollection();
    await MemoryNote.createIndexes();
  });
  beforeEach(() => MemoryNote.deleteMany({}));

  test('remember stores one owner note with MCP provenance and search finds it', async () => {
    const saved = await call('memory_remember', { text: 'Synthetic owner prefers tea in the morning', kind: 'preference' });
    expect(saved.isError).toBe(false);
    expect(saved.structuredContent).toMatchObject({ created: true, changed: true, kind: 'preference' });

    const again = await call('memory_remember', { text: 'Synthetic owner prefers tea in the morning' });
    expect(again.structuredContent).toMatchObject({ id: saved.structuredContent.id, created: false, changed: false, kind: 'preference' });

    const row = await MemoryNote.findById(saved.structuredContent.id).lean();
    expect(row).toMatchObject({ packId: 'personal_operator', scopeId: 'personal', scope: 'owner', sensitivity: 'private', source: 'mcp-agent' });

    const found = await call('memory_search', { query: 'tea morning' });
    expect(found.structuredContent.notes).toEqual([expect.objectContaining({ id: saved.structuredContent.id, kind: 'preference' })]);
  });

  test('a correction keeps the identity of the note', async () => {
    const saved = (await call('memory_remember', { text: 'Synthetic library day is Monday' })).structuredContent;
    const fixed = (await call('memory_remember', { id: saved.id, text: 'Synthetic library day is Tuesday' })).structuredContent;
    expect(fixed).toMatchObject({ id: saved.id, created: false, changed: true });
    expect(await MemoryNote.countDocuments()).toBe(1);
  });

  test('memory-only HTTP entry shares canonical notes and refuses other product tools', async () => {
    const app = express();
    app.use(express.json());
    app.use('/mcp', require('../../routes/mcp'));
    const rpc = params => request(app).post('/mcp/memory')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params });
    const saved = await rpc({ name: 'memory_remember', arguments: { text: 'Synthetic shared MCP preference' } }).expect(200);
    const id = saved.body.result.structuredContent.id;
    expect(id).toMatch(/^[a-f0-9]{24}$/);
    expect((await call('memory_search', { query: 'shared MCP preference' })).structuredContent.notes)
      .toEqual([expect.objectContaining({ id })]);
    const refused = await rpc({ name: 'create_todo', arguments: { title: 'Forbidden synthetic task' }, profile: 'default' }).expect(200);
    expect(refused.body).toEqual({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'unknown tool: create_todo' } });
    expect(await MemoryNote.countDocuments()).toBe(1);
  });

  test('secret-like text is refused and nothing is stored', async () => {
    const result = await call('memory_remember', { text: 'api_key: abcdefghijklmnopqrstuvwxyz123456' });
    expect(result.isError).toBe(true);
    expect(result.structuredContent.error).toBe('SECRET_LIKE_MEMORY_REFUSED');
    expect(await MemoryNote.countDocuments()).toBe(0);
  });

  test('search never reaches family notes and returns nothing for a vague query', async () => {
    await forSpace({ audience: 'household', scopeId: 'family', packIds: ['kidx_nestor'] }).record({ text: 'Synthetic family tea party' });
    expect((await call('memory_search', { query: 'tea party' })).structuredContent.count).toBe(0);
    expect((await call('memory_search', { query: 'bonjour' })).structuredContent.count).toBe(0);
  });

  test('invalid arguments are tool errors', async () => {
    expect((await call('memory_search', {})).structuredContent.error).toBe('INVALID_ARGUMENTS');
    expect((await call('memory_remember', { text: 'x', kind: 'rumour' })).structuredContent.error).toBe('INVALID_ARGUMENTS');
  });

  test('a request body cannot choose the provenance of a REST note', async () => {
    const { operatePersonal } = require('../../src/services/memoryNoteService');
    const saved = await operatePersonal({ operation: 'remember', text: 'Synthetic REST note', source: 'mcp-agent' });
    expect((await MemoryNote.findById(saved.id).lean()).source).toBe('explicit-ui');
  });
});
