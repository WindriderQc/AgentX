/**
 * RAG API Routes
 *
 * POST   /ingest               — Ingest a document (text + metadata)
 * POST   /documents            — Alias for /ingest
 * POST   /ingest/batch         — Bulk ingest multiple documents sequentially
 * POST   /ingest-scan          — Start async NAS file scan + ingestion (returns 202 + jobId)
 * GET    /ingest-scan/:jobId   — Poll ingest-scan job progress
 * DELETE /ingest-scan/:jobId   — Cancel a running ingest-scan job
 * GET    /ingestion/policy     — Read the bounded local import policy
 * POST   /search               — Search similar chunks
 * GET    /documents            — List ingested documents
 * DELETE /documents/:id        — Delete a document by ID
 * POST   /cache/clear          — Clear embedding cache
 * GET    /status               — RAG service status + stats (includes cache stats)
 */

const crypto = require('crypto');
const { memoryClassification } = require('../../shared/memoryClassification');
const { memoryFactInput, memoryValidityInput } = require('../../shared/memoryFactMetadata');
const express = require('express');
const mongoose = require('mongoose');
const router = express.Router();
const logger = require('../config/logger');
const { getRagStore } = require('../src/services/ragStore');
const { getEmbeddingsService } = require('../src/services/embeddings');
const { getEmbeddingCache } = require('../src/services/embeddingCache');
const { runIngestScan, getConfiguredRoots, isPathUnderRoot } = require('../src/services/ingestWorker');
const { completeIngestScan } = require('../src/services/ingestScanCompletion');
const jobManager = require('../src/services/ingestJobManager');
const IngestJob = require('../models/IngestJob');
const buddyRagEvents = require('../src/services/buddyRagEvents');
const { buildSignal, serializeSignal } = require('../../shared/signalEvidence');

/**
 * Corpus freshness rule. A corpus whose last successful ingest is older than
 * this is reported `stale`; with no recorded ingest it is `unknown`, never
 * assumed fresh. Override with RAG_CORPUS_STALE_AFTER_MS.
 */
const RAG_CORPUS_STALE_AFTER_MS = (() => {
  const configured = Number(process.env.RAG_CORPUS_STALE_AFTER_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : 7 * 24 * 60 * 60 * 1000;
})();
const {
  getPublicIngestionPolicy,
  loadIngestionPolicy
} = require('../../shared/ingestionPolicy');

const { sendError } = require('../src/utils/response');
const { classifyRagAvailabilityError } = require('../src/utils/ragAvailability');
const { handleSearch } = require('./ragSearch');
const { resetIndexedFiles, excludeIndexedFiles } = require('../src/services/nasFileIndexState');
const { sanitizePublicProjection } = require('../src/utils/publicProjection');

// ── Helpers ──────────────────────────────────────────────

function requireDocumentDeleteConfirmation(req, res, documentId) {
  const expected = `DELETE ${documentId}`;
  if (req.body?.confirmation === expected) return true;

  res.status(400).json({
    ok: false,
    error: 'CONFIRMATION_REQUIRED',
    detail: 'Type the exact document deletion phrase before retrying this destructive operation',
    confirmation: { field: 'confirmation', expected }
  });
  return false;
}

// ── POST /ingest (alias: POST /documents) ────────────────

const MAX_TEXT_LENGTH = 2_000_000; // ~2MB
const CHUNK_SIZE_MIN = 50;
const CHUNK_SIZE_MAX = 10_000;

function validateIngestDocument(document) {
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    return { error: 'must be a document object' };
  }
  const { text, source, tags, chunkSize, chunkOverlap, documentId } = document;
  if (!text || typeof text !== 'string' || text.trim().length === 0) {
    return { error: 'text is required and must be a non-empty string' };
  }
  if (text.length > MAX_TEXT_LENGTH) {
    return { error: `text exceeds maximum length of ${MAX_TEXT_LENGTH} characters` };
  }
  if (source != null && typeof source !== 'string') {
    return { error: 'source must be a string' };
  }
  let classification, fact, validity;
  try {
    classification = memoryClassification(document);
    fact = memoryFactInput(document);
    validity = memoryValidityInput(document);
  } catch (error) {
    return { error: error.message };
  }
  if (tags !== undefined && tags !== null) {
    if (!Array.isArray(tags)) {
      return { error: 'tags must be an array' };
    }
    if (!tags.every((t) => typeof t === 'string')) {
      return { error: 'tags must be an array of strings' };
    }
  }

  // Validate chunkSize
  const resolvedChunkSize = chunkSize !== undefined ? chunkSize : 500;
  if (!Number.isInteger(resolvedChunkSize) || resolvedChunkSize < CHUNK_SIZE_MIN || resolvedChunkSize > CHUNK_SIZE_MAX) {
    return { error: `chunkSize must be an integer between ${CHUNK_SIZE_MIN} and ${CHUNK_SIZE_MAX}` };
  }

  // Validate chunkOverlap
  const resolvedChunkOverlap = chunkOverlap !== undefined ? chunkOverlap : 50;
  if (!Number.isInteger(resolvedChunkOverlap) || resolvedChunkOverlap < 0 || resolvedChunkOverlap > resolvedChunkSize / 2) {
    return { error: `chunkOverlap must be an integer between 0 and ${Math.floor(resolvedChunkSize / 2)}` };
  }

  return { metadata: {
    ...classification,
    ...fact,
    ...validity,
    source: source || 'api', tags: tags || [], documentId,
    chunkSize: resolvedChunkSize, chunkOverlap: resolvedChunkOverlap
  } };
}

async function handleIngest(req, res) {
  try {
    const { error, metadata } = validateIngestDocument(req.body);
    if (error) return res.status(400).json({ ok: false, error });
    const { text, source, tags } = req.body;

    const ragStore = getRagStore();
    const startTime = Date.now();
    // Fire-and-forget Buddy surface event (intent:watching, surfaceScope:rag).
    buddyRagEvents.ingestStart(`RAG ingest started: ${source || 'api'}`);
    const result = await ragStore.upsertDocumentWithChunks(text, metadata);
    const totalTimeMs = Date.now() - startTime;

    // Fire-and-forget Buddy surface event (intent:suggesting, surfaceScope:rag).
    buddyRagEvents.ingestDone(`RAG ingest done: ${result.chunkCount || 0} chunks from ${source || 'api'}`);

    // Fire-and-forget telemetry write
    IngestJob.create({
      jobId: crypto.randomUUID(),
      source: source || 'api',
      documentId: result.documentId,
      status: 'success',
      chunksCreated: result.chunkCount || 0,
      totalTimeMs,
      tags: tags || [],
      textLength: text.length
    }).catch((telErr) => logger.warn('Telemetry write failed:', telErr.message));

    res.json({ ok: true, data: result });
  } catch (err) {
    // Fire-and-forget Buddy surface event (intent:warning, surfaceScope:rag).
    buddyRagEvents.ingestFailed(`RAG ingest failed: ${(err.message || 'unknown').slice(0, 120)}`);

    // Fire-and-forget telemetry for failures
    const { text: bodyText, source: bodySrc, tags: bodyTags } = req.body || {};
    IngestJob.create({
      jobId: crypto.randomUUID(),
      source: bodySrc || 'api',
      status: 'failed',
      error: (err.message || '').slice(0, 500),
      tags: Array.isArray(bodyTags) ? bodyTags : [],
      textLength: typeof bodyText === 'string' ? bodyText.length : 0,
      totalTimeMs: 0
    }).catch((telErr) => logger.warn('Telemetry write failed:', telErr.message));

    const classified = classifyRagAvailabilityError(err);
    if (classified) {
      logger.warn(`Ingest blocked: ${classified.code} — ${err.message}`);
      return sendError(res, classified.status, classified.code, classified.detail, classified.meta);
    }
    logger.error('Ingest error:', err);
    if (['MEMORY_CLASSIFICATION_CONFLICT', 'MEMORY_FACT_METADATA_CONFLICT', 'RAG_DOCUMENT_CHANGED'].includes(err.code)) {
      return sendError(res, 409, err.code, err.message);
    }
    sendError(res, 500, 'Ingest failed', err.message);
  }
}

router.post('/ingest', handleIngest);
router.post('/documents', handleIngest);

// ── POST /ingest/batch — Bulk multi-document ingest ─────

const BATCH_MAX_DOCS = Math.min(Math.max(Number(process.env.BATCH_MAX_DOCS) || 50, 1), 500);

router.post('/ingest/batch', async (req, res) => {
  try {
    const { documents } = req.body || {};

    // ── Validate batch envelope ──
    if (!Array.isArray(documents)) {
      return res.status(400).json({ ok: false, error: 'documents must be an array' });
    }
    if (documents.length === 0) {
      return res.status(400).json({ ok: false, error: 'documents array must not be empty' });
    }
    if (documents.length > BATCH_MAX_DOCS) {
      return res.status(400).json({ ok: false, error: `Batch exceeds maximum of ${BATCH_MAX_DOCS} documents` });
    }

    // ── Validate each document before processing any ──
    const inputs = documents.map(validateIngestDocument);
    for (const [index, input] of inputs.entries()) {
      if (input.error) {
        return res.status(400).json({ ok: false, error: `documents[${index}].${input.error}` });
      }
    }

    // ── Process sequentially (GPU is the bottleneck) ──
    const ragStore = getRagStore();
    const results = [];
    let succeeded = 0;
    let failed = 0;

    for (const [index, doc] of documents.entries()) {
      try {
        const result = await ragStore.upsertDocumentWithChunks(doc.text, inputs[index].metadata);
        results.push({
          index,
          documentId: result.documentId,
          status: result.unchanged ? 'unchanged' : 'ok',
          chunkCount: result.chunkCount,
          ...(result.unchanged ? { unchanged: true } : {}),
          ...(result.deduplicated ? {
            deduplicated: true,
            requestedDocumentId: result.requestedDocumentId
          } : {})
        });
        succeeded++;
      } catch (err) {
        // Abort early on availability errors from the first document
        if (index === 0) {
          const classified = classifyRagAvailabilityError(err);
          if (classified?.status === 503) {
            logger.warn(`Batch ingest aborted: ${classified.code} — ${err.message}`);
            return res.status(classified.status).json({
              ok: false, error: classified.code,
              data: {
                total: documents.length, succeeded: 0, failed: 1,
                notAttempted: documents.length - 1,
                results: documents.map((_, documentIndex) => ({
                  index: documentIndex,
                  status: documentIndex === 0 ? 'error' : 'not_attempted',
                  code: classified.code,
                  ...(documentIndex === 0 ? { error: err.message } : { reason: 'batch_aborted' })
                }))
              }
            });
          }
        }
        results.push({ index, status: 'error', error: err.message,
          ...(err.code && { code: err.code }), ...(err.statusCode && { statusCode: err.statusCode }) });
        failed++;
      }
    }

    res.json({
      ok: true,
      data: { total: documents.length, succeeded, failed, results }
    });
  } catch (err) {
    logger.error('Batch ingest error:', err);
    sendError(res, 500, 'Batch ingest failed', err.message);
  }
});

// ── POST /ingest-scan — Start async scan job ───────────

router.post('/ingest-scan', async (req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return sendError(res, 503, 'MONGODB_UNAVAILABLE', 'MongoDB must be connected before running ingest scan');
    }

    const { limit, roots } = req.body || {};
    const allowedRoots = getConfiguredRoots();

    if (roots !== undefined && (!Array.isArray(roots) || roots.length === 0)) {
      return sendError(res, 400, 'INVALID_ROOTS', 'roots must be a non-empty array when provided');
    }
    if (Array.isArray(roots)) {
      const invalid = roots.filter((r) => !allowedRoots.some((allowed) => isPathUnderRoot(r, allowed)));
      if (invalid.length) {
        return sendError(res, 400, 'INVALID_ROOTS', `Roots not under configured paths: ${invalid.join(', ')}`);
      }
    }

    // Reject if a scan is already running
    if (jobManager.isRunning()) {
      return res.status(409).json({ ok: false, error: 'SCAN_ALREADY_RUNNING', data: { activeJobId: jobManager.getActiveJobId() } });
    }

    const scanParams = {
      limit: Math.min(Number(limit) || 5000, 5000),
      roots: Array.isArray(roots) ? roots : undefined
    };

    const created = jobManager.createJob(scanParams);
    if (!created) {
      // Race condition — another request snuck in
      return sendError(res, 409, 'SCAN_ALREADY_RUNNING', 'A scan is already in progress');
    }

    const { jobId } = created;

    // Fire-and-forget: run scan in background
    runIngestScan({
      ...scanParams,
      onProgress: (progress) => jobManager.updateProgress(jobId, progress),
      isCancelled: () => {
        const job = jobManager.getJob(jobId);
        return job && job.status === 'cancelled';
      }
    })
      .then((summary) => completeIngestScan(jobId, summary))
      .catch((err) => {
        logger.error('Ingest scan background error:', err);
        jobManager.failJob(jobId, err.message);
      });

    res.status(202).json({
      ok: true,
      data: { jobId, status: 'running' }
    });
  } catch (err) {
    logger.error('Ingest scan error:', err);
    sendError(res, 500, 'Ingest scan failed', err.message);
  }
});

// ── GET /ingest-scan/:jobId — Poll job progress ────────

router.get('/ingest-scan/:jobId', (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: 'Job not found' });
  }

  const response = {
    jobId: job.jobId,
    status: job.status,
    progress: job.progress,
    startedAt: job.startedAt,
    completedAt: job.completedAt
  };

  // Include summary counts when completed
  if (job.summary) {
    response.summary = job.summary;
  }
  if (job.error) {
    response.error = job.error;
  }

  res.json({ ok: true, data: response });
});

// ── DELETE /ingest-scan/:jobId — Cancel a running scan ──

router.delete('/ingest-scan/:jobId', (req, res) => {
  const job = jobManager.getJob(req.params.jobId);
  if (!job) {
    return res.status(404).json({ ok: false, error: 'Job not found' });
  }

  if (job.status !== 'running') {
    return sendError(res, 400, 'JOB_NOT_RUNNING', `Job is ${job.status}, cannot cancel`);
  }

  jobManager.cancelJob(req.params.jobId);
  res.json({ ok: true, data: { jobId: job.jobId, status: 'cancelled' } });
});

// ── Read-only local ingestion contract ──────────────────

router.get('/ingestion/policy', (_req, res) => {
  res.json({ ok: true, data: getPublicIngestionPolicy(loadIngestionPolicy()) });
});

// ── POST /search ─────────────────────────────────────────

router.post('/search', handleSearch);

// ── GET /documents ───────────────────────────────────────

const DOCS_LIMIT_DEFAULT = 50;
const DOCS_LIMIT_MAX = 200;

router.get('/documents', async (req, res) => {
  try {
    const filters = {};
    if (req.query.source) filters.source = String(req.query.source);
    // "tag1, tag2" as typed: trim each tag and drop empty ones, or none would match.
    if (req.query.tags) {
      const tags = String(req.query.tags).split(',').map((tag) => tag.trim()).filter(Boolean);
      if (tags.length) filters.tags = tags;
    }

    // Parse and clamp pagination params
    let limit = req.query.limit !== undefined ? Math.floor(Number(req.query.limit)) : DOCS_LIMIT_DEFAULT;
    if (!Number.isFinite(limit) || limit < 1) limit = DOCS_LIMIT_DEFAULT;
    if (limit > DOCS_LIMIT_MAX) limit = DOCS_LIMIT_MAX;

    let offset = req.query.offset !== undefined ? Math.floor(Number(req.query.offset)) : 0;
    if (!Number.isFinite(offset) || offset < 0) offset = 0;

    const ragStore = getRagStore();
    const pagination = { limit, offset, ...(req.query.cursor ? { cursor: req.query.cursor } : {}) };
    const { documents, total, sources, nextCursor } = await ragStore.listDocuments(filters, pagination);
    res.json({ ok: true, data: { documents, total, limit, offset, nextCursor, ...(Array.isArray(sources) ? { sources } : {}) } });
  } catch (err) {
    if (err.code === 'INVALID_DOCUMENT_CURSOR') return sendError(res, 400, err.code, err.message);
    logger.error('List documents error:', err);
    sendError(res, 500, 'Failed to list documents', err.message);
  }
});

// ── DELETE /documents/:documentId ────────────────────────

router.delete('/documents/:documentId', async (req, res) => {
  try {
    const { documentId } = req.params;

    if (!requireDocumentDeleteConfirmation(req, res, documentId)) return;

    const ragStore = getRagStore();
    // Qdrant deletes by filter succeed for unknown ids; check existence first.
    if (!(await ragStore.getDocument(documentId))) {
      return res.status(404).json({ ok: false, error: 'Document not found' });
    }
    await ragStore.deleteDocument(documentId);
    // exclude=true keeps the scanned file out of later scans instead of re-ingesting it.
    if (req.body?.exclude === true) {
      return res.json({ ok: true, data: { documentId, filesExcluded: await excludeIndexedFiles([documentId]) } });
    }
    const filesReset = await resetIndexedFiles([documentId]);
    res.json({ ok: true, data: { documentId, filesReset } });
  } catch (err) {
    logger.error('Delete document error:', err);
    sendError(res, 500, 'Failed to delete document', err.message);
  }
});

// ── POST /cache/clear ───────────────────────────────────

router.post('/cache/clear', (req, res) => {
  try {
    const cache = getEmbeddingCache();
    cache.clear();
    res.json({ ok: true, data: { cleared: true } });
  } catch (err) {
    logger.error('Cache clear error:', err);
    res.status(500).json({ ok: false, error: 'Failed to clear cache' });
  }
});

// ── GET /status + POST /status/refresh ───────────────────

async function handleStatus(req, res) {
  const refreshRequested = req.method === 'POST';
  try {
    const ragStore = getRagStore();

    // Gather existing stats (preserves all existing fields)
    let stats = {};
    try {
      stats = await ragStore.getStats();
    } catch (err) {
      logger.warn('Status: ragStore.getStats() failed', { error: err.message });
    }

    // ── Per-dependency health matrix ──
    const dependencies = {};

    // MongoDB
    try {
      const readyState = mongoose.connection.readyState;
      dependencies.mongodb = { healthy: readyState === 1, readyState };
    } catch (err) {
      dependencies.mongodb = { healthy: false, error: err.message };
    }

    // Embedding provider
    try {
      const embSvc = getEmbeddingsService();
      const embStatus = typeof embSvc.getStatusInfo === 'function'
        ? embSvc.getStatusInfo()
        : { provider: embSvc.providerName, model: embSvc.model };
      if (refreshRequested && typeof embSvc.refreshConnectionStatus === 'function') {
        await embSvc.refreshConnectionStatus({ source: 'operator-refresh' });
      }
      const cachedEmbedding = typeof embSvc.getCachedConnectionStatus === 'function'
        ? embSvc.getCachedConnectionStatus()
        : null;

      if (cachedEmbedding) {
        dependencies.embedding = {
          healthy: cachedEmbedding.healthy === true,
          ...embStatus,
          // `active` means we hold a real observation (a startup probe, an
          // explicit refresh, or a genuine embed call), as opposed to the
          // `unknown` below where nothing has been collected yet.
          evidence: 'active',
          evidenceSource: cachedEmbedding.source || 'unspecified',
          checkedAt: cachedEmbedding.checkedAt,
          ...(cachedEmbedding.startupVerifiedAt
            ? { startupVerifiedAt: cachedEmbedding.startupVerifiedAt }
            : {}),
          ...(cachedEmbedding.stale ? { stale: true } : {}),
          ...(cachedEmbedding.healthy === true ? {} : { error: 'Embedding connection test failed' })
        };
      } else {
        dependencies.embedding = {
          healthy: false,
          ...embStatus,
          evidence: 'unknown',
          error: 'No embedding connection evidence has been collected.'
        };
      }
    } catch (err) {
      const embSvc = (() => { try { return getEmbeddingsService(); } catch { return null; } })();
      const embStatus = embSvc && typeof embSvc.getStatusInfo === 'function'
        ? embSvc.getStatusInfo()
        : { provider: embSvc?.providerName || 'unknown', model: embSvc?.model || 'unknown' };
      dependencies.embedding = {
        healthy: false,
        ...embStatus,
        error: err.message
      };
    }

    // Qdrant / vector store (already in stats.vectorStore from getStats)
    try {
      if (stats.vectorStore) {
        dependencies.qdrant = {
          healthy: stats.vectorStore.healthy === true,
          url: stats.vectorStore.url || undefined
        };
      } else {
        // Fall back to direct health check
        const health = await ragStore.vectorStore.healthCheck();
        dependencies.qdrant = { healthy: health.healthy === true, url: health.url || undefined };
      }
    } catch (err) {
      dependencies.qdrant = { healthy: false, error: err.message };
    }

    const serviceReady = dependencies.mongodb?.healthy === true
      && dependencies.qdrant?.healthy === true;
    const queryReady = serviceReady && dependencies.embedding?.healthy === true;
    const status = queryReady ? 'green' : (serviceReady ? 'degraded' : 'red');

    // Fire-and-forget Buddy corpus-readiness surface event (surfaceScope:rag).
    // Ready = all deps healthy AND a non-empty corpus → intent:suggesting.
    // A missing count is not evidence of an empty or ready corpus.
    const documentCount = Number.isFinite(stats.documentCount) && stats.documentCount >= 0 ? stats.documentCount : null;
    const chunkCount = Number.isFinite(stats.chunkCount) && stats.chunkCount >= 0 ? stats.chunkCount : null;
    if (refreshRequested) {
      if (queryReady && documentCount > 0) {
        buddyRagEvents.indexReady(`RAG index ready: ${documentCount} documents`);
      } else if (!queryReady) {
        buddyRagEvents.corpusNotReady('RAG corpus not ready: a dependency is unavailable');
      } else if (documentCount === 0) {
        buddyRagEvents.corpusNotReady('RAG corpus not ready: no documents ingested yet');
      }
    }

    // Embedding cache stats
    const cache = getEmbeddingCache();
    const cacheStats = cache.getStats();

    // Corpus freshness is a separate fact from readiness: a ready service
    // may serve a stale corpus, and a corpus with no recorded ingest has an
    // unknown age, never a fresh one.
    const freshness = await corpusFreshness(documentCount);

    res.json({
      ok: true,
      data: {
        ...sanitizePublicProjection(stats),
        documentCount,
        chunkCount,
        // Vector-store adapters may expose their own green status in stats.
        // Capability status must instead follow end-to-end query readiness.
        status,
        cache: cacheStats,
        dependencies: sanitizePublicProjection(dependencies),
        // Compatibility: `healthy` has historically meant full query
        // readiness on this capability endpoint, not mere HTTP liveness.
        healthy: queryReady,
        serviceReady,
        queryReady,
        freshness,
        observedAt: new Date().toISOString()
      }
    });
  } catch (err) {
    logger.error('Status error:', err);
    sendError(res, 500, 'Status check failed', err.message);
  }
}

/**
 * Freshness under the Signal Evidence Contract, from recorded ingest jobs.
 * `state` is `fresh`, `stale` or `unknown`; the TTL travels with the answer
 * so every surface renders the same rule.
 */
async function corpusFreshness(documentCount) {
  let lastIngest = null;
  let historyError = null;
  if (mongoose.connection.readyState !== 1) {
    // Never wait on the mongoose command buffer: without a connection the
    // history is unavailable now, and the status endpoint must stay fast.
    historyError = 'mongodb_not_connected';
  } else {
    try {
      lastIngest = await IngestJob.findOne({ status: 'success' })
        .sort({ createdAt: -1 })
        .select('createdAt source')
        .lean();
    } catch (err) {
      historyError = err.message;
    }
  }
  const lastIngestAt = lastIngest?.createdAt ? new Date(lastIngest.createdAt).toISOString() : null;
  const reason = historyError
    ? 'ingest_history_unavailable'
    : lastIngestAt
      ? null
      : (documentCount > 0 ? 'ingest_history_predates_telemetry' : 'no_ingest_recorded');
  const signal = buildSignal({
    id: 'rag.corpus.last_ingest',
    kind: 'measure',
    basis: 'census',
    state: historyError ? 'unavailable' : (lastIngestAt ? 'observed' : 'missing'),
    value: lastIngestAt ? 1 : null,
    sample: { n: lastIngestAt ? 1 : 0 },
    source: 'ingestjobs',
    observedAt: lastIngestAt,
    ttlMs: RAG_CORPUS_STALE_AFTER_MS,
    reason,
    detail: lastIngestAt
      ? null
      : (historyError ? 'Ingest history could not be read.' : (documentCount > 0
        ? 'Documents exist but no ingest job was recorded for them, so their age is unknown.'
        : 'No successful ingest has been recorded.'))
  });
  return {
    state: signal.freshness.state,
    lastIngestAt,
    lastIngestSource: lastIngest?.source || null,
    ttlMs: RAG_CORPUS_STALE_AFTER_MS,
    ageMs: signal.freshness.ageMs,
    source: 'ingestjobs',
    reason,
    signal: serializeSignal(signal)
  };
}

// GET is observational and never starts embedding inference or emits readiness
// events. The same-origin/operator-protected POST owns active refresh work.
router.get('/status', handleStatus);
router.post('/status/refresh', handleStatus);

module.exports = router;
module.exports.corpusFreshness = corpusFreshness;
module.exports.RAG_CORPUS_STALE_AFTER_MS = RAG_CORPUS_STALE_AFTER_MS;
