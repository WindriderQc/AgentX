'use strict';

const { openClawRetired } = require('../../src/services/openClawRetirement');
const { getHermesProfileEvidence } = require('./agent-ops/native-supervision');
const { buildAgentOpsProjection } = require('./agent-ops/projection');
const { createProductReads } = require('./agent-ops/product-reads');
const { buildPipelineProjection } = require('./agent-ops/pipeline-projection');
const { getHermesStatusEvidence } = require('./operations');
const {
  collectOpenClawCronEvidence,
  getOpenClawRuntimeEvidence
} = require('./openclaw/runtimeEvidence');

function cachedProvider(provider, ttlMs) {
  let cache = null;
  let expiresAt = 0;
  let inFlight = null;
  let generation = 0;
  return async function read(options = {}) {
    if (!options.refresh && cache && Date.now() < expiresAt) return cache;
    if (!options.refresh && inFlight) return inFlight;
    const currentGeneration = ++generation;
    let pending;
    pending = provider(options)
      .then((value) => {
        if (currentGeneration === generation) {
          cache = value;
          expiresAt = Date.now() + ttlMs;
        }
        return value;
      })
      .finally(() => { if (inFlight === pending) inFlight = null; });
    inFlight = pending;
    return pending;
  };
}

function openClawStatusProjection(evidence = {}) {
  const status = evidence.status || {};
  return {
    status: status.online ? 'online' : 'offline',
    authority: evidence.authority,
    source: evidence.source,
    runtimeVersion: status.runtimeVersion,
    gateway: status.gateway,
    gatewayService: status.gatewayService,
    agents: status.agents,
    sessions: status.sessions?.count || 0,
    timestamp: evidence.generatedAt,
    controlUi: null
  };
}

function openClawCronProjection(evidence = {}) {
  return {
    data: Array.isArray(evidence.cron?.jobs) ? evidence.cron.jobs : [],
    count: Math.max(0, Number(evidence.cron?.count) || 0),
    authority: evidence.authority || 'official-openclaw-cli'
  };
}

function createAioOpsEvidenceService(options = {}) {
  const agentOpsBuilder = options.agentOpsBuilder || buildAgentOpsProjection;
  const retired = openClawRetired(options.env);
  const retiredEvidence = async () => ({ retired: true, unavailable: true, authority: 'agentx-operations' });
  const openClawProvider = retired ? retiredEvidence : options.openClawProvider || getOpenClawRuntimeEvidence;
  const cronProvider = retired ? retiredEvidence : options.cronProvider || collectOpenClawCronEvidence;
  const profileProvider = cachedProvider(options.hermesProfileProvider || (() => getHermesProfileEvidence({ env: options.env })),
    options.hermesTtlMs || 15_000);
  const hermesProvider = cachedProvider(options.hermesProvider || getHermesStatusEvidence, options.hermesTtlMs || 15_000);
  const cronTtlMs = options.cronTtlMs || 15_000;
  const activeCronProvider = cachedProvider(
    (readOptions) => cronProvider({ ...readOptions, includeDisabledCron: false }),
    cronTtlMs
  );
  const disabledCronProvider = cachedProvider(
    (readOptions) => cronProvider({ ...readOptions, includeDisabledCron: true }),
    cronTtlMs
  );
  const productBaseUrl = String(options.productBaseUrl || `http://127.0.0.1:${process.env.PORT || 3080}`).replace(/\/+$/, '');
  const explicitTransport = 'productBaseUrl' in options || 'productFetch' in options;
  const productFetch = options.productFetch || createProductReads({ baseUrl: productBaseUrl, options,
    nativeReads: explicitTransport ? null : options.productReads });

  async function projectionFetch(route) {
    if (route !== '/api/hermes/status') return productFetch(route);
    const startedAt = Date.now();
    try {
      return {
        ok: true,
        statusCode: 200,
        body: await hermesProvider(),
        durationMs: Date.now() - startedAt,
        error: null
      };
    } catch (error) {
      return {
        ok: false,
        statusCode: error.status || 502,
        body: { ok: false, error: error.message },
        durationMs: Date.now() - startedAt,
        error: error.message
      };
    }
  }

  const agentOpsProvider = cachedProvider(
    (readOptions) => agentOpsBuilder({
      env: options.env,
      operationsSnapshot: options.operationsSnapshot,
      getHermesProfileEvidence: () => profileProvider(readOptions),
      fetchJson: projectionFetch,
      getOpenClawRuntimeEvidence: openClawProvider
    }),
    options.agentOpsTtlMs || 15_000
  );
  const pipelineProvider = cachedProvider(
    () => buildPipelineProjection({ fetchJson: productFetch }), options.pipelineTtlMs || 5_000
  );

  return Object.freeze({
    contractVersion: 1,
    getAgentOpsProjection: agentOpsProvider,
    getEcosystemProjection(readOptions = {}) {
      return (readOptions.mode === 'pipeline' ? pipelineProvider : agentOpsProvider)(readOptions);
    },
    getHermesStatusEvidence: hermesProvider,
    getHermesProfileEvidence: profileProvider,
    getOpenClawRuntimeEvidence: openClawProvider,
    async getOpenClawCronEvidence({ includeDisabled = false, refresh = false } = {}) {
      return (includeDisabled ? disabledCronProvider : activeCronProvider)({ refresh });
    },
    async getOpenClawStatusProjection(options = {}) {
      if (retired) return retiredEvidence();
      return openClawStatusProjection(await openClawProvider(options));
    },
    async getOpenClawCronProjection(options = {}) {
      if (retired) return retiredEvidence();
      const provider = options.includeDisabled === true ? disabledCronProvider : activeCronProvider;
      return openClawCronProjection(await provider({ refresh: options.refresh === true }));
    }
  });
}

module.exports = {
  cachedProvider,
  createAioOpsEvidenceService,
  openClawCronProjection,
  openClawStatusProjection
};
