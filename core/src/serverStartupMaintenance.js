'use strict';

const logger = require('../config/logger');

async function resumePendingErasures() {
  try { await require('./services/conversations/exchangeReceipts').resumeErasure(); }
  catch { logger.warn('Pending exchange erasure has not completed and remains fenced.'); }
  // Resume only previously requested erasures after an interrupted shutdown.
  try { await require('./services/surfaceConversationService').resumeDeletedSessionCleanup(); }
  catch { logger.warn('Pending attachment erasure remains hidden and will be retried at the next start.'); }
}

async function seedCoreDefaults() {
  // Seed default data
  try {
    const seedDefaultData = require('./helpers/initDb');
    await seedDefaultData();
  } catch (seedErr) {
    logger.warn('Failed to seed default data', { error: seedErr.message });
  }
}

async function syncRegisteredModels() {
  // Sync model registry from Ollama hosts
  try {
    const { syncAllHosts } = require('./services/modelSync/syncOrchestrator');
    const syncResult = await syncAllHosts();
    const syncParts = [];
    if (syncResult.created) syncParts.push(`${syncResult.created} new`);
    if (syncResult.updated) syncParts.push(`${syncResult.updated} updated`);
    if (syncResult.retired) syncParts.push(`${syncResult.retired} retired`);
    if (syncParts.length > 0) {
      console.log(`   ✓ Registry: Synced ${syncParts.join(', ')}`);
    } else {
      console.log(`   ✓ Registry: ${syncResult.unchanged} models up to date`);
    }
  } catch (syncErr) {
    logger.warn('Model registry sync failed (non-fatal)', { error: syncErr.message });
  }
}

module.exports = { resumePendingErasures, seedCoreDefaults, syncRegisteredModels };
