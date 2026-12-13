/**
 * Manifest Routes — folder scan snapshots and cleanup operations.
 *
 * POST   /manifests          — Store a folder scan snapshot
 * GET    /manifests/latest   — Get most recent manifest
 * GET    /deletion-preview   — Compare manifest against indexed documents
 * POST   /cleanup            — Delete stale documents (dry-run by default)
 */

const { createHash } = require('node:crypto');
const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const RagManifest = require('../models/RagManifest');
const { getRagStore } = require('../src/services/ragStore');
const { resetIndexedFiles } = require('../src/services/nasFileIndexState');
const { sendError } = require('../src/utils/response');

const MAX_DELETES_DEFAULT = 100;
const MAX_DELETES_HARD_CAP = 500;

function cleanupConfirmationPhrase(source) {
  return `DELETE STALE DOCUMENTS FROM ${source}`;
}

function requireCleanupConfirmation(req, res, source) {
  const expected = cleanupConfirmationPhrase(source);
  if (req.body?.confirmation === expected) return true;

  res.status(400).json({
    ok: false,
    error: 'CONFIRMATION_REQUIRED',
    detail: 'Type the exact source-bound cleanup phrase before retrying this destructive operation',
    confirmation: { field: 'confirmation', expected }
  });
  return false;
}

// ── POST /manifests ──────────────────────────────────────

router.post('/manifests', async (req, res) => {
  try {
    const { source, root, scanId, files } = req.body;

    if (!source || typeof source !== 'string') {
      return res.status(400).json({ ok: false, error: 'source is required and must be a string' });
    }
    if (!root || typeof root !== 'string') {
      return res.status(400).json({ ok: false, error: 'root is required and must be a string' });
    }
    if (!Array.isArray(files)) {
      return res.status(400).json({ ok: false, error: 'files must be an array' });
    }

    const stats = {
      fileCount: files.length,
      totalBytes: files.reduce((sum, f) => sum + (f.size || 0), 0)
    };

    const manifest = await RagManifest.findOneAndUpdate(
      { source, root },
      { source, root, scanId, files, stats, generatedAt: new Date() },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    res.json({
      ok: true,
      data: { manifestId: manifest._id, source: manifest.source, stats: manifest.stats }
    });
  } catch (err) {
    logger.error('Create manifest error:', err);
    sendError(res, 500, 'Failed to create manifest', err.message);
  }
});

// ── GET /manifests/latest ────────────────────────────────

router.get('/manifests/latest', async (req, res) => {
  try {
    const query = {};
    if (req.query.source) query.source = req.query.source;

    const manifest = await RagManifest.findOne(query).sort({ generatedAt: -1 }).lean();
    res.json({ ok: true, data: manifest || null });
  } catch (err) {
    logger.error('Get latest manifest error:', err);
    sendError(res, 500, 'Failed to get manifest', err.message);
  }
});

// ── Shared helper ────────────────────────────────────────

// A source may have several roots. A manifest id identifies a member of
// this set and must never narrow the comparison to that root alone.
async function computeStaleDocs(source, manifests) {
  const store = getRagStore();
  const revision = store.profileRevision;
  const { documents, total } = await store.listDocuments({ source });
  if (documents.length !== total || documents.some(doc => doc.source !== source)) {
    throw new Error('Incomplete or inconsistent source inventory');
  }
  const paths = new Set();
  const digest = createHash('sha256').update(JSON.stringify([source, revision]));
  const roots = [];
  const ordered = [...manifests].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  for (const manifest of ordered) {
    roots.push(manifest.root);
    digest.update(JSON.stringify([manifest._id, manifest.root, manifest.scanId, manifest.generatedAt, manifest.files]));
    for (const file of manifest.files) paths.add(file.path);
  }
  const stale = documents.filter(doc => !paths.has(doc.documentId));
  for (const doc of documents) {
    digest.update(JSON.stringify([doc.documentId, doc.revision, doc.contentHash, doc.source, doc.chunkCount]));
  }
  return {
    source, roots, manifestFiles: paths.size, indexedDocs: documents.length, stale, fresh: documents.length - stale.length,
    previewToken: digest.digest('hex')
  };
}

router.get('/deletion-preview', async (req, res) => {
  try {
    const { source } = req.query;
    if (source !== undefined && (typeof source !== 'string' || !source.trim())) {
      return res.status(400).json({ ok: false, error: 'Invalid source' });
    }
    const manifests = await RagManifest.find(source ? { source } : {}).lean();
    if (source) {
      const data = manifests.length ? await computeStaleDocs(source, manifests)
        : { source, manifestFiles: 0, indexedDocs: 0, stale: [], fresh: 0 };
      return res.json({ ok: true, data });
    }
    const sources = [];
    let totalStale = 0;
    for (const [label, group] of Map.groupBy(manifests, manifest => manifest.source)) {
      const { manifestFiles, indexedDocs, stale, fresh } = await computeStaleDocs(label, group);
      sources.push({ source: label, manifestFiles, indexedDocs, staleCount: stale.length, freshCount: fresh });
      totalStale += stale.length;
    }
    return res.json({ ok: true, data: { sources, totalStale } });
  } catch (err) {
    logger.error('Deletion preview error:', err);
    sendError(res, 500, 'Failed to compute deletion preview', err.message);
  }
});

// ── POST /cleanup ────────────────────────────────────────

router.post('/cleanup', async (req, res) => {
  try {
    const payload = req.body || {};
    const source = typeof payload.source === 'string' ? payload.source.trim() : '';
    const dryRun = payload.dryRun !== false;
    const manifestId = payload.manifestId || null;
    const maxDeletes = Math.min(
      Math.max(Number(payload.maxDeletes) || MAX_DELETES_DEFAULT, 1),
      MAX_DELETES_HARD_CAP
    );

    if (!source) {
      return res.status(400).json({ ok: false, error: 'source is required and must be a non-empty string' });
    }

    if (!dryRun && !requireCleanupConfirmation(req, res, source)) return;

    const startTime = Date.now();
    if (manifestId && typeof manifestId !== 'string') {
      return res.status(400).json({ ok: false, error: 'Invalid manifest id' });
    }
    const manifests = await RagManifest.find({ source }).lean();
    const manifest = manifestId
      ? manifests.find(row => String(row._id) === manifestId)
      : manifests.sort((a, b) => new Date(b.generatedAt) - new Date(a.generatedAt))[0];
    if (!manifest) {
      if (manifestId || !dryRun) {
        return res.status(404).json({ ok: false, error: 'Manifest not found for this source' });
      }
      return res.json({ ok: true, data: { dryRun, documents: [], staleCount: 0, deleted: [], errors: [],
        stats: { attempted: 0, succeeded: 0, failed: 0 } } });
    }

    const { stale, previewToken, roots } = await computeStaleDocs(source, manifests);
    if (dryRun) {
      return res.json({ ok: true, data: {
        dryRun, manifestId: manifest._id, manifestGeneratedAt: manifest.generatedAt, roots,
        previewToken, staleCount: stale.length, documents: stale, deleted: [], errors: [],
        stats: { attempted: 0, succeeded: 0, failed: 0 }
      } });
    }
    if (payload.previewToken !== previewToken) {
      return res.status(409).json({ ok: false, error: 'STALE_CLEANUP_PREVIEW',
        detail: 'Review a fresh preview for this source before confirming cleanup.' });
    }

    // Safety cap — prevent accidental mass deletion in non-dryRun mode
    if (stale.length > maxDeletes) {
      return res.status(400).json({
        ok: false,
        error: `Stale count (${stale.length}) exceeds maxDeletes (${maxDeletes}). Increase maxDeletes or run in batches.`
      });
    }

    // Per-document deletion with error handling
    const ragStore = getRagStore();
    const deleted = [];
    const errors = [];

    for (const doc of stale) {
      try {
        const removed = await ragStore.deleteDocument(doc.documentId, { expectedRevision: doc.revision ?? null, source });
        if (!removed) throw new Error('Document changed after the preview');
        deleted.push(doc.documentId);
      } catch (err) {
        errors.push({ documentId: doc.documentId, error: err.message });
      }
    }

    const filesReset = await resetIndexedFiles(deleted);
    const elapsed = Date.now() - startTime;

    res.json({
      ok: true,
      data: {
        dryRun: false,
        manifestId: manifest._id,
        manifestGeneratedAt: manifest.generatedAt,
        deleted,
        errors,
        filesReset,
        stats: {
          attempted: stale.length,
          succeeded: deleted.length,
          failed: errors.length,
          elapsedMs: elapsed
        }
      }
    });
  } catch (err) {
    logger.error('Cleanup error:', err);
    sendError(res, 500, 'Cleanup failed', err.message);
  }
});

module.exports = router;
