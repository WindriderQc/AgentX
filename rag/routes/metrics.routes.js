/**
 * Metrics Routes — source breakdown, chunk distribution, last-ingest timestamps.
 *
 * GET /metrics — Totals, per-source breakdown, and last ingest info
 */

const express = require('express');
const router = express.Router();
const logger = require('../config/logger');
const RagManifest = require('../models/RagManifest');
const { getRagStore } = require('../src/services/ragStore');
const { sendError } = require('../src/utils/response');

// ── GET /metrics ────────────────────────────────────────

router.get('/metrics', async (req, res) => {
  try {
    const ragStore = getRagStore();

    // A single, complete metadata projection supplies both totals and
    // source counts. Never advertise a partial page as the breakdown.
    let totals = { documents: null, chunks: null };
    let bySource = null;
    try {
      const { documents, total } = await ragStore.listDocuments({}, { metrics: true });
      if (documents.length !== total) throw new Error('Incomplete document inventory');
      const sourceMap = new Map();
      let chunks = 0;
      for (const doc of documents) {
        const src = doc.source || 'unknown';
        if (!sourceMap.has(src)) sourceMap.set(src, { source: src, documents: 0, chunks: 0 });
        const entry = sourceMap.get(src);
        entry.documents++;
        entry.chunks = entry.chunks === null || doc.chunkCount == null ? null : entry.chunks + doc.chunkCount;
        chunks = chunks === null || doc.chunkCount == null ? null : chunks + doc.chunkCount;
      }
      bySource = Array.from(sourceMap.values());
      totals = { documents: total, chunks };
    } catch (err) {
      logger.warn('Metrics: listDocuments() failed', { error: err.message });
    }

    // ── Last ingest timestamp from RagManifest ──
    let lastIngest = null;
    try {
      const manifest = await RagManifest.findOne().sort({ updatedAt: -1 }).lean();
      if (manifest) {
        lastIngest = {
          timestamp: manifest.updatedAt || manifest.generatedAt,
          source: manifest.source
        };
      }
    } catch (err) {
      logger.warn('Metrics: RagManifest query failed', { error: err.message });
    }

    res.json({
      ok: true,
      data: { totals, bySource, lastIngest }
    });
  } catch (err) {
    logger.error('Metrics error:', err);
    sendError(res, 500, 'Metrics retrieval failed', err.message);
  }
});

module.exports = router;
