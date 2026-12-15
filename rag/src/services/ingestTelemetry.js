'use strict';

const { randomUUID } = require('crypto');
const mongoose = require('mongoose');
const IngestJob = require('../../models/IngestJob');
const logger = require('../../config/logger');

// Success describes completion of the request. A repeat can return all of the
// existing chunks while publishing none. Older successes and completed scans
// have no document counters and remain eligible without rewriting history.
function latestIngest() {
  return IngestJob.findOne({ status: 'success', documentsChanged: { $ne: 0 } })
    .sort({ createdAt: -1 })
    .select('createdAt source')
    .lean();
}

function unchanged(result) {
  return result.unchanged === true || result.status === 'unchanged';
}

// The vector store owns the write. A telemetry failure must never turn an
// accepted document into an error the client might retry.
async function recordAttempt(fields) {
  if (mongoose.connection.readyState !== 1) {
    logger.warn('Ingest telemetry skipped: MongoDB unavailable');
    return;
  }
  try {
    await IngestJob.create({ jobId: randomUUID(), ...fields });
  } catch (error) {
    logger.warn('Ingest telemetry write failed', { name: error?.name || 'Error' });
  }
}

function recordDocument(input, result, totalTimeMs, error) {
  const changed = Boolean(result && !unchanged(result) && result.chunkCount > 0);
  return recordAttempt({
    source: input.source || 'api',
    tags: Array.isArray(input.tags) ? input.tags : [],
    textLength: typeof input.text === 'string' ? input.text.length : 0,
    totalTimeMs,
    status: result ? 'success' : 'failed',
    ...(result ? { documentId: result.documentId } : { error: (error?.message || '').slice(0, 500) }),
    chunksCreated: changed ? result.chunkCount : 0,
    documentsChanged: Number(changed),
    documentsUnchanged: Number(Boolean(result && !changed)),
    documentsFailed: result ? 0 : 1,
    documentsNotAttempted: 0
  });
}

// A partial batch may have changed the store. Preserve those counts without
// declaring the entire batch successful or exporting its per-document data.
function recordBatch(results, totalTimeMs) {
  const counts = { documentsChanged: 0, documentsUnchanged: 0, documentsFailed: 0, documentsNotAttempted: 0 };
  let chunksCreated = 0;
  for (const result of results) {
    if (result.status === 'not_attempted') counts.documentsNotAttempted++;
    else if (result.status === 'error') counts.documentsFailed++;
    else if (unchanged(result) || !(result.chunkCount > 0)) counts.documentsUnchanged++;
    else {
      counts.documentsChanged++;
      chunksCreated += result.chunkCount;
    }
  }
  const incomplete = counts.documentsFailed + counts.documentsNotAttempted;
  const status = !incomplete ? 'success' : incomplete === results.length ? 'failed' : 'partial';
  return recordAttempt({ source: 'ingest-batch', status, totalTimeMs, chunksCreated, ...counts });
}

module.exports = { latestIngest, recordDocument, recordBatch, unchanged };
