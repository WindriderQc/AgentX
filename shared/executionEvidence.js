'use strict';

// A subscription receipt records the effort observed in the payload and
// distinguishes the provider's fixed ceiling from the usage check after return.
const subscriptionFields = ['reasoningEffort', 'outputLimitMode', 'providerMaxOutputTokens'];
// The harness, adapter and API are one identity. Historical receipts keep
// their source even after a new harness takes over the same account.
const subscriptionSources = Object.freeze([
  Object.freeze({ source: 'openclaw', adapter: 'openclaw-subscription', api: 'openclaw-model-sdk' }),
  Object.freeze({ source: 'hermes', adapter: 'hermes-subscription', api: 'hermes-codex-responses' }),
]);

function isSubscription(identity) {
  return subscriptionSources.some(({ source, adapter, api }) => identity.harness?.name === source
    && identity.adapter?.name === adapter && identity.api?.name === api);
}

function normalizeExecutionEvidence(value, identity) {
  const invalid = () => { throw Object.assign(new Error('Invalid native execution evidence.'), { code: 'EXECUTION_EVIDENCE_INVALID' }); };
  if (!['openclaw', 'hermes'].includes(value?.source) || value.mode !== 'model' || value.modelCalls !== 1 || value.toolsExecuted !== 0
      || value.modelVersionSource !== 'not-observed' || value.upstreamProvider !== null || value.costSource !== 'runtime-estimate') invalid();
  if (identity && (value.source === 'hermes' || identity.harness?.name === 'hermes' || identity.adapter?.name === 'hermes-subscription')
      && (value.source !== identity.harness?.name || !isSubscription(identity)
        || (identity.provider?.name ?? identity.provider) !== 'openai')) invalid();
  const result = { source: value.source, mode: 'model', modelCalls: 1, toolsExecuted: 0,
    modelVersionSource: 'not-observed', upstreamProvider: null, costSource: 'runtime-estimate' };
  for (const key of ['nativeReceiptFingerprint', 'targetFingerprint', 'contextFingerprint', 'payloadFingerprint']) {
    if (!/^[a-f0-9]{64}$/.test(value[key] || '')) invalid(); result[key] = value[key];
  }
  for (const key of ['noMemory', 'noAgentPrompt', 'noTools', 'noRuntimeFallback', 'providerRoutingPinned']) {
    if (value[key] !== true) invalid(); result[key] = true;
  }
  if (value.source === 'hermes' || subscriptionFields.some(key => Object.hasOwn(value, key))) {
    if (!subscriptionFields.every(key => Object.hasOwn(value, key))
        || value.reasoningEffort !== 'low' || value.outputLimitMode !== 'verified-usage'
        || !Number.isSafeInteger(value.providerMaxOutputTokens) || value.providerMaxOutputTokens < 1) invalid();
    for (const key of subscriptionFields) result[key] = value[key];
  }
  return result;
}
module.exports = { normalizeExecutionEvidence, subscriptionSources, isSubscription };
