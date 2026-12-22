/**
 * Benchmark Service Client
 *
 * HTTP client for cross-service calls to agentx-benchmark (port 3081).
 *
 * Features:
 *   - TTL-based in-memory cache (default 5 min) for recommendations
 *   - Graceful degradation when benchmark is offline (stale cache or []).
 *   - Singleton via getBenchmarkServiceClient()
 *
 * Fetch plumbing (URL building, timeout, error handling) is delegated to
 * `helpers/crossServiceClient`.
 */

const logger = require('../../config/logger');
const {
  CrossServiceClientError,
  requestJson: coreRequestJson
} = require('../helpers/crossServiceClient');

const DEFAULT_BENCHMARK_URL = 'http://localhost:3081';
const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const FETCH_TIMEOUT_MS = 5000;       // 5 s per request

class BenchmarkServiceClientError extends CrossServiceClientError {
  constructor(message, { status = 500, code = 'BENCHMARK_SERVICE_ERROR', body = null, cause = null } = {}) {
    super(message, { service: 'benchmark', status, code, body, cause });
    this.name = 'BenchmarkServiceClientError';
  }
}

function getBaseUrl() {
  return process.env.BENCHMARK_SERVICE_URL || DEFAULT_BENCHMARK_URL;
}

class BenchmarkServiceClient {
  constructor() {
    // Map<cacheKey, { data, ts }>
    this._cache = new Map();
  }

  async _getEvidence(path, query = {}) {
    return coreRequestJson({
      baseUrl: getBaseUrl(),
      path,
      method: 'GET',
      query,
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_EVIDENCE_ERROR',
      onFailure: ({ status, message, url }) => {
        logger.warn('Benchmark evidence unavailable', { status, url, error: message });
        return null;
      }
    });
  }

  /** Read Benchmark-owned host and model evidence without sharing Mongo schemas. */
  async getInferenceEvidence(modelName, hostUrl, artifact = {}, { toolOnly = false } = {}) {
    if (!modelName || !hostUrl) return null;
    const query = { hostUrl };
    if (artifact.hostId && artifact.digest && artifact.runtimeFingerprint) {
      query.hostId = artifact.hostId;
      query.artifactDigest = artifact.digest;
      query.runtimeFingerprint = artifact.runtimeFingerprint;
      if (toolOnly === true) query.toolOnly = '1';
    }
    const json = await this._getEvidence(
      `/api/profiler/evidence/inference/${encodeURIComponent(modelName)}`,
      query
    );
    return json?.data || null;
  }

  /**
   * Lane capability profile (#832) for one model on one host, built by the
   * Benchmark from evidence for the exact artifact when Core supplies it.
   */
  async getLaneCapability(modelName, { hostUrl, artifactDigest, runtimeFingerprint } = {}) {
    if (!modelName || !hostUrl) return null;
    const query = { hostUrl };
    if (artifactDigest && runtimeFingerprint) Object.assign(query, { artifactDigest, runtimeFingerprint });
    const json = await this._getEvidence(`/api/profiler/evidence/capability/${encodeURIComponent(modelName)}`, query);
    return json?.data?.capability || null;
  }

  /** Prepared proof reads require the executor's exact Core admission/claim. */
  async getPreparedDriverEvidence({ hostId, modelName, requestId, authority }) {
    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: `/api/profiler/hosts/gpu-driver/${encodeURIComponent(hostId)}/qualification-evidence`,
      method: 'POST', body: { modelName, requestId, authority },
      timeoutMs: 30_000, serviceName: 'benchmark', errorCode: 'GPU_DRIVER_PREPARED_EVIDENCE_UNAVAILABLE'
    });
    return json?.data || null;
  }

  /** Resolve a Benchmark-owned host identity for exact-artifact qualification. */
  async getHostProfile(hostUrl) {
    if (!hostUrl) return null;
    const json = await this._getEvidence('/api/profiler/evidence/host', { hostUrl });
    return json?.data?.hostProfile || null;
  }

  /** Fetch the compact readiness roster used by Core's model catalog cache. */
  async getReadinessProfiles() {
    const json = await this._getEvidence('/api/profiler/evidence/readiness');
    return Array.isArray(json?.data?.profiles) ? json.data.profiles : [];
  }

  /** Fetch one exact-artifact context profile owned by Benchmark. */
  async getContextProfile(modelName, { hostUrl, artifactDigest, runtimeFingerprint } = {}) {
    if (!modelName || !hostUrl || !artifactDigest || !runtimeFingerprint) return null;
    const json = await this._getEvidence(
      `/api/profiler/evidence/context/${encodeURIComponent(modelName)}`,
      { hostUrl, artifactDigest, runtimeFingerprint }
    );
    return json?.data?.contextProfile || null;
  }

  /**
   * Fetch recommendations for a prompt category.
   *
   * @param {string}  category    - Required prompt category (coding, reasoning, etc.)
   * @param {Object}  [opts]
   * @param {string}  [opts.host]        - Optional host filter
   * @param {number}  [opts.min_quality] - Optional minimum score
   * @param {boolean} [opts.skipCache]   - Force fresh fetch
   * @returns {Promise<Array>} recommendations array (may be empty)
   */
  async getRecommendationView(category, opts = {}) {
    if (!category) return { category: null, recommendations: [] };

    const cacheKey = `rec:${category}:${opts.host || ''}:${opts.min_quality || ''}`;

    // Serve from cache unless caller opts out
    if (!opts.skipCache) {
      const cached = this._cache.get(cacheKey);
      if (cached && (Date.now() - cached.ts < CACHE_TTL_MS)) {
        return cached.data;
      }
    }

    const query = { category };
    if (opts.host) query.host = opts.host;
    if (opts.min_quality != null) query.min_quality = String(opts.min_quality);

    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: '/api/benchmark/recommend',
      method: 'GET',
      query,
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: ({ reason, status, message, url }) => {
        if (reason === 'non-ok') {
          logger.warn('Benchmark recommend returned error', { status, url });
        } else {
          logger.warn('Benchmark service unreachable', { url, error: message });
        }
        return null;
      }
    });

    if (json === null) {
      const stale = this._cache.get(cacheKey);
      if (!stale) return { category, status: 'unreachable', recommendations: [] };
      return {
        ...stale.data,
        status: 'stale',
        recommendations: (stale.data?.recommendations || []).map((row) => ({
          ...row,
          confidence: 'low',
          evidence_level: 'stale',
          qualified: false
        }))
      };
    }

    const upstreamData = json?.data || {};
    // Benchmark rankings are observations: Core never projects them as a
    // qualified winner, and caps high confidence to low.
    const view = {
      category,
      ...upstreamData,
      recommendations: (upstreamData.recommendations || []).map((row) => ({
        ...row,
        confidence: row.confidence === 'high' ? 'low' : row.confidence,
        evidence_level: row.evidence_level || 'inconclusive',
        qualified: false
      }))
    };

    // Update cache
    this._cache.set(cacheKey, { data: view, ts: Date.now() });

    return view;
  }

  async getRecommendations(category, opts = {}) {
    const view = await this.getRecommendationView(category, opts);
    return view.recommendations || [];
  }

  /**
   * Fetch judge-drift snapshot from benchmark service (judge calibration loop).
   *
   * Returns the raw drift payload produced by benchmark's
   * GET /api/benchmark/drift — overall_status, per-category ρ vs baseline,
   * triggered reasons, thresholds. Degrades gracefully: when benchmark is
   * unreachable or returns non-OK, we return `null` (caller renders a muted
   * "unavailable" cell). No caching — drift is already cheap on the benchmark
   * side and the nerve center polls on a 30 s cadence.
   *
   * @param {Object}  [opts]
   * @param {number}  [opts.perCategory] - Override sample size per category.
   * @returns {Promise<Object|null>} drift payload or null when unreachable.
   */
  async getJudgeDrift(opts = {}) {
    const query = {};
    if (opts.perCategory != null) query.per_category = String(opts.perCategory);

    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: '/api/benchmark/drift',
      method: 'GET',
      query,
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: ({ reason, status, message, url }) => {
        if (reason === 'non-ok') {
          logger.warn('Benchmark drift returned error', { status, url });
        } else {
          logger.warn('Benchmark drift unreachable', { url, error: message });
        }
        return null;
      }
    });

    if (json === null) return null;
    return json?.data || null;
  }

  /**
   * Judge-drift evidence with the failure classified. Unlike getJudgeDrift,
   * it separates "Benchmark could not be reached" from "Benchmark answered
   * but the drift endpoint failed or held no evidence", so a reachable
   * service is never labelled unreachable.
   *
   * @returns {Promise<{unavailable: boolean, reason?: string, httpStatus?: number|null, payload?: Object}>}
   */
  async getJudgeDriftEvidence(opts = {}) {
    const query = {};
    if (opts.perCategory != null) query.per_category = String(opts.perCategory);
    let failure = null;
    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: '/api/benchmark/drift',
      method: 'GET',
      query,
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: (info) => {
        failure = info;
        if (info.reason === 'non-ok') logger.warn('Benchmark drift returned error', { status: info.status, url: info.url });
        else logger.warn('Benchmark drift unreachable', { url: info.url, error: info.message });
        return null;
      }
    });
    if (failure) {
      return {
        unavailable: true,
        reason: failure.reason === 'non-ok' ? 'benchmark-drift-error' : 'benchmark-unreachable',
        // Only a real HTTP answer carries a status; transport failures do not.
        httpStatus: failure.reason === 'non-ok' && Number.isFinite(failure.status) ? failure.status : null
      };
    }
    const payload = json?.data || null;
    if (!payload) return { unavailable: true, reason: 'benchmark-drift-empty', httpStatus: null };
    return { unavailable: false, payload };
  }

  /**
   * Judge readiness (Benchmark's functional judge state: selection,
   * reachability and installed-model availability). A blocked judge is an
   * observation, not a transport failure.
   */
  async getJudgeReadiness() {
    let failure = null;
    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: '/api/benchmark/judge/readiness',
      method: 'GET',
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: (info) => {
        failure = info;
        logger.warn('Benchmark judge readiness unavailable', { status: info.status, url: info.url, error: info.message });
        return null;
      }
    });
    if (failure) {
      return {
        unavailable: true,
        reason: failure.reason === 'non-ok' ? 'benchmark-readiness-error' : 'benchmark-unreachable',
        // Only a real HTTP answer carries a status; transport failures do not.
        httpStatus: failure.reason === 'non-ok' && Number.isFinite(failure.status) ? failure.status : null
      };
    }
    const readiness = json?.data || null;
    if (!readiness || typeof readiness !== 'object') return { unavailable: true, reason: 'benchmark-readiness-empty', httpStatus: null };
    return { unavailable: false, readiness };
  }

  /**
   * Fetch a benchmark batch by id.
   *
   * Used by Core's benchmark-claim reaper to free host claims as soon as
   * Engine Room marks a batch terminal, instead of waiting for duration-based
   * stale-claim expiry.
   *
   * @param {string} batchId
   * @returns {Promise<Object|null>}
   */
  async getBatch(batchId) {
    if (!batchId) return null;

    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: `/api/benchmark/batch/${encodeURIComponent(batchId)}`,
      method: 'GET',
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: ({ reason, status, message, url }) => {
        if (reason === 'non-ok') {
          logger.warn('Benchmark batch lookup returned error', { status, url, batchId });
        } else {
          logger.warn('Benchmark batch lookup unreachable', { url, batchId, error: message });
        }
        return null;
      }
    });

    if (json === null) return null;
    return json?.data || null;
  }

  /**
   * List recent batches, optionally narrowed by an exact Benchmark-owned tag.
   * Returns null when Benchmark is unavailable so Planning can preserve last-good data.
   */
  async getBatches({ limit = 20, status = '', tag = '' } = {}) {
    const query = { limit: Math.max(1, Math.min(Number(limit) || 20, 100)) };
    if (status) query.status = status;
    if (tag) query.tag = tag;

    const json = await coreRequestJson({
      baseUrl: getBaseUrl(),
      path: '/api/benchmark/batches',
      method: 'GET',
      query,
      timeoutMs: FETCH_TIMEOUT_MS,
      serviceName: 'benchmark',
      errorCode: 'BENCHMARK_SERVICE_ERROR',
      onFailure: ({ status: responseStatus, message, url }) => {
        logger.warn('Benchmark batch list unavailable', { status: responseStatus, url, error: message });
        return null;
      }
    });

    if (json === null) return null;
    return json?.data || null;
  }

  /**
   * Get all available categories with their top recommendation.
   * Useful for showing a summary of all categories at once.
   * @returns {Promise<Object>} { category: recommendations[] }
   */
  async getAllCategoryRecommendations() {
    const categories = require('../../../shared/benchmarkCategories').BENCHMARK_CATEGORY_KEYS;
    const result = {};

    const fetches = await Promise.allSettled(
      categories.map(cat => this.getRecommendationView(cat))
    );

    fetches.forEach((res, i) => {
      result[categories[i]] = res.status === 'fulfilled'
        ? res.value
        : { category: categories[i], status: 'unavailable', recommendations: [] };
    });

    return result;
  }

  /** Clear internal cache (useful for testing) */
  clearCache() {
    this._cache.clear();
  }
}

let client = null;
function getBenchmarkServiceClient() {
  if (!client) client = new BenchmarkServiceClient();
  return client;
}

module.exports = {
  BenchmarkServiceClient,
  BenchmarkServiceClientError,
  getBenchmarkServiceClient
};
