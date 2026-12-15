'use strict';
/**
 * Voice responsiveness per leaderboard entry.
 *
 * Leaderboard rows are keyed by model and Ollama host URL; the Profiler's voice
 * probe lives on the current performance profile of that exact model on that
 * host. Only current, authoritative profiles count: a stale or invalidated
 * profile measured another runtime.
 */

const ModelPerformanceProfile = require('../../../models/ModelPerformanceProfile');

const normalizeModel = value => String(value || '').trim().replace(/:latest$/i, '').toLowerCase();
const normalizeHost = value => String(value || '').trim().replace(/\/+$/, '').toLowerCase();
const voiceKey = (model, host) => `${normalizeModel(model)}@@${normalizeHost(host)}`;

/** @returns {Promise<Map<string, object>>} keyed by voiceKey(model, hostUrl) */
async function voiceByEntry() {
  const profiles = await ModelPerformanceProfile.find({
    active: true,
    stale: { $ne: true },
    authorityState: { $nin: ['pending_reconciliation', 'authority_invalidated'] },
    'profile.voiceProbe.summary': { $exists: true }
  }, { modelName: 1, 'artifact.hostUrl': 1, 'profile.voiceProbe': 1, updatedAt: 1 })
    .sort({ updatedAt: -1 })
    .lean();
  const byEntry = new Map();
  for (const doc of profiles) {
    const key = voiceKey(doc.modelName, doc.artifact?.hostUrl);
    if (byEntry.has(key)) continue; // newest first
    const probe = doc.profile.voiceProbe;
    byEntry.set(key, {
      ...probe.summary,
      sizes: (probe.sizes || []).map(size => ({
        promptTokens: size.targetPromptTokens,
        status: size.status,
        warmTtftMs: size.warmTtftMs ?? null,
        coldTtftMs: size.coldTtftMs ?? null,
        decodeTokensPerSec: size.decodeTokensPerSec ?? null,
        cacheHit: size.cacheHit ?? null,
        fluent: size.fluent ?? null
      })),
      measuredAt: probe.measuredAt || doc.updatedAt || null
    });
  }
  return byEntry;
}

module.exports = { voiceByEntry, voiceKey };
