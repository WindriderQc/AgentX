/**
 * Qdrant Vector Store — production vector store adapter.
 */

const { mongoPublications, predecessorFilter, conflict } = require('./documentPublications');
const VectorStoreAdapter = require('./VectorStoreAdapter');
const { listDocuments } = require('./documentPages');
const fetchWithTimeout = require('../../utils/fetchWithTimeout');
const wellFormedJson = require('./wellFormedJson');
const {
  SERVICE_OUTBOUND_OPERATION_IDS,
  SERVICE_OUTBOUND_TIMEOUTS,
  configuredServiceOrigin,
} = require('../../clients/serviceOutboundClient');
const crypto = require('crypto');
const logger = require('../../../config/logger');
const { memoryFactProjection, memoryValidityProjection } = require('../../../../shared/memoryFactMetadata');

const QDRANT_TIMEOUT = SERVICE_OUTBOUND_TIMEOUTS[
  SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_READ
];
const DOCUMENT_METADATA_FIELDS = [
  'documentId', 'source', 'tags', 'sourceIdentity', 'sourceIdentityKind',
  'contentHash', 'identityVersion', 'chunkSize', 'chunkOverlap', 'scope', 'sensitivity',
  'format', 'title', 'validFrom', 'recordedAt', 'sourceRefs', 'invalidatedAt', 'supersededBy', 'replacementWrite'
];
const METADATA_PAGE_SIZE = 1000;
// Facts every point of one stored revision shares. Points that disagree mean
// an interrupted or legacy write left more than one version of the document.
const REVISION_FIELDS = ['revision', 'hash', 'contentHash', 'chunkSize', 'chunkOverlap', 'chunkCount'];
// Payload indexes for every field the store filters on. Without them each
// filtered read scans the whole collection. `text` serves keyword search.
const TEXT_INDEX_SCHEMA = Object.freeze({ type: 'text', tokenizer: 'word', min_token_len: 2, lowercase: true });
const PAYLOAD_INDEXES = Object.freeze({
  documentId: 'keyword',
  revision: 'keyword',
  staged: 'bool',
  chunkIndex: 'integer',
  source: 'keyword',
  tags: 'keyword',
  scope: 'keyword',
  sensitivity: 'keyword',
  sourceIdentity: 'keyword',
  contentHash: 'keyword',
  noteName: 'keyword',
  aliases: 'keyword',
  invalidatedAtMs: 'integer',
  text: TEXT_INDEX_SCHEMA
});
const KEYWORD_RESULT_FIELDS = ['text', 'chunkIndex', 'documentId', 'source', 'scope', 'sensitivity', 'title', 'validFrom', 'recordedAt', 'sourceRefs', 'invalidatedAt', 'supersededBy'];
// A missing, null or future invalidation keeps a fact current; a range match
// on the numeric twin excludes only facts that stopped holding by now.
function currentFactExclusion(options = {}) {
  return options.includeHistory === true ? [] : [{ key: 'invalidatedAtMs', range: { lte: Date.now() } }];
}

class QdrantVectorStore extends VectorStoreAdapter {
  constructor(config = {}) {
    super(config);
    this.qdrantUrl = configuredServiceOrigin(
      config.qdrantUrl || process.env.QDRANT_URL || 'http://localhost:6333'
    );
    this.collectionName = config.collectionName || process.env.QDRANT_COLLECTION || 'agentx_embeddings';
    this.publications = config.publications || mongoPublications(this.collectionName);
    this.vectorDimension = Number(config.vectorDimension || process.env.EMBEDDING_DIMENSION) || 0;
    this.documentPage = null;
    this._collectionVerified = false;
    this._textIndexReady = false;
  }

  _outboundContext(operationId) {
    return {
      expectedOrigins: [this.qdrantUrl],
      operationId,
    };
  }

  _isMissingCollectionResponse(status, body) {
    if (Number(status) !== 404) return false;
    const detail = String(body || '');
    return /(?:not found\s*:\s*)?collection\b[\s\S]*(?:does not exist|doesn't exist|not found)/i.test(detail);
  }

  async _ensureCollection(vectorSize) {
    if (this._collectionVerified) return;

    try {
      const res = await fetchWithTimeout(
        `${this.qdrantUrl}/collections/${this.collectionName}`,
        {},
        QDRANT_TIMEOUT,
        this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_READ)
      );
      if (res.ok) {
        const info = await res.json().catch(() => ({}));
        await this._ensurePayloadIndexes(info?.result?.payload_schema || {});
        this._collectionVerified = true;
        return;
      }
      // Non-OK but reachable (e.g. 404) — fall through to create
    } catch (e) {
      // ECONNREFUSED / timeout — Qdrant not running, fall through to create attempt
      const msg = (e.message || '').toLowerCase();
      if (!msg.includes('econnrefused') && !msg.includes('fetch failed') && !msg.includes('timed out')) {
        throw e; // DNS failure, auth error, etc. — propagate
      }
    }

    const body = {
      vectors: { size: vectorSize, distance: 'Cosine' }
    };
    const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: wellFormedJson(body)
    }, QDRANT_TIMEOUT, this._outboundContext(
      SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_CREATE
    ));
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Failed to create Qdrant collection: ${res.status} ${text}`);
    }
    logger.info(`Created Qdrant collection "${this.collectionName}" with vector size ${vectorSize}`);
    await this._ensurePayloadIndexes({});
    this._collectionVerified = true;
  }

  /**
   * Create the payload indexes missing from `payloadSchema`. Qdrant builds
   * them in the background; on a large existing collection this happens once
   * and takes seconds. A failure is logged and never blocks ingest or search.
   */
  async _ensurePayloadIndexes(payloadSchema) {
    for (const [field, schema] of Object.entries(PAYLOAD_INDEXES)) {
      if (payloadSchema[field]) {
        if (field === 'text') this._textIndexReady = true;
        continue;
      }
      try {
        await this.createPayloadIndex(field, schema);
        if (field === 'text') this._textIndexReady = true;
        logger.info('Created Qdrant payload index', { collection: this.collectionName, field });
      } catch (err) {
        logger.warn('Qdrant payload index creation failed', { collection: this.collectionName, field, error: err.message });
      }
    }
  }

  _forgetCollection() {
    this.documentPage = null;
    this._collectionVerified = false;
    this._textIndexReady = false;
  }

  _generatePointId(documentId, revision, chunkIndex) {
    const hex = crypto
      .createHash('sha256')
      .update(`${documentId}:${revision}:${chunkIndex}`)
      .digest('hex');
    // Qdrant accepts UUID strings — build a deterministic v4-format UUID from the hash
    return [
      hex.slice(0, 8),
      hex.slice(8, 12),
      '4' + hex.slice(13, 16),
      ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20),
      hex.slice(20, 32)
    ].join('-');
  }

  _buildMustFilters(filters) {
    const must = [];
    if (!filters) return must;
    Object.keys(filters).forEach(key => {
      if (key === 'tags' && Array.isArray(filters.tags)) {
        filters.tags.forEach(tag => {
          must.push({ key: 'tags', match: { value: tag } });
        });
      } else if (key === 'linkTarget' && Array.isArray(filters.linkTarget)) {
        // A Markdown link names a note by its file name or one of its aliases.
        must.push({ should: [
          { key: 'noteName', match: { any: filters.linkTarget } },
          { key: 'aliases', match: { any: filters.linkTarget } }
        ] });
      } else {
        must.push({ key, match: { value: filters[key] } });
      }
    });
    return must;
  }

  async upsertDocument(documentId, metadata, chunks, options = {}) {
    if (!chunks.length) return { documentId, chunkCount: 0, status: 'empty' };

    return this.publications.run(documentId, async renew => {
      await this._ensureCollection(chunks[0].embedding.length);
      const previous = new Set();
      for await (const points of this._scrollPages({
        filter: { must: [{ key: 'documentId', match: { value: documentId } }] },
        withPayload: { include: ['revision'] }, pageSize: METADATA_PAGE_SIZE
      })) {
        for (const point of points) previous.add(point.payload?.revision ?? null);
      }
      if (Object.hasOwn(options, 'expectedRevision') && !previous.has(options.expectedRevision)
          && (previous.size || options.expectedRevision !== null)) throw conflict();
      if (options.initialReplacementRevision && previous.size) throw conflict();
      return this._writeRevision(documentId, metadata, chunks, options, previous, renew);
    });
  }

  async _writeRevision(documentId, metadata, chunks, options, previous, renew) {
    const docFilter = { key: 'documentId', match: { value: documentId } };
    // Each write is a new revision with its own point IDs, so the previous
    // revision stays whole until the new one is completely stored.
    const revision = options.initialReplacementRevision || crypto.randomUUID();
    const points = chunks.map(chunk => ({
      id: this._generatePointId(documentId, revision, chunk.chunkIndex),
      vector: chunk.embedding,
      payload: {
        documentId,
        text: chunk.text,
        chunkIndex: chunk.chunkIndex,
        ...metadata,
        ...(chunk.headingPath ? { headingPath: chunk.headingPath } : {}),
        ...(chunk.chunkIndex === 0 && typeof options.originalText === 'string' ? { originalText: options.originalText } : {}),
        staged: true, revision,
        chunkCount: chunks.length
      }
    }));

    const revisionFilter = { key: 'revision', match: { value: revision } };
    const batchSize = 100;
    try {
      for (let i = 0; i < points.length; i += batchSize) {
        if (i) await renew();
        const batch = points.slice(i, i + batchSize);
        const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/points?wait=true`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: wellFormedJson({ points: batch })
        }, QDRANT_TIMEOUT, this._outboundContext(
          SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_UPSERT
        ));
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`Qdrant upsert failed: ${res.status} ${text}`);
        }
      }
      await renew();
    } catch (err) {
      // The previous revision is untouched; drop the partial new one.
      await this._deleteByFilter({ must: [docFilter, revisionFilter] }).catch(cleanupErr => {
        logger.warn('Qdrant partial revision cleanup failed', { documentId, revision, error: cleanupErr.message });
      });
      throw err;
    }

    // Mark the whole staged revision readable only after every batch and
    // the final ownership CAS. Resolve a lost acknowledgement by its id.
    const filter = { must: [docFilter, revisionFilter] };
    try {
      await this._setRevisionVisibility(filter, false);
    } catch (err) {
      let published = 0;
      for await (const batch of this._scrollPages({ filter, withPayload: false })) published += batch.length;
      if (published !== chunks.length) throw err;
    }
    for (const old of previous) {
      await renew();
      const predecessor = predecessorFilter(documentId, old);
      await this._setRevisionVisibility(predecessor, true);
      await this._deleteByFilter(predecessor);
    }

    return { documentId, chunkCount: chunks.length, status: previous.size ? 'updated' : 'created' };
  }

  async _setRevisionVisibility(filter, staged) {
    const response = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/points/payload?wait=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: wellFormedJson({ filter, payload: { staged } })
    }, QDRANT_TIMEOUT, this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_PAYLOAD));
    if (!response.ok) throw new Error(`Qdrant revision visibility failed: ${response.status}`);
  }

  async searchSimilar(queryEmbedding, options = {}) {
    const topK = Math.min(options.topK || 5, 20);
    const minScore = options.minScore !== undefined ? options.minScore : 0.0;
    const filters = options.filters || {};
    const must = this._buildMustFilters(filters);
    const mustNot = [...currentFactExclusion(options), { key: 'staged', match: { value: true } }];

    const body = {
      vector: queryEmbedding,
      limit: topK,
      score_threshold: minScore,
      with_payload: true,
    };
    if (must.length > 0 || mustNot.length > 0) {
      body.filter = { ...(must.length ? { must } : {}), ...(mustNot.length ? { must_not: mustNot } : {}) };
    }

    const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/points/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: wellFormedJson(body)
    }, QDRANT_TIMEOUT, this._outboundContext(
      SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_SEARCH
    ));

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Qdrant search failed: ${res.status} ${text}`);
    }

    const data = await res.json();
    return (data.result || []).filter(hit => !hit.payload?.staged).map(hit => ({
      text: hit.payload.text,
      score: hit.score,
      metadata: hit.payload
    }));
  }

  async getDocument(documentId) {
    let payload = null;
    let chunkCount = 0;
    let mixedRevision = false;
    for await (const points of this._scrollPages({
      filter: { must: [{ key: 'documentId', match: { value: documentId } }] },
      withPayload: { include: [...DOCUMENT_METADATA_FIELDS, 'hash', 'revision', 'chunkCount'] },
      pageSize: METADATA_PAGE_SIZE
    })) {
      for (const point of points) {
        payload = payload || point.payload;
        if (REVISION_FIELDS.some(key => point.payload[key] !== payload[key])
            || JSON.stringify(point.payload.replacementWrite) !== JSON.stringify(payload.replacementWrite)) mixedRevision = true;
        chunkCount++;
      }
    }
    if (!payload) return null;
    if (payload.chunkCount != null && payload.chunkCount !== chunkCount) mixedRevision = true;
    return {
      documentId,
      source: payload.source,
      tags: payload.tags,
      ...memoryFactProjection(payload),
      ...memoryValidityProjection(payload),
      ...(payload.scope ? { scope: payload.scope, sensitivity: payload.sensitivity } : {}),
      hash: payload.hash,
      revision: payload.revision,
      ...(payload.replacementWrite ? { replacementWrite: payload.replacementWrite } : {}),
      ...(payload.sourceIdentity ? { sourceIdentity: payload.sourceIdentity } : {}),
      ...(payload.sourceIdentityKind ? { sourceIdentityKind: payload.sourceIdentityKind } : {}),
      ...(payload.contentHash ? { contentHash: payload.contentHash } : {}),
      ...(payload.identityVersion ? { identityVersion: payload.identityVersion } : {}),
      ...(payload.format ? { format: payload.format } : {}),
      ...(payload.title ? { title: payload.title } : {}),
      ...(payload.chunkSize != null ? { chunkSize: payload.chunkSize } : {}),
      ...(payload.chunkOverlap != null ? { chunkOverlap: payload.chunkOverlap } : {}),
      chunkCount,
      ...(mixedRevision ? { mixedRevision: true } : {})
    };
  }

  async listDocuments(filters = {}, pagination = {}) {
    return listDocuments(this, filters, pagination, DOCUMENT_METADATA_FIELDS);
  }

  async getDocumentChunks(documentId) {
    const chunks = [];
    for await (const points of this._scrollPages({
      filter: { must: [{ key: 'documentId', match: { value: documentId } }] },
      withPayload: { include: ['text', 'chunkIndex'] }
    })) {
      for (const pt of points) chunks.push({ text: pt.payload.text, chunkIndex: pt.payload.chunkIndex || 0 });
    }
    return chunks.sort((a, b) => a.chunkIndex - b.chunkIndex);
  }

  /**
   * Chunks whose text contains any of `terms` (lowercased words), read through
   * the full-text payload index in one bounded scroll. Without that index
   * Qdrant would match case-sensitive substrings, so the read fails instead.
   */
  async findKeywordCandidates(terms, { filters = {}, limit = 500, includeHistory = false } = {}) {
    if (!terms.length) return [];
    if (!this._textIndexReady) {
      const info = await this.getCollectionInfo();
      if (!info) return [];
      await this._ensurePayloadIndexes(info.payloadSchema);
      if (!this._textIndexReady) throw new Error('Qdrant full-text index on "text" is unavailable');
    }
    const must = this._buildMustFilters(filters);
    const filter = { should: terms.map(term => ({ key: 'text', match: { text: term } })) };
    if (must.length) filter.must = must;
    const mustNot = currentFactExclusion({ includeHistory });
    if (mustNot.length) filter.must_not = mustNot;
    const candidates = [];
    for await (const points of this._scrollPages({
      filter, limit, withPayload: { include: KEYWORD_RESULT_FIELDS }, pageSize: limit
    })) {
      for (const { payload } of points) {
        candidates.push({ text: payload.text, chunkIndex: payload.chunkIndex || 0, metadata: payload });
      }
    }
    return candidates;
  }

  async deleteDocument(documentId, condition) {
    return this.publications.run(documentId, async renew => {
      if (!condition) return this._deleteByDocumentId(documentId);
      const current = await this.getDocument(documentId);
      if (!current || current.mixedRevision || current.source !== condition.source
          || (current.revision ?? null) !== condition.expectedRevision) return false;
      await renew();
      const filter = predecessorFilter(documentId, current.revision);
      filter.must.push({ key: 'source', match: { value: current.source } });
      return this._deleteByFilter(filter);
    });
  }

  async deleteReplacementDocument(documentId, receipt) {
    return this.publications.run(documentId, () => this._deleteByFilter({ must: [
      { key: 'documentId', match: { value: documentId } },
      { key: 'revision', match: { value: receipt.revision } },
      { key: 'replacementWrite.key', match: { value: receipt.key } },
      { key: 'replacementWrite.fingerprint', match: { value: receipt.fingerprint } }
    ] }));
  }

  async _deleteByDocumentId(documentId) {
    return this._deleteByFilter({ must: [{ key: 'documentId', match: { value: documentId } }] });
  }

  async _deleteByFilter(filter) {
    const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/points/delete?wait=true`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: wellFormedJson({ filter })
    }, QDRANT_TIMEOUT, this._outboundContext(
      SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_DELETE
    ));
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Qdrant delete by filter failed: ${res.status} ${text}`);
    }
    return true;
  }

  // Share pagination/error handling while letting callers retain only their
  // result (document metadata, distinct IDs or passages), never the full corpus.
  async *_scrollPages({ filter, limit, withPayload, pageSize = 100, missingCollectionIsEmpty = true }) {
    filter = { ...filter, must_not: [...(filter?.must_not || []), { key: 'staged', match: { value: true } }] };
    let remaining = limit || Infinity;
    let offset = null;

    while (true) {
      const body = { limit: Math.min(pageSize, remaining), with_payload: withPayload, with_vector: false };
      if (filter) body.filter = filter;
      if (offset !== null) body.offset = offset;

      const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/points/scroll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: wellFormedJson(body)
      }, QDRANT_TIMEOUT, this._outboundContext(
        SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_SCROLL
      ));
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        if (this._isMissingCollectionResponse(res.status, text)) {
          this._forgetCollection();
          // A collection absent before traversal is empty. Losing it after a
          // page (or after successful stats metadata) is an unavailable read.
          if (missingCollectionIsEmpty && offset === null) return;
        }
        logger.warn('Qdrant scroll page-fetch failed', { status: res.status, body: text });
        throw new Error(`Qdrant scroll failed: ${res.status} ${text}`);
      }
      const data = await res.json();
      const points = data.result?.points;
      if (!Array.isArray(points)) throw new Error('Qdrant scroll returned an invalid result');
      if (points.length) yield remaining < points.length ? points.slice(0, remaining) : points;
      remaining -= points.length;
      if (remaining <= 0) return;

      const nextOffset = data.result?.next_page_offset;
      if (nextOffset == null) break;
      offset = nextOffset;
    }
  }

  async getStats() {
    const res = await fetchWithTimeout(
      `${this.qdrantUrl}/collections/${this.collectionName}`,
      {},
      QDRANT_TIMEOUT,
      this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_READ)
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (this._isMissingCollectionResponse(res.status, text)) {
        this._forgetCollection();
        return {
          documentCount: 0,
          chunkCount: 0,
          vectorDimension: this.vectorDimension,
          status: 'empty'
        };
      }
      throw new Error(`Qdrant getStats failed: ${res.status} ${text}`);
    }
    const data = await res.json();
    const info = data.result;

    // Lightweight scroll — only fetch documentId payload, no vectors
    const documentIds = new Set();
    let chunkCount = 0;
    for await (const points of this._scrollPages({
      withPayload: { include: ['documentId'] },
      pageSize: METADATA_PAGE_SIZE,
      missingCollectionIsEmpty: false
    })) {
      chunkCount += points.length;
      for (const point of points) {
        if (point?.payload?.documentId) documentIds.add(point.payload.documentId);
      }
    }

    return {
      documentCount: documentIds.size,
      chunkCount,
      vectorDimension: info.config?.params?.vectors?.size || 0,
      status: info.status
    };
  }

  /**
   * Vector size and payload indexes of this collection, or null when it does
   * not exist. Reads collection metadata only, never points.
   */
  async getCollectionInfo() {
    const res = await fetchWithTimeout(
      `${this.qdrantUrl}/collections/${this.collectionName}`,
      {},
      QDRANT_TIMEOUT,
      this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_READ)
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (this._isMissingCollectionResponse(res.status, text)) return null;
      throw new Error(`Qdrant collection read failed: ${res.status} ${text}`);
    }
    const info = (await res.json()).result || {};
    return {
      vectorSize: info.config?.params?.vectors?.size || 0,
      pointsCount: info.points_count || 0,
      payloadSchema: info.payload_schema || {}
    };
  }

  /** Create one payload index; `fieldSchema` is a Qdrant type name or params object. */
  /** Delete this whole collection; only a retired embedding profile's collection is deleted. */
  async deleteCollection() {
    const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}`, { method: 'DELETE' },
      QDRANT_TIMEOUT, this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTION_DELETE));
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      if (this._isMissingCollectionResponse(res.status, text)) return false;
      throw new Error(`Qdrant collection deletion failed: ${res.status} ${text}`);
    }
    this._forgetCollection();
    return true;
  }

  async createPayloadIndex(fieldName, fieldSchema) {
    const res = await fetchWithTimeout(`${this.qdrantUrl}/collections/${this.collectionName}/index?wait=true`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: wellFormedJson({ field_name: fieldName, field_schema: fieldSchema })
    }, QDRANT_TIMEOUT, this._outboundContext(
      SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_PAYLOAD_INDEX_CREATE
    ));
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Qdrant payload index creation failed: ${res.status} ${text}`);
    }
    return true;
  }

  async healthCheck(timeoutMs = Math.min(QDRANT_TIMEOUT, 2000)) {
    try {
      const res = await fetchWithTimeout(
        `${this.qdrantUrl}/collections`,
        {},
        timeoutMs,
        this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_COLLECTIONS_HEALTH)
      );
      return { healthy: res.ok, type: 'qdrant', url: this.qdrantUrl };
    } catch (e) {
      return { healthy: false, type: 'qdrant', error: e.message };
    }
  }

  /**
   * Find the chunk-0 point for a document and return its payload.
   * Returns the raw point (with `id` and `payload`) or null if absent.
   * Internal helper — used by {get,set}DocumentOriginalText.
   */
  async _findChunkZeroPoint(documentId, withPayload = { include: ['originalText'] }, revision) {
    for await (const points of this._scrollPages({
      limit: 1,
      withPayload,
      filter: {
        must: [
          { key: 'documentId', match: { value: documentId } },
          { key: 'chunkIndex', match: { value: 0 } },
          ...(revision ? [{ key: 'revision', match: { value: revision } }] : [])
        ]
      }
    })) return points[0];
    return null;
  }

  async getDocumentOriginalText(documentId) {
    const point = await this._findChunkZeroPoint(documentId);
    if (!point) return null;
    return point.payload?.originalText ?? null;
  }

  async setDocumentOriginalText(documentId, text, revision) {
    const point = await this._findChunkZeroPoint(documentId, false, revision);
    if (!point) {
      throw new Error(`cannot set originalText: no chunk-0 for ${documentId}`);
    }
    const res = await fetchWithTimeout(
      `${this.qdrantUrl}/collections/${this.collectionName}/points/payload?wait=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: wellFormedJson({
          payload: { originalText: text },
          points: [point.id]
        })
      },
      QDRANT_TIMEOUT,
      this._outboundContext(SERVICE_OUTBOUND_OPERATION_IDS.QDRANT_POINTS_PAYLOAD)
    );
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`Qdrant setPayload failed: ${res.status} ${body}`);
    }
  }
}

QdrantVectorStore.PAYLOAD_INDEXES = PAYLOAD_INDEXES;

module.exports = QdrantVectorStore;
