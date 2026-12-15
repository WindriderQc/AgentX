import { openClawServedRoute } from './chat-routing-info.js';

/** Measurements for one Playground request. Each request owns its clock and id. */
export function publishTurnReceipt(detail) {
  globalThis.document?.dispatchEvent(new CustomEvent('agentx:playground-receipt', { detail }));
}

const measured = value => Number.isFinite(value) && value >= 0;

export function trackPlaygroundRequest({ payload, voice, streaming }, now = () => performance.now(), publish = publishTurnReceipt) {
  const started = now();
  const turnId = voice?.id || payload.clientTurnId;
  const settings = {
    ...payload.options, ...voice?.requestedVoice, ...(voice && { voiceProfile: 'Playground' }), routingMode: payload.model !== 'auto' ? 'Manual' : payload.taskType || 'Auto',
    ...(payload.useRag && { ragTopK: payload.ragTopK }), systemChars: payload.system?.length || 0, historyMessages: payload.messages?.length || 0,
    useRag: payload.useRag === true, webSearch: payload.enableWebSearch === true, streaming,
    thinkingMode: payload.thinkingMode,
    ...(/^(openclaw|hermes):agent:/.test(payload.model) ? { requestedTarget: payload.model } : { requestedModel: payload.model })
  };
  let firstTextMs, route, finished = false;
  return {
    route(value) { if (value && (value.model || value.model === null)) route = value; },
    text(content) {
      if (firstTextMs === undefined && typeof content === 'string' && /\S/.test(content)) firstTextMs = Math.round(now() - started);
    },
    end(status, data) {
      if (finished) return;
      finished = true;
      const perf = data?.stats?.performance || {};
      const usage = data?.stats?.usage || {};
      const timings = {
        firstTextMs, totalMs: Math.round(now() - started), firstNativeMs: perf.firstTokenMs,
        promptEvalMs: measured(perf.promptEvalDuration) ? perf.promptEvalDuration / 1e6 : undefined,
        tokensIn: usage.promptTokens, tokensOut: usage.completionTokens, tokensPerSecond: perf.tokensPerSecond
      };
      const metrics = Object.fromEntries(Object.entries(timings).filter(([,value]) => measured(value)));
      const served = openClawServedRoute(data, payload.model) || route;
      const policy = data?.thinkingPolicy;
      publish({ turnId, channel: voice ? 'voice' : 'text', status: data?.partial ? 'interrupted' : status, settings, metrics,
        model: served?.model, host: served?.host, ...(data?.numCtx && { effectiveContext: data.numCtx }),
        ...(policy && { effectiveThinking: policy.think ?? 'Model default', thinkingSource: policy.source }),
        ...(perf.promptCacheVerdict && { cache: perf.promptCacheVerdict }),
        ...(typeof data?.ragUsed === 'boolean' && { ragUsed: data.ragUsed }),
        ...(data?.execution?.mode === 'agent' && { toolsStatus: 'Managed by agent (individual calls unavailable)' }) });
    }
  };
}
