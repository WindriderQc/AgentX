'use strict';

// Qdrant owns the complete readable document, including its original text.
// Mongo arbitrates writers only. Losing this short-lived coordination state
// never changes which revisions a reader sees, including after restoration.
const { randomUUID } = require('node:crypto');
const { memoryFactProjection, memoryValidityProjection } = require('../../../../shared/memoryFactMetadata');

const metadataFields = ['documentId', 'source', 'tags', 'revision', 'sourceIdentity', 'sourceIdentityKind',
  'contentHash', 'identityVersion', 'chunkSize', 'chunkOverlap', 'scope', 'sensitivity', 'format', 'title'];

function listingMetadata(payload, chunkCount) {
  const fields = Object.fromEntries(metadataFields.filter(key => payload[key] != null).map(key => [key, payload[key]]));
  return { ...fields, ...memoryFactProjection(payload), ...memoryValidityProjection(payload), chunkCount };
}

const conflict = () => Object.assign(new Error('Document revision changed or another writer is publishing it'), {
  statusCode: 409, code: 'RAG_DOCUMENT_CHANGED'
});

const LEASE_MS = 10 * 60_000;

function mongoPublications(collection, db = () => require('mongoose').connection.db) {
  const rows = () => db().collection('rag_document_writers');
  const inventory = { collection, inventory: true };

  async function run(documentId, work) {
    const _id = { collection, documentId };
    const owner = randomUUID();
    const until = () => new Date(Date.now() + LEASE_MS);
    try {
      await rows().updateOne({ _id, until: { $lte: new Date() } },
        { $set: { owner, until: until() } }, { upsert: true });
    } catch (err) {
      // The unique _id prevents two processes from admitting the same
      // document. A lost claim response is resolved by its original owner.
      if (err.code === 11000) throw conflict();
      if (!await rows().findOne({ _id, owner })) throw err;
    }
    const renew = async () => {
      const result = await rows().updateOne({ _id, owner, until: { $gt: new Date() },
        $expr: { $gt: ['$until', '$$NOW'] } }, { $set: { until: until() } });
      if (!result.matchedCount) throw conflict();
    };
    try {
      return await work(renew);
    } finally {
      // Invalidate all process-local listing projections, including after
      // ambiguous storage replies. Never clear a replacement writer's lease.
      try {
        await rows().updateOne({ _id: inventory }, { $set: { version: randomUUID() } }, { upsert: true });
      } finally {
        await rows().deleteOne({ _id, owner });
      }
    }
  }

  return { run, generation: async () => (await rows().findOne({ _id: inventory }))?.version ?? null };
}

function predecessorFilter(documentId, revision) {
  return { must: [
    { key: 'documentId', match: { value: documentId } },
    revision ? { key: 'revision', match: { value: revision } } : { is_empty: { key: 'revision' } }
  ] };
}

module.exports = { mongoPublications, predecessorFilter, listingMetadata, conflict };
