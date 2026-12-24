'use strict';

// Only trusted adapters select a dialogue. A model alias, a client name and
// the mere presence of a session do not make an automation interactive.
const { PRINCIPAL_MODEL_ALIAS } = require('./principalAlias');

function interactiveRequest({ mode, model, messages, prompt, images, suffix, raw, context, tools, tool_choice, format, response_format, n }) {
  if (model === 'agentx-pipeline' || images?.length || suffix || raw || context?.length
      || format || (response_format && response_format.type !== 'text')
      || (n != null && n !== 1) || (tool_choice != null && !['auto', 'none'].includes(tool_choice))) return false;
  if (mode === 'generate') return typeof prompt === 'string' && Boolean(prompt.trim()) && !tools?.length;
  if (mode !== 'chat' || !Array.isArray(messages)) return false;
  const current = messages.at(-1);
  return current?.role === 'user' && typeof current.content === 'string' && Boolean(current.content.trim())
    && !current.images?.length && !current.tool_calls?.length && !current.tool_call_id;
}

// Shared eligibility for text and voice surfaces. The family pack retains
// its own task, read grants and handoff policy. Explicit selections remain
// bound to their original model, as do turns after a tool dispatch.
function surfaceDialogue(request, env) {
  const { session, pack } = request;
  if (env.HOUSEHOLD_CONVERSATION_RELAY_ENABLED !== 'true' || session.ephemeral || session.llmx
      || request.applicationEvent || request.openTarget || request.attachments?.length
      || (request.channel && !['voice', 'text'].includes(request.channel))) return false;
  // Older family sessions and existing native observers can lack a scope.
  // Never infer an owner grant for a new personal inference from a missing scope.
  if (pack.childSafe) return session.packId === 'kidx_nestor' && (session.scopeId == null || session.scopeId === 'family');
  return session.packId === 'personal_operator' && (session.scopeId === 'personal'
      || (session.scopeId == null && typeof request.relayOccupation === 'function'))
    && (!request.model || request.model === PRINCIPAL_MODEL_ALIAS);
}

// An observer is a trusted, in-process capability. It must identify the same
// active native run at selection, immediately before dispatch and before reads.
function activeRun(observation, authority, followUpTurnId) {
  const key = value => typeof value === 'string' && value.trim().length > 0;
  return Boolean(observation?.state === 'running' && key(authority) && observation.authority === authority
    && key(observation.runId) && key(observation.sessionKey)
    && (followUpTurnId === undefined || (key(followUpTurnId) && key(observation.turnId) && observation.turnId !== followUpTurnId)));
}

function sameActiveRun(current, initial) {
  return Boolean(activeRun(initial, initial?.authority)
    && current?.state === 'running' && current.authority === initial.authority
    && current.runId === initial.runId && current.sessionKey === initial.sessionKey
    && current.turnId === initial.turnId);
}

// A relay can discuss the work, but has no write grant. Only handle direct
// requests here. Advice, drafts, past actions and named topics stay in dialogue.
function nativeRelayLimit(messages) {
  const text = messages?.at(-1)?.content;
  if (typeof text !== 'string') return null;
  const input = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/-/g, ' ').replace(/\s+/g, ' ').trim().replace(/[?.! ]+$/, '');
  const action = input.replace(/^.*?, (?=(?:tu peux|peux tu|pourrais tu|est ce que tu peux) )/, '');
  const fr = action.replace(/^(?:tu peux|peux tu|pourrais tu|est ce que tu peux) (?:me |tout simplement |juste )?/, '');
  const en = input.replace(/^(?:(?:can|could|would) you )?(?:please )?/, '');
  const french = /^(?:ouvre|cree|ajoute|ouvrir|creer|ajouter) (?:une?|des|quelques) (?:nouveaux? |nouvelles? )?(?:cartes?|billets?|tickets?|issues?|taches?) (?:dans|sur|au) (?:la |le )?(?:pipeline|github)\b/.test(fr);
  const english = /^(?:open|create|file|add) (?:an? |some )?(?:new )?(?:(?:github|pipeline) (?:issues?|cards?|tickets?|tasks?)|(?:issues?|cards?|tickets?|tasks?) (?:in|on|to) (?:the )?(?:github|pipeline))\b/.test(en);
  if (french || english) return { reason: 'relay_write_unavailable', text: french
    ? 'Je ne peux pas ouvrir de billet pendant la relève. Je n’ai créé aucun billet. Je peux t’aider à le rédiger.'
    : 'I can’t file tickets during this handoff. I created no tickets. I can help draft one.' };
  if (messages.slice(0, -1).some(m => ['user', 'assistant'].includes(m.role) && m.content)) return null;
  if (/^(?:continue|continuer|poursuis|poursuivre|reprends|reprendre|relis|relire|regarde|regarder) (?:notre |la |l[’'])(?:discussion|conversation|echange)(?: precedente?| qu[’']on avait(?: precedemment)?)?$/.test(fr)) {
    return { reason: 'relay_history_unavailable', text: 'Je n’ai pas le début de notre échange ici. Quel sujet veux-tu reprendre ?' };
  }
  if (/^(?:continue|resume|review|read) (?:our|the) (?:previous )?(?:discussion|conversation|chat)$/.test(en)) {
    return { reason: 'relay_history_unavailable', text: 'I don’t have our earlier messages here. Which topic would you like to pick up?' };
  }
  return null;
}

module.exports = { nativeRelayLimit, interactiveRequest, surfaceDialogue, activeRun, sameActiveRun };
