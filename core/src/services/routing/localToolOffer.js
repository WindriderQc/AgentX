'use strict';

const { localUrl } = require('../images/config');
const { isCloudModel } = require('../budgetAccountingService');

// A LAN Ollama server can proxy a cloud model, even under a local alias.
// Inspect only the selected model. Never send messages in the capability check.
async function hasLocalWeights({ model, hostUrl, fetch }, signal) {
  if (isCloudModel(model) || /(?:^openclaw:|^openrouter[/:]|^https?:|-cloud(?::|$)|:cloud(?::|$))/i.test(model)) return false;
  try {
    const timeout = AbortSignal.timeout(2500);
    const response = await fetch(localUrl(hostUrl) + '/api/show', { method: 'POST', redirect: 'error',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model }),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    const info = response.ok && await response.json();
    return Boolean(info && !info.remote_model && !info.remote_host && info.details?.format === 'gguf'
      && info.model_info?.['general.parameter_count'] > 0);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

async function forTarget(request, options, target) {
  const offer = options.localToolOffer;
  if (!offer) return request;
  offer.granted = await hasLocalWeights(target, options.signal);
  if (!offer.granted && offer.containsResult) {
    throw Object.assign(new Error('The selected model cannot receive the local tool result.'), { code: 'LOCAL_TOOL_RESULT_REQUIRES_LOCAL_MODEL', statusCode: 409 });
  }
  if (!offer.granted || !offer.definitions.length) return request;
  const [system, ...history] = request.messages;
  const messages = offer.instructions && system?.role === 'system'
    ? [{ ...system, content: system.content + '\n' + offer.instructions }, ...history] : request.messages;
  return { ...request, messages, tools: [...(request.tools || []), ...offer.definitions] };
}

module.exports = { forTarget };
