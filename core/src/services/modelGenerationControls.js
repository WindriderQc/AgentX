'use strict';

const logger = require('../../config/logger');

const SAMPLE_KEYS = new Set(['temperature', 'top_p', 'top_k', 'min_p', 'repeat_penalty', 'presence_penalty', 'frequency_penalty']);

// The Qwen4 model card publishes separate recipes for thinking and direct answers.
// Identify the installed renderer, not the user-controlled model name or tag.
function qwen4Presets() {
  const shared = { top_k: 20, min_p: 0, repeat_penalty: 1 };
  return [
    { id: 'qwen4-thinking', label: 'Qwen · thinking', thinking: 'on',
      options: { ...shared, temperature: 1, top_p: 0.95, presence_penalty: 0 } },
    { id: 'qwen4-direct', label: 'Qwen · direct answer', thinking: 'off',
      options: { ...shared, temperature: 0.7, top_p: 0.8, presence_penalty: 1.5 } }
  ];
}

function samplingParameters(parameters) {
  const values = {};
  for (const line of typeof parameters === 'string' ? parameters.split('\n') : []) {
    const [key, raw] = line.trim().split(/\s+/);
    if (SAMPLE_KEYS.has(key) && raw && Number.isFinite(Number(raw))) values[key] = Number(raw);
  }
  return values;
}

function describeGenerationControls(show) {
  const qwen4 = show?.renderer === 'qwen4';
  const advertised = Array.isArray(show?.thinking?.values) ? show.thinking.values : null;
  const legacyThinking = !advertised && Array.isArray(show?.capabilities) && show.capabilities.includes('thinking');
  const nativeValues = (advertised || []).filter(value => typeof value === 'boolean'
    || (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/.test(value)));
  // The picker groups equivalent levels. Clients can still submit every
  // exact name advertised by this host, including the grouped aliases.
  const normalize = value => {
    if (value === 'off') return false;
    if (qwen4 && value === 'medium' && nativeValues.includes('high')) return 'high';
    if (qwen4 && value === 'max' && nativeValues.includes('xhigh')) return 'xhigh';
    return value;
  };
  const thinkingValues = [...new Set(nativeValues.map(normalize))];
  const defaultValue = normalize(show?.thinking?.default);
  return {
    source: show ? 'ollama_show' : 'unavailable', legacyThinking: Boolean(legacyThinking),
    thinkingValues,
    advertisedThinkingLevels: [...new Set(nativeValues.filter(value => typeof value === 'string' && value !== 'off'))],
    thinkingLevels: thinkingValues.filter(value => typeof value === 'string'),
    defaultThink: thinkingValues.includes(defaultValue) ? defaultValue : null,
    samplingDefaults: samplingParameters(show?.parameters),
    samplingPresets: qwen4 && thinkingValues.length ? qwen4Presets() : []
  };
}

async function readOllamaModelManifest(hostUrl, model, { signal, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = {}) {
  if (!hostUrl || !model || signal?.aborted) return null;
  try {
    const deadline = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(hostUrl.replace(/\/+$/, '') + '/api/show', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }),
      redirect: 'error', signal: signal ? AbortSignal.any([signal, deadline]) : deadline
    });
    return response.ok ? await response.json() : null;
  } catch (err) {
    logger.debug('[ollama] Model metadata unavailable', { model, error: err.message });
    return null;
  }
}

async function getModelGenerationControls(hostUrl, model, options) {
  return describeGenerationControls(await readOllamaModelManifest(hostUrl, model, options));
}

module.exports = { describeGenerationControls, getModelGenerationControls, readOllamaModelManifest };
