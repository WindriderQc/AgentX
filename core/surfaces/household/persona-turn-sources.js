'use strict';

const { protectedSourcesLocalOnly, requireProtectedBackend, sourceTransferError } = require('../../src/services/conversations/protectedSources');
const { matchesSession } = require('./llmx-conversation');
const { requestsPipelineStatus } = require('./native-pipeline-policy');

function qualifyTurnSources(session, text, { env, inputOnly, consult, isLlmX, attachmentIds }) {
  if (protectedSourcesLocalOnly(env)) {
    const previous = session.hermesRuntime ? 'hermes' : session.agentSessionKey ? 'openclaw' : 'agentx';
    requireProtectedBackend(session.backend || previous, env);
  }
  // A personal LLMx status reply runs wholly in Core. Other scene turns must
  // still meet the configured backend's source requirements.
  const localPipeline = isLlmX && !consult && !attachmentIds?.length
    && matchesSession(session) && requestsPipelineStatus(text);
  if (inputOnly && (consult || attachmentIds?.length || (isLlmX && !localPipeline))) throw sourceTransferError();
  return localPipeline;
}

module.exports = { qualifyTurnSources };
