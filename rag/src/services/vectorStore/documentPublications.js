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
  const inventory = { collection, inventory: true };

  async function run(documentId, work) {
    const active = db();
    if (active) return publish(active.collection('rag_document_writers'), documentId, work);

    // A standalone store has no server bootstrap. Use the same coordination
    // database and release just this client's pool when the operation ends.
    const { MongoClient } = require('mongoose').mongo;
    const { databaseUri } = require('../../../config/db');
    const client = new MongoClient(databaseUri(), {
      maxPoolSize: 1, serverSelectionTimeoutMS: 2000, socketTimeoutMS: 45000, family: 4
    });
    try {
      await client.connect();
      return await publish(client.db().collection('rag_document_writers'), documentId, work);
    } finally {
      await client.close();
    }
  }

  async function publish(writers, documentId, work) {
    const _id = { collection, documentId };
    const owner = randomUUID();
    const until = () => new Date(Date.now() + LEASE_MS);
    try {
      await writers.updateOne({ _id, until: { $lte: new Date() } },
        { $set: { owner, until: until() } }, { upsert: true });
    } catch (err) {
      // The unique _id prevents two processes from admitting the same
      // document. A lost claim response is resolved by its original owner.
      if (err.code === 11000) throw conflict();
      if (!await writers.findOne({ _id, owner })) throw err;
    }
    const renew = async () => {
      const result = await writers.updateOne({ _id, owner, until: { $gt: new Date() },
        $expr: { $gt: ['$until', '$$NOW'] } }, { $set: { until: until() } });
      if (!result.matchedCount) throw conflict();
    };
    try {
      return await work(renew);
    } finally {
      // Invalidate all process-local listing projections, including after
      // ambiguous storage replies. Never clear a replacement writer's lease.
      try {
        await writers.updateOne({ _id: inventory }, { $set: { version: randomUUID() } }, { upsert: true });
      } finally {
        await writers.deleteOne({ _id, owner });
      }
    }
  }

  return { run, generation: async () => {
    const active = db();
    if (!active) return undefined;
    return (await active.collection('rag_document_writers').findOne({ _id: inventory }))?.version ?? null;
  } };
}

function predecessorFilter(documentId, revision) {
  return { must: [
    { key: 'documentId', match: { value: documentId } },
    revision ? { key: 'revision', match: { value: revision } } : { is_empty: { key: 'revision' } }
  ] };
}

module.exports = { mongoPublications, predecessorFilter, listingMetadata, conflict };
