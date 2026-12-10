'use strict';

const { protectedSourcesLocalOnly, requireProtectedBackend, sourceTransferError } = require('../../src/services/conversations/protectedSources');
const { matchesSession } = require('./llmx-conversation');
const { requestsPipelineStatus } = require('./native-pipeline-policy');
const { prepareTimerReply } = require('./personal-kitchen-timer');
const { spokenReplyLanguage } = require('./persona-prompt');

function qualifyTurnSources(session, text, { env, inputOnly, consult, isLlmX, attachmentIds, entry, kitchenTimer, ownerPages }) {
  if (protectedSourcesLocalOnly(env)) {
    const previous = session.hermesRuntime ? 'hermes' : session.agentSessionKey ? 'openclaw' : 'agentx';
    requireProtectedBackend(session.backend || previous, env);
  }
  // A personal LLMx status reply runs wholly in Core. Other scene turns must
  // still meet the configured backend's source requirements.
  const localPipeline = isLlmX && !consult && !attachmentIds?.length
    && matchesSession(session) && requestsPipelineStatus(text);
  if (inputOnly && (consult || attachmentIds?.length || (isLlmX && !localPipeline))) throw sourceTransferError();
  if (localPipeline) return () => require('./pipeline-turn-facts').statusReply(text, spokenReplyLanguage('', text), entry.abort.signal);
  if (ownerPages && !attachmentIds?.length) entry.familyPage = require('./family-pages').kidsTasksView(text, ownerPages);
  return kitchenTimer && !attachmentIds?.length ? prepareTimerReply(text, session, entry, kitchenTimer) : null;
}

module.exports = { qualifyTurnSources };
