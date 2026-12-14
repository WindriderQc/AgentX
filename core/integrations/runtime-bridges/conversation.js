'use strict';

const { interactiveRequest } = require('../../src/services/routing/conversationIntent');
const { PRINCIPAL_MODEL_ALIAS } = require('./principal-model');

// A dedicated gateway registration can opt in a client that cannot attach
// custom headers. A mixed client must opt in each interactive request.
function conversationRequested(req, request, { dedicated = false, aliasOnly = false } = {}) {
  const intent = req.get('x-agentx-continuity');
  const notices = req.get('x-agentx-busy-reply');
  if (!(dedicated && !intent && !notices) && (intent !== 'conversation' || notices !== 'conversation')) return false;
  if (aliasOnly && request.model !== PRINCIPAL_MODEL_ALIAS) return false;
  if (Object.keys(req.headers || {}).some(name => /^x-agentx-(?:benchmark|coding|code-|report|pipeline)/i.test(name))) return false;
  return interactiveRequest(request);
}

function continuityHeaders(res, metadata) {
  const continuity = metadata?.conversationContinuity;
  if (!continuity) return;
  res.set('X-AgentX-Conversation-State', continuity.state);
  if (continuity.reason) res.set('X-AgentX-Conversation-Reason', continuity.reason);
  if (continuity.limited) res.set('X-AgentX-Degraded', 'true');
}

function uncertainInference(error) {
  return error?.failure?.safeToRetry === false || ['INFERENCE_TIMEOUT', 'INFERENCE_UPSTREAM_UNAVAILABLE',
    'RUNTIME_INFERENCE_COMPLETION_FAILED'].includes(error?.code);
}

module.exports = { conversationRequested, continuityHeaders, uncertainInference };
