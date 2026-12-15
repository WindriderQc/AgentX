jest.mock('../../src/services/vectorStore/documentPublications', () => {
  const actual = jest.requireActual('../../src/services/vectorStore/documentPublications');
  const { memoryPublicationsDb } = require('../helpers/memoryPublications');
  return { ...actual, mongoPublications: (name, db = memoryPublicationsDb()) => actual.mongoPublications(name, () => db) };
});
jest.mock('../../src/utils/fetchWithTimeout', () => jest.fn());

const fetch = require('../../src/utils/fetchWithTimeout');
const QdrantVectorStore = require('../../src/services/vectorStore/QdrantVectorStore');
const { RagStore, resetRagStore } = require('../../src/services/ragStore');

const ok = (result = {}) => ({ ok: true, json: async () => ({ result }), text: async () => '' });
const fail = () => ({ ok: false, status: 503, text: async () => 'unavailable' });

// In-memory Qdrant answering the scroll, upsert and filtered delete calls the
// store makes. `failUpsertBatch` and `failDelete` inject faults.
function fakeQdrant() {
  const state = { points: new Map(), upserts: 0, failUpsertBatch: null, failDelete: null };
  const matches = (payload, cond) => cond.is_empty ? payload[cond.is_empty.key] == null : payload[cond.key] === cond.match.value;
  const select = (filter = {}) => [...state.points.values()].filter(point =>
    (filter.must || []).every(cond => matches(point.payload, cond))
    && !(filter.must_not || []).some(cond => matches(point.payload, cond)));
  fetch.mockReset();
  fetch.mockImplementation(async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : {};
    if (url.endsWith('/points/scroll')) {
      const hits = select(body.filter);
      const offset = body.offset || 0;
      const next = offset + body.limit < hits.length ? offset + body.limit : null;
      return ok({ next_page_offset: next, points: hits.slice(offset, offset + body.limit)
        .map(point => ({ id: point.id, ...(body.with_payload === false ? {} : { payload: point.payload }) })) });
    }
    if (new URL(url).pathname.endsWith('/points/payload')) {
      select(body.filter).forEach(point => Object.assign(point.payload, body.payload));
      if (state.loseConfirmation && !body.payload.staged) {
        state.loseConfirmation = false;
        throw new Error('reply lost');
      }
      return ok();
    }
    if (new URL(url).pathname.endsWith('/points/delete')) {
      if (state.failDelete?.(body.filter)) return fail();
      select(body.filter).forEach(point => state.points.delete(point.id));
      return ok();
    }
    if (new URL(url).pathname.endsWith('/points') && options.method === 'PUT') {
      state.upserts += 1;
      if (state.upserts === state.failUpsertBatch) return fail();
      body.points.forEach(point => state.points.set(point.id, point));
      return ok();
    }
    return ok({});
  });
  return state;
}

const chunks = (count, version) => Array.from({ length: count }, (_, i) => ({
  chunkIndex: i, text: `${version}-${i}`, embedding: [1, 0]
}));
const stored = state => [...state.points.values()].map(point => point.payload);
const store = () => Object.assign(
  new QdrantVectorStore({ qdrantUrl: 'http://qdrant:6333', collectionName: 'test' }),
  { _collectionVerified: true }
);

describe('QdrantVectorStore revision writes', () => {
  let state;
  let qdrant;
  beforeEach(async () => {
    state = fakeQdrant();
    qdrant = store();
    await qdrant.upsertDocument('doc', { hash: 'v1' }, chunks(150, 'v1'));
    state.upserts = 0;
  });

  test('a failed second batch leaves the previous version whole', async () => {
    state.failUpsertBatch = 2;
    await expect(qdrant.upsertDocument('doc', { hash: 'v2' }, chunks(150, 'v2')))
      .rejects.toThrow('Qdrant upsert failed: 503');
    const payloads = stored(state);
    expect(payloads).toHaveLength(150);
    expect(payloads.every(payload => payload.hash === 'v1' && payload.text.startsWith('v1-'))).toBe(true);
    expect(new Set(payloads.map(payload => payload.revision)).size).toBe(1);
    expect(await qdrant.getDocument('doc')).not.toHaveProperty('mixedRevision');
  });

  test('a successful write leaves only the new revision', async () => {
    const result = await qdrant.upsertDocument('doc', { hash: 'v2' }, chunks(150, 'v2'));
    expect(result).toEqual({ documentId: 'doc', chunkCount: 150, status: 'updated' });
    const payloads = stored(state);
    expect(payloads).toHaveLength(150);
    expect(payloads.every(payload => payload.hash === 'v2')).toBe(true);
    expect(new Set(payloads.map(payload => payload.revision)).size).toBe(1);
    expect(await qdrant.getDocument('doc')).toMatchObject({ hash: 'v2', chunkCount: 150 });
  });

  test('fact dates and recording time survive chunk payloads, document reads and listings', async () => {
    const metadata = { validFrom: '2026-01-05T00:00:00.000Z', recordedAt: '2026-01-20T00:00:00.000Z',
      sourceRefs: [{ system: 'memory-review', id: 'run:candidate' }] };
    await qdrant.upsertDocument('doc', metadata, chunks(2, 'v2'));
    expect(stored(state)).toEqual([expect.objectContaining(metadata), expect.objectContaining(metadata)]);
    expect(await qdrant.getDocument('doc')).toMatchObject(metadata);
    expect((await qdrant.listDocuments()).documents[0]).toMatchObject(metadata);
  });

  test('a shorter version removes the previous tail', async () => {
    await qdrant.upsertDocument('doc', { hash: 'v2' }, chunks(20, 'v2'));
    const payloads = stored(state);
    expect(payloads.map(payload => payload.chunkIndex).sort((a, b) => a - b))
      .toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(payloads.every(payload => payload.hash === 'v2')).toBe(true);
  });

  test('a failed cleanup leaves only the winning revision visible', async () => {
    state.failDelete = () => true;
    await expect(qdrant.upsertDocument('doc', { hash: 'v2' }, chunks(150, 'v2')))
      .rejects.toThrow('Qdrant delete by filter failed: 503');
    expect(stored(state)).toHaveLength(300);
    expect(await qdrant.getDocument('doc')).toMatchObject({ hash: 'v2', chunkCount: 150 });
    expect(await qdrant.getDocument('doc')).not.toHaveProperty('mixedRevision');
    expect((await qdrant.getDocumentChunks('doc')).every(chunk => chunk.text.startsWith('v2-'))).toBe(true);
  });

  test('a partial revision whose rollback failed is not published', async () => {
    state.failUpsertBatch = 2;
    state.failDelete = () => true;
    await expect(qdrant.upsertDocument('fresh', { hash: 'v1' }, chunks(150, 'v1'))).rejects.toThrow();
    expect(stored(state).filter(payload => payload.documentId === 'fresh')).toHaveLength(100);
    expect(await qdrant.getDocument('fresh')).toBeNull();
  });
});

describe('legacy points without a revision', () => {
  let state;
  const seedLegacy = (hashFor, count) => {
    for (let i = 0; i < count; i++) {
      state.points.set(`legacy-${i}`, { id: `legacy-${i}`, payload: {
        documentId: 'note', source: 'notes/note.md', text: `legacy-${i}`, chunkIndex: i, hash: hashFor(i)
      } });
    }
  };
  beforeEach(() => { state = fakeQdrant(); });

  test('a uniform legacy document reads as consistent and is replaced on next write', async () => {
    seedLegacy(() => 'old', 3);
    const qdrant = store();
    expect(await qdrant.getDocument('note')).toEqual({
      documentId: 'note', source: 'notes/note.md', tags: undefined, hash: 'old', chunkCount: 3,
      validFrom: null, recordedAt: null, sourceRefs: [], invalidatedAt: null, supersededBy: null
    });
    await qdrant.upsertDocument('note', { hash: 'new' }, chunks(2, 'new'));
    expect(stored(state).map(payload => payload.text).sort()).toEqual(['new-0', 'new-1']);
  });

  test('a mixed legacy document whose first chunk matches is re-ingested, not skipped', async () => {
    resetRagStore();
    seedLegacy(i => (i < 100 ? 'h-new' : 'h-old'), 150);
    const rag = new RagStore({ type: 'memory' });
    rag.vectorStore = store();
    rag.embeddingsService = { embedBatch: jest.fn(async texts => texts.map(() => [1, 0])) };

    const result = await rag.upsertDocumentWithChunks('A short replacement note.', {
      documentId: 'note', source: 'notes/note.md', hash: 'h-new'
    });

    expect(result.unchanged).not.toBe(true);
    expect(rag.embeddingsService.embedBatch).toHaveBeenCalledTimes(1);
    const payloads = stored(state);
    expect(payloads.every(payload => payload.hash === 'h-new' && payload.revision)).toBe(true);
    expect(new Set(payloads.map(payload => payload.revision)).size).toBe(1);
  });
});

describe('publication across independent writers', () => {
  const { memoryPublicationsDb } = require('../helpers/memoryPublications');
  const { mongoPublications } = require('../../src/services/vectorStore/documentPublications');
  test('a single writer wins a shared predecessor and keeps its own original text', async () => {
    const state = fakeQdrant();
    const db = memoryPublicationsDb();
    const stores = [store(), store()];
    stores.forEach(writer => { writer.publications = mongoPublications('test', db); });
    const attempt = (writer, text) => new RagStore({
      vectorStore: writer,
      embeddingsService: { embedBatch: async chunks => chunks.map(() => [1, 0]) }
    }).upsertDocumentWithChunks(text, { documentId: 'race', source: 'docs', chunkSize: 80, chunkOverlap: 10 });
    const texts = ['a'.repeat(8000), 'b'.repeat(9000)];
    const outcomes = await Promise.allSettled(stores.map((writer, i) => attempt(writer, texts[i])));
    const winner = outcomes.findIndex(result => result.status === 'fulfilled');
    expect(winner).toBeGreaterThanOrEqual(0);
    expect(outcomes[1 - winner]).toMatchObject({ status: 'rejected', reason: { code: 'RAG_DOCUMENT_CHANGED' } });
    const text = texts[winner];
    expect(new Set(stored(state).map(payload => payload.revision)).size).toBe(1);
    expect(stored(state).filter(payload => payload.originalText)).toHaveLength(1);
    expect(stored(state)).toHaveLength(outcomes[winner].value.chunkCount);
    expect(await stores[0].getDocumentOriginalText('race')).toBe(text);
    expect(await attempt(stores[1], text)).toMatchObject({ unchanged: true });
  });

  test('lost commit acknowledgement is reconciled by revision, with no second publication', async () => {
    const state = fakeQdrant();
    state.loseConfirmation = true;
    const writer = store();
    await writer.upsertDocument('doc', {}, chunks(2, 'new'), { originalText: 'original' });
    expect(state.upserts).toBe(1);
    const restored = store();
    restored.publications = null;
    expect(await restored.getDocumentOriginalText('doc')).toBe('original');
    expect(stored(state)).toHaveLength(2);
    expect(await writer.getDocumentOriginalText('doc')).toBe('original');
  });

  test('a later write is not removed by delayed cleanup or a stale preview', async () => {
    fakeQdrant();
    const writer = store();
    await writer.upsertDocument('doc', { source: 'docs' }, chunks(3, 'first'));
    const first = await writer.getDocument('doc');
    const cleanup = writer._deleteByFilter.bind(writer);
    let delayed;
    writer._deleteByFilter = async filter => { delayed = filter; return true; };
    await writer.upsertDocument('doc', { source: 'docs' }, chunks(1, 'middle'));
    writer._deleteByFilter = cleanup;
    await writer.upsertDocument('doc', { source: 'other' }, chunks(2, 'last'), { originalText: 'last' });
    await cleanup(delayed);
    expect(await writer.deleteDocument('doc', { source: 'docs', expectedRevision: first.revision })).toBe(false);
    expect(await writer.getDocument('doc')).toMatchObject({ source: 'other', chunkCount: 2 });
    expect(await writer.getDocumentOriginalText('doc')).toBe('last');
  });
});

test('a new writer invalidates cached pages across stores, and the cursor survives a deletion before its boundary', async () => {
  fakeQdrant();
  const writer = store();
  const reader = store();
  reader.publications = writer.publications;
  for (const id of ['a', 'b', 'c']) await writer.upsertDocument(id, { source: 'notes' }, chunks(1, id));
  const first = await reader.listDocuments({}, { limit: 1 });
  const calls = fetch.mock.calls.length;
  expect(first.nextCursor).toBeDefined();
  const second = await reader.listDocuments({}, { limit: 1, cursor: first.nextCursor });
  expect(second.documents[0].documentId).toBe('b');
  expect(fetch.mock.calls).toHaveLength(calls);
  await writer.deleteDocument('a');
  const last = await reader.listDocuments({}, { limit: 1, cursor: second.nextCursor });
  expect(last).toMatchObject({ total: 2, documents: [{ documentId: 'c' }] });
  await expect(reader.listDocuments({ source: 'other' }, { limit: 1, cursor: first.nextCursor }))
    .rejects.toMatchObject({ code: 'INVALID_DOCUMENT_CURSOR' });
});

test('reads survive unavailable coordination and a writer without ownership never stages points', async () => {
  const state = fakeQdrant();
  const writer = store();
  await writer.upsertDocument('note', { source: 'notes' }, chunks(1, 'original'), { originalText: 'original' });
  const { mongoPublications } = require('../../src/services/vectorStore/documentPublications');
  writer.publications = mongoPublications('test', { collection() { throw new Error('Mongo unavailable'); } });
  await expect(writer.upsertDocument('note', {}, chunks(2, 'loser'))).rejects.toThrow('Mongo unavailable');
  expect(state.upserts).toBe(1);
  expect((await writer.listDocuments({}, { limit: 1 })).total).toBe(1);
  expect(await writer.getDocumentOriginalText('note')).toBe('original');
});
