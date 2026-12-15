'use strict';

const { createHash } = require('node:crypto');
const { compareDocuments, distinctSources, sortDocuments } = require('./documentListing');
const { listingMetadata } = require('./documentPublications');

// Only the most recent paged query is retained per collection. Writes change
// a shared generation. A bounded lifetime also catches out-of-band restores.
// Ingestion identity checks and destructive previews always bypass this cache.
const MAX_AGE_MS = 60_000;

function pageKey(document) {
  return [document.source || '', document.documentId];
}

function afterKey(documents, boundary) {
  let low = 0;
  let high = documents.length;
  while (low < high) {
    const i = Math.floor((low + high) / 2);
    if (compareDocuments(documents[i], boundary) <= 0) low = i + 1;
    else high = i;
  }
  return low;
}

function afterCursor(documents, cursor, filter) {
  try {
    if (typeof cursor !== 'string' || cursor.length > 16_384) throw new Error();
    const [query, source, id] = JSON.parse(Buffer.from(cursor, 'base64url'));
    if (query === filter && typeof source === 'string' && typeof id === 'string') {
      return afterKey(documents, { source, documentId: id });
    }
  } catch { /* report a uniform client error below */ }
  throw Object.assign(new Error('Invalid document cursor for this collection or filter'), { code: 'INVALID_DOCUMENT_CURSOR' });
}

async function inventory(store, must, fields) {
  const docs = new Map();
  for await (const points of store._scrollPages({
    filter: must.length ? { must } : undefined, withPayload: { include: [...fields, 'revision'] }, pageSize: 1000
  })) {
    for (const { payload } of points) {
      if (!docs.has(payload.documentId)) docs.set(payload.documentId, listingMetadata(payload, 0));
      docs.get(payload.documentId).chunkCount++;
    }
  }
  const documents = sortDocuments([...docs.values()]);
  return { documents, sources: distinctSources(documents) };
}

async function listDocuments(store, filters, pagination, fields) {
  const must = store._buildMustFilters(filters);
  const query = createHash('sha256').update(JSON.stringify([store.collectionName, must])).digest('hex');
  const { limit, cursor, offset = 0 } = pagination;
  const cacheable = Boolean(limit || pagination.metrics);
  // Missing coordination disables reuse. Qdrant remains readable on its own.
  const generation = cacheable ? await store.publications?.generation().catch(() => undefined) : undefined;
  const cached = store.documentPage;
  let index;
  if (generation !== undefined && cached?.generation === generation && cached.query === query && cached.until > Date.now()) {
    index = cached.index;
  } else {
    index = await inventory(store, must, fields);
    if (generation !== undefined) store.documentPage = { generation, query, index, until: Date.now() + MAX_AGE_MS };
  }
  const { documents, sources } = index;
  const start = cursor ? afterCursor(documents, cursor, query) : offset;
  const page = documents.slice(start, limit ? start + limit : undefined);
  const result = { documents: page, total: documents.length, sources };
  if (page.length && start + page.length < documents.length) {
    result.nextCursor = Buffer.from(JSON.stringify([query, ...pageKey(page.at(-1))])).toString('base64url');
  }
  return result;
}

module.exports = { listDocuments };
