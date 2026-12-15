// Source, profile and provider identify the requested destination or transport.
// Only the native receipt can identify the model and machine that served it.
export function openClawServedRoute(data, requestedModel = data?.model) {
  const receipt = data?.executionReceipt;
  if (receipt?.source !== 'openclaw' && data?.execution?.source !== 'openclaw' &&
      data?.target !== 'openclaw' && !(typeof requestedModel === 'string' && requestedModel.startsWith('openclaw:'))) return null;
  const observed = receipt?.source === 'openclaw' ? receipt.observed : null;
  const field = value => typeof value === 'string' && value.trim() ? value.trim() : null;
  return { model: field(observed?.model), host: field(observed?.host) };
}

/**
 * Build a routingInfo object from server response data.
 * Used for both status-bar updates and per-message routing badges.
 */
export function buildRoutingInfo(serverData) {
  if (!serverData) return null;
  const routing = serverData.routing || {};
  const native = openClawServedRoute(serverData);
  const model = native ? native.model : routing.routedModel || serverData.model || null;
  const host = native ? native.host : routing.routedHostUrl || serverData.target || null;
  const stats = serverData.stats || {};
  const usage = stats.usage || {};
  const perf = stats.performance || {};

  // Derive a short host name from the explicitly configured URL.
  let hostName = null;
  if (host) {
    try { hostName = new URL(host).hostname; } catch { hostName = host; }
  }

  const durationMs = perf.totalDuration ? Math.round(perf.totalDuration / 1e6) : 0;
  const durationStr = durationMs > 0 ? (durationMs / 1000).toFixed(2) + 's' : null;

  return {
    ...(native && { source: 'openclaw' }),
    model, host,
    hostName,
    hostHealth: host ? 'online' : '',
    taskType: routing.taskType || null,
    routedHost: native ? null : routing.routedHost || null,
    autoRouted: routing.autoRouted === true,
    prompt: serverData.prompt || null,
    numCtx: serverData.numCtx || null,
    tokensIn: usage.promptTokens || 0,
    tokensOut: usage.completionTokens || 0,
    durationMs,
    duration: durationStr,
    cost: serverData.cost || null,
    fallbackUsed: routing.routed || false,
    fallbackReason: routing.taskType || null,
    // Set when a task fallback ladder rung answered instead of the primary.
    degraded: routing.degraded === true
      ? { fallbackFrom: routing.fallbackFrom || null, fallbackTo: routing.fallbackTo || null, reason: routing.reason || null }
      : null,
    status: 'success'
  };
}
