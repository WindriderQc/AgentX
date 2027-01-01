'use strict';

/**
 * GET /api/nerve-center/config-status
 *
 * Read-only configuration status for the operator: every variable of
 * shared/envCatalog.json per service, with whether it is customized, on its
 * default, or not configured. Unreachable services remain in the local
 * catalog. Values must pass the same projection on both sides.
 */

const express = require('express');
const logger = require('../config/logger');
const { buildCatalogOnlyStatus } = require('../../shared/envStatus');
const { report, safeValue } = require('../../shared/configReport');

const router = express.Router();
const BENCHMARK_TIMEOUT_MS = 3000;

async function benchmarkStatus(fetchImpl = globalThis.fetch) {
  return serviceStatus('benchmark', process.env.BENCHMARK_SERVICE_URL || 'http://localhost:3081', fetchImpl);
}

async function serviceStatus(service, base, fetchImpl = globalThis.fetch) {
  const unavailable = () => buildCatalogOnlyStatus({ service, reason: 'Relevé indisponible ou incompatible' });
  if (!base) return unavailable();
  try {
    const response = await fetchImpl(base.replace(/\/+$/, '') + '/api/config/status',
      { signal: AbortSignal.timeout(BENCHMARK_TIMEOUT_MS), redirect: 'error' });
    if (!response.ok) return unavailable();
    const report = await response.json();
    if (report?.schema !== 'agentx.env-status/v1' || report.service !== service || report.reported !== true ||
        !Array.isArray(report.variables)) return unavailable();
    // Trust only known fields from the local catalog. Older peers can omit keys.
    const result = unavailable();
    const observations = new Map(report.variables.map(v => [v.name, v]));
    result.reported = true;
    delete result.reason;
    for (const item of result.variables) {
      const entry = observations.get(item.name);
      if (!entry || !['off', 'default', 'custom'].includes(entry.state)) continue;
      item.state = entry.state;
      result.summary[item.state]++;
      item.set = entry.set === true;
      item.value = item.set ? safeValue(item, entry.value) : null;
      item.redacted = item.set && item.value === null;
    }
    return result;
  } catch { return unavailable(); }
}

router.use('/settings', require('./nerve-settings'));
router.get('/config-status', require('../surfaces/household/family-device').ownerOnly, async (_req, res) => {
  res.set('Cache-Control', 'private, no-store');
  try {
    const services = [
      report('core'),
      ...await Promise.all([benchmarkStatus(), serviceStatus('rag', process.env.RAG_SERVICE_URL),
        serviceStatus('data', process.env.DATAAPI_BASE_URL)]),
    ];
    res.json({ status: 'success', data: { generatedAt: new Date().toISOString(), services } });
  } catch (err) {
    logger.error('[ConfigStatus] failed', { error: err.message });
    res.status(500).json({ status: 'error', message: 'Configuration status unavailable' });
  }
});

module.exports = router;
module.exports.benchmarkStatus = benchmarkStatus;
module.exports.serviceStatus = serviceStatus;
