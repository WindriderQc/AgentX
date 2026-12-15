'use strict';

// Primary/backup choice for the stateless VoiX routes (transcription, synthesis,
// voice catalog, player script). A powered-off voice host times out instead of
// refusing, so asking it on every request would add the full timeout to each
// turn: a cached /health probe decides instead. Native sessions, the media vault
// and configuration stay on the primary, which owns that state.

const PROBE_PERIOD_MS = 15_000;
const PROBE_TIMEOUT_MS = 1_500;
const STT_PRIMARY_TIMEOUT_MS = 8_000;
const TRANSCRIPTIONS = new Set(['/v1/audio/transcriptions', '/v1/audio/transcriptions/controls']);
const RETRY_STATUSES = new Set([502, 503, 504]);

const cleanBase = (value) => String(value || '').trim().replace(/\/+$/, '');

function createSelector({
  recognitionOnly = false,
  autoRecover = false,
  primaryUrl = () => process.env.VOIX_BASE_URL,
  fallbackUrl = () => process.env.VOIX_FALLBACK_URL,
  fetchImpl = (...args) => fetch(...args),
  now = () => Date.now(),
  periodMs = PROBE_PERIOD_MS,
  probeTimeoutMs = PROBE_TIMEOUT_MS
} = {}) {
  let probe = { base: '', healthy: null, checkedAt: 0, recoveryProbes: 0 };
  let inflight = null, recoveryTimer = null, trialInFlight = false;

  const bases = () => {
    const primary = cleanBase(primaryUrl());
    const fallback = cleanBase(fallbackUrl());
    return { primary, fallback: fallback && fallback !== primary ? fallback : '' };
  };

  const configured = () => Boolean(bases().fallback);

  // Only the instance's dedicated STT selector owns a recovery timer. Re-arm
  // after a result so a slow probe cannot overlap the next one. Activity
  // shares refresh() with this timer and can never start a second probe.
  function scheduleRecovery() {
    if (!autoRecover) return;
    clearTimeout(recoveryTimer);
    recoveryTimer = null;
    const { primary, fallback } = bases();
    if (!primary || !fallback || primary !== probe.base || probe.healthy !== false) return;
    recoveryTimer = setTimeout(() => {
      const current = bases();
      if (current.primary === primary && current.fallback === fallback) refresh(primary).catch(() => {});
    }, periodMs);
    recoveryTimer.unref?.();
  }

  async function runProbe(base) {
    const initial = probe;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), probeTimeoutMs);
    if (autoRecover) timer.unref?.();
    let healthy = false, retryEligible = false;
    try {
      const response = await fetchImpl(`${base}/health`, { signal: controller.signal });
      healthy = response.ok;
      if (recognitionOnly && healthy) {
        // The primary can be reachable while its decoder is unavailable.
        const health = await response.json();
        const recognition = health?.recognition;
        healthy = (recognition?.available ?? (health?.status === 'ok')) === true;
        // A GPU-only decoder keeps available=false until a real decode succeeds.
        // Expired backoff permits a trial, never a declaration of health.
        retryEligible = recognition?.available === false && recognition.degraded === true
          && recognition.cpu_fallback_enabled === false && recognition.retrying === false
          && recognition.retry_after_seconds === 0;
      } else response.body?.cancel?.().catch?.(() => {});
    } catch { healthy = false; } finally { clearTimeout(timer); }
    if (recognitionOnly && initial !== probe) return probe.healthy;
    const recoveryProbes = recognitionOnly && healthy ? initial.recoveryProbes + 1 : 0;
    const trialProbes = retryEligible && !trialInFlight ? (initial.trialProbes || 0) + 1 : 0;
    probe = { base, healthy: recognitionOnly ? recoveryProbes >= 2 : healthy, checkedAt: now(), recoveryProbes, trialProbes };
    scheduleRecovery();
    return probe.healthy;
  }

  function refresh(base) {
    if (!inflight) inflight = runProbe(base).finally(() => { inflight = null; });
    return inflight;
  }

  // Fresh result: use it. Stale result: use it and refresh in the background.
  // No result yet: wait for the probe, itself bounded by probeTimeoutMs.
  async function primaryHealthy() {
    const { primary, fallback } = bases();
    if (!primary || !fallback) return true;
    // Dedicated recognition probes only after a real outage, never delaying an utterance.
    if (recognitionOnly && (probe.base !== primary || probe.healthy !== false)) return true;
    if (probe.base !== primary || probe.healthy === null) return refresh(primary);
    if (now() - probe.checkedAt >= periodMs) refresh(primary).catch(() => {});
    return probe.healthy;
  }

  function markPrimaryDown() {
    const { primary } = bases();
    probe = { base: primary, healthy: false, checkedAt: now(), recoveryProbes: 0 };
    scheduleRecovery();
  }

  async function choose() {
    const { primary, fallback } = bases();
    if (!primary && !fallback) {
      throw Object.assign(new Error('VoiX is not configured for this instance'), { status: 503, code: 'VOIX_NOT_CONFIGURED' });
    }
    if (!primary) return 'fallback';
    return fallback && !(await primaryHealthy()) ? 'fallback' : 'primary';
  }

  async function urlFor(pathname) {
    const upstream = await choose();
    return { url: `${bases()[upstream]}${pathname}`, upstream };
  }

  // attempt(url) performs one request and resolves to a fetch Response. A
  // primary network error or 502/503/504 is retried once on the backup; 4xx
  // answers are the caller's to handle. canRetry() lets a caller veto the
  // retry, e.g. when its browser already disconnected.
  async function send(pathname, attempt, { canRetry = () => true } = {}) {
    let first = await urlFor(pathname);
    const { primary, fallback: backup } = bases();
    const trial = recognitionOnly && first.upstream === 'fallback' && primary && primary === probe.base
      && probe.trialProbes >= 2 && !trialInFlight;
    if (trial) {
      // Only this caller's utterance can try the decoder. Concurrent requests
      // stay on the peer until two normal health observations restore routing.
      trialInFlight = true;
      probe.trialProbes = 0;
      first = { url: primary + pathname, upstream: 'primary' };
    }
    const retryable = first.upstream === 'primary' && Boolean(backup);
    let response;
    try {
      if (recognitionOnly && retryable) {
        response = await attempt(first.url, STT_PRIMARY_TIMEOUT_MS);
        // Recognition is a small JSON reply. Detect a broken transfer before
        // forwarding any bytes. Streaming synthesis never follows this path.
        if (response.ok && response.body) response = new Response(await response.arrayBuffer(), response);
      } else response = await attempt(first.url);
    } catch (error) {
      if (!retryable || !canRetry(error) || (recognitionOnly && error?.name === 'AbortError')) throw error;
      markPrimaryDown();
      return { response: await attempt(`${backup}${pathname}`), upstream: 'fallback' };
    } finally {
      if (trial) trialInFlight = false;
    }
    if (retryable && RETRY_STATUSES.has(response.status) && canRetry(null)) {
      response.body?.cancel?.().catch?.(() => {});
      markPrimaryDown();
      return { response: await attempt(`${backup}${pathname}`), upstream: 'fallback' };
    }
    return { response, upstream: first.upstream };
  }

  async function status() {
    const { primary, fallback } = bases();
    const active = primary || fallback ? await choose() : 'none';
    return {
      ...(recognitionOnly && { recoveryProbes: probe.recoveryProbes }),
      primaryConfigured: Boolean(primary),
      fallbackConfigured: Boolean(fallback),
      active,
      primaryHealthy: primary && fallback ? probe.healthy : null,
      checkedAt: primary && fallback && probe.checkedAt ? new Date(probe.checkedAt).toISOString() : null
    };
  }

  return { urlFor, send, status, primaryHealthy, markPrimaryDown, configured };
}

// A recognition-only peer cannot serve the player, speech synthesis or probes.
// Its independent circuit must not take down those routes after a decoder fault.
function createVoixUpstream({ autoRecoverStt = false, sttFallbackUrl = () => process.env.VOIX_STT_FALLBACK_URL, ...options } = {}) {
  const general = createSelector(options);
  const stt = createSelector({ ...options, recognitionOnly: true, autoRecover: autoRecoverStt, fallbackUrl: sttFallbackUrl });
  const dedicated = (path, method) => method?.toUpperCase() === 'POST' && TRANSCRIPTIONS.has(path) && stt.configured();
  const label = upstream => upstream === 'fallback' ? 'stt-fallback' : upstream;
  async function send(path, attempt, opts = {}) {
    if (!dedicated(path, opts.method)) return general.send(path, attempt, opts);
    const result = await stt.send(path, attempt, opts);
    return { ...result, upstream: label(result.upstream) };
  }
  async function status() {
    const state = await general.status();
    if (stt.configured()) {
      const recognition = await stt.status();
      state.stt = { ...recognition, active: label(recognition.active) };
    }
    return state;
  }
  return { urlFor: general.urlFor, send, status, primaryHealthy: general.primaryHealthy, markPrimaryDown: general.markPrimaryDown };
}

module.exports = { createVoixUpstream, PROBE_PERIOD_MS, PROBE_TIMEOUT_MS, RETRY_STATUSES };
