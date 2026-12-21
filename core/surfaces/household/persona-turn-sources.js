'use strict';

const { protectedSourcesLocalOnly, requireProtectedBackend, sourceTransferError } = require('../../src/services/conversations/protectedSources');
const { matchesSession } = require('./llmx-conversation');
const { requestsPipelineStatus } = require('./native-pipeline-policy');
const { spokenReplyLanguage } = require('./persona-prompt');

async function qualifyTurnSources(session, text, { shortcuts = require('./personal-shortcuts'), env, inputOnly, consult, isLlmX, attachmentIds, entry, visuals, kitchenTimer, ownerPages, ownerTarget, pageOptions, choreCheckIn, familyWeather, familyVisualEvent }) {
  if (protectedSourcesLocalOnly(env)) {
    // A missing or rewritten selector cannot detach a native journal. Preserve
    // the original identity for reconciliation instead of replaying it locally.
    if (session.openCodeRuntime) requireProtectedBackend('opencode', env);
    if (session.hermesRuntime) requireProtectedBackend('hermes', env);
    const retained = session.agentSessionKey || Object.values(session.agentSessionKeys || {}).some(Boolean);
    requireProtectedBackend(session.backend || (retained ? 'openclaw' : 'agentx'), env);
  }
  // A personal LLMx status reply runs wholly in Core. Other scene turns must
  // still meet the configured backend's source requirements.
  const localPipeline = isLlmX && !consult && !attachmentIds?.length
    && matchesSession(session) && requestsPipelineStatus(text);
  if (inputOnly && (consult || attachmentIds?.length || (isLlmX && !localPipeline))) throw sourceTransferError();
  if (localPipeline) return () => require('./pipeline-turn-facts').statusReply(text, spokenReplyLanguage('', text), entry.abort.signal);
  if (ownerPages && !attachmentIds?.length) {
    if (ownerTarget?.page === 'experiment-review' && ownerPages.PAGES?.['experiment-review']?.href === '/dad/experiments') {
      return require('./experiment-review').controlReply;
    }
    const video = shortcuts.video(text, { env, signal: entry.abort.signal });
    if (video) return video;
    const photo = pageOptions && shortcuts.picture(text, {
      visuals, signal: entry.abort.signal, turnId: entry.clientTurnId || entry.imageTurnId });
    if (photo) return photo;
    entry.familyPage = shortcuts.kidsTasks(text, ownerPages);
    if (!entry.familyPage && pageOptions) {
      const page = shortcuts.page(text, ownerPages, pageOptions);
      // Local ISS selection already has a scoped navigation tool and receipt.
      if (page && !(page.id === 'iss' && pageOptions.backend === 'agentx')) {
        entry.familyPage = page;
        if (!page.standalone && pageOptions.backend === 'hermes' && entry.clientTurnId) entry.recoverPage = true;
      }
    }
  }
  if (kitchenTimer && !attachmentIds?.length) return shortcuts.timer(text, session, entry, kitchenTimer);
  if (familyVisualEvent && !isLlmX && !consult && !attachmentIds?.length && !session.ephemeral
    && session.packId === 'kidx_nestor' && session.scopeId === 'family' && session.modeId === 'family') {
    const prepare = require('./family-logo-turn').prepare(text, familyVisualEvent, entry);
    if (entry.logoRequest) return null;
    if (prepare) {
      entry.visualPlacement = true;
      return prepare;
    }
  }
  if (familyWeather && session.scopeId === 'family' && !inputOnly && !isLlmX && !consult && !attachmentIds?.length
    && env?.HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT === 'true' && require('./family-tools').familyToolNames(env).includes('source_read')) {
    const weather = await require('./family-weather-speech').prepareWeatherReply(text, familyWeather, env.PLANNING_TIME_ZONE);
    if (weather) return weather;
  }
  // Someone on /kids or in Famille says a chore is done: Core checks it in and answers from the receipt.
  return choreCheckIn?.said && !isLlmX && !consult && !attachmentIds?.length && session.ephemeral !== true
    ? require('./chore-check-in').prepareChoreCheckIn({ ...choreCheckIn, session }) : null;
}

function initialKnowledge(entry, safety, childBoundary, knowledgeState) {
  return {
    status: entry.ephemeral ? 'skipped_ephemeral' : safety.deterministicEscalation
      ? 'skipped_safety_escalation'
      : childBoundary ? 'skipped_child_boundary' : knowledgeState.status.status,
    enabled: false,
    used: false,
    sourceCount: 0,
    corpusFingerprint: knowledgeState.status.corpusFingerprint,
    context: ''
  };
}

module.exports = { qualifyTurnSources, initialKnowledge };
