/**
 * In-Memory Vector Store — dev/small-scale use. Data lost on restart.
 */

const VectorStoreAdapter = require('./VectorStoreAdapter');
const { randomUUID } = require('node:crypto');
const { distinctSources, sortDocuments } = require('./documentListing');
const { cosineSimilarity } = require('../../utils/cosineSimilarity');
const { isCurrentFact } = require('../../../../shared/memoryFactMetadata');

class InMemoryVectorStore extends VectorStoreAdapter {
  constructor(config = {}) {
    super(config);
    this.collectionName = config.collectionName || 'memory';
    this.documents = new Map();
    this.vectors = [];
    this.payloadSchema = {};
  }

  async upsertDocument(documentId, metadata, chunks, options = {}) {
    const existingDoc = this.documents.get(documentId);
    if (existingDoc) {
      this.vectors = this.vectors.filter(v => v.documentId !== documentId);
    }

    this.documents.set(documentId, {
      documentId, ...metadata,
      ...(typeof options.originalText === 'string' ? { originalText: options.originalText } : {}),
      revision: options.initialReplacementRevision || randomUUID(),
      chunkCount: chunks.length,
      createdAt: existingDoc ? existingDoc.createdAt : new Date(),
      updatedAt: new Date(),
    });

    for (const chunk of chunks) {
      this.vectors.push({
        documentId,
        chunkIndex: chunk.chunkIndex,
        embedding: chunk.embedding,
        text: chunk.text,
        metadata: {
          documentId, ...metadata, chunkIndex: chunk.chunkIndex,
          ...(chunk.headingPath ? { headingPath: chunk.headingPath } : {})
        }
      });
    }

    return { documentId, chunkCount: chunks.length, status: existingDoc ? 'updated' : 'created' };
  }

  async searchSimilar(queryEmbedding, options = {}) {
    const topK = Math.min(options.topK || 5, 20);
    const minScore = options.minScore !== undefined ? options.minScore : 0.0;
    const filters = options.filters || {};

    const results = this._currentFacts(this._filterByMetadata(this.vectors.map(vec => ({
      text: vec.text,
      score: cosineSimilarity(queryEmbedding, vec.embedding),
      metadata: vec.metadata
    })), filters), options);

    return results.filter(r => r.score >= minScore).sort((a, b) => b.score - a.score).slice(0, topK);
  }

  /** Chunks whose lowercased text contains any of `terms` (a superset of word matches). */
  async findKeywordCandidates(terms, { filters = {}, limit = 500, includeHistory = false } = {}) {
    const chunks = this.vectors
      .filter(vec => terms.some(term => vec.text.normalize('NFC').toLowerCase().includes(term)))
      .map(vec => ({ text: vec.text, chunkIndex: vec.chunkIndex || 0, metadata: vec.metadata }));
    return this._currentFacts(this._filterByMetadata(chunks, filters), { includeHistory }).slice(0, limit);
  }

  _currentFacts(results, options = {}) {
    if (options.includeHistory === true) return results;
    const now = new Date();
    return results.filter(r => isCurrentFact(r.metadata || {}, now));
  }

  _filterByMetadata(results, filters) {
    Object.keys(filters).forEach(key => {
      // Like Qdrant: a result carries every requested tag.
      if (key === 'tags') {
        if (filters.tags && filters.tags.length > 0) {
          results = results.filter(r => r.metadata.tags && filters.tags.every(tag => r.metadata.tags.includes(tag)));
        }
      } else if (key === 'linkTarget') {
        results = results.filter(r => [r.metadata.noteName, ...(r.metadata.aliases || [])]
          .some(name => filters.linkTarget.includes(name)));
      } else {
        results = results.filter(r => r.metadata[key] === filters[key]);
      }
    });
    return results;
  }

  async getDocument(documentId) {
    return this.documents.get(documentId) || null;
  }

  async listDocuments(filters = {}, pagination = {}) {
    let docs = Array.from(this.documents.values());
    Object.keys(filters).forEach(key => {
      if (key === 'tags') {
        if (filters.tags && filters.tags.length > 0) {
          docs = docs.filter(d => d.tags && filters.tags.every(tag => d.tags.includes(tag)));
        }
      } else {
        docs = docs.filter(d => d[key] === filters[key]);
      }
    });

    sortDocuments(docs);
    const total = docs.length;
    const offset = pagination.offset || 0;
    const limit = pagination.limit || total; // no limit if not specified
    const paged = docs.slice(offset, offset + limit);

    return { documents: paged, total, sources: distinctSources(docs) };
  }

  async getDocumentChunks(documentId) {
    return this.vectors
      .filter(v => v.documentId === documentId)
      .sort((a, b) => (a.chunkIndex || 0) - (b.chunkIndex || 0))
      .map(v => ({ text: v.text, chunkIndex: v.chunkIndex }));
  }

  async deleteDocument(documentId, condition) {
    const doc = this.documents.get(documentId);
    if (!doc || (condition && (condition.source !== doc.source || condition.expectedRevision !== (doc.revision ?? null)))) return false;
    this.documents.delete(documentId);
    this.vectors = this.vectors.filter(v => v.documentId !== documentId);
    return true;
  }

  async deleteReplacementDocument(documentId, receipt) {
    const doc = this.documents.get(documentId);
    if (!doc || doc.revision !== receipt.revision || doc.replacementWrite?.key !== receipt.key
        || doc.replacementWrite?.fingerprint !== receipt.fingerprint) return false;
    // Compare and remove in the same synchronous critical section.
    this.documents.delete(documentId);
    this.vectors = this.vectors.filter(v => v.documentId !== documentId);
    return true;
  }

  async getStats() {
    return {
      documentCount: this.documents.size,
      chunkCount: this.vectors.length,
      vectorDimension: this.vectors.length > 0 ? this.vectors[0].embedding.length : 0
    };
  }

  async healthCheck() {
    return { healthy: true, type: 'memory' };
  }

  async getDocumentOriginalText(documentId) {
    const doc = this.documents.get(documentId);
    if (!doc) return null;
    return doc.originalText ?? null;
  }

  // The collection surface the embedding migration reads, as Qdrant offers it.
  async getCollectionInfo() {
    if (!this.vectors.length && !this.documents.size) return null;
    return {
      vectorSize: this.vectors.length ? this.vectors[0].embedding.length : 0,
      pointsCount: this.vectors.length,
      payloadSchema: { ...this.payloadSchema }
    };
  }

  async deleteCollection() {
    const existed = this.documents.size > 0 || this.vectors.length > 0;
    this.documents.clear();
    this.vectors = [];
    return existed;
  }

  async createPayloadIndex(field, schema) {
    this.payloadSchema[field] = { data_type: schema };
  }

  // Chunk-0 payloads only: the migration filters on chunkIndex 0.
  async *_scrollPages({ pageSize = 100 } = {}) {
    const payloads = Array.from(this.documents.values()).map((doc) => ({ ...doc, chunkIndex: 0 }));
    for (let i = 0; i < payloads.length; i += pageSize) {
      yield payloads.slice(i, i + pageSize).map((payload, j) => ({ id: `${payload.documentId}:${i + j}`, payload }));
    }
  }

  async setDocumentOriginalText(documentId, text) {
    const existing = this.documents.get(documentId);
    if (existing) {
      existing.originalText = text;
    } else {
      this.documents.set(documentId, { documentId, originalText: text });
    }
  }

}

module.exports = InMemoryVectorStore;
