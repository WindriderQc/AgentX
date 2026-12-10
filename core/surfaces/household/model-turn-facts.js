'use strict';

const { PRINCIPAL_MODEL_ALIAS } = require('../../src/services/routing/principalAlias');
const { resolveGatewayTarget } = require('../../integrations/runtime-bridges/llm-gateway/model-catalog');

function normalizeText(text) {
  return String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[’'-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function directQuestionLanguage(input) {
  const french = input.replace(/^(?:peux tu me dire|tu peux me dire|dis moi) /, '')
    .replace(/(?:,? (?:presentement|actuellement|en ce moment|maintenant|la))$/, '');
  const frenchQuestion = /^(?:tu (?:es|roules|tournes|vois|fonctionnes)|t es) (?:sur|avec) quel modele$/.test(french)
    || /^(?:sur|avec) quel modele (?:tu (?:es|roules|tournes|fonctionnes)|es tu|roules tu|tournes tu|fonctionnes tu)$/.test(french)
    || /^(?:quel modele (?:utilises tu|tu utilises|est ce que tu utilises)|tu utilises quel modele|(?:c est quoi|quel est) (?:le nom de )?ton modele(?: actuel)?)$/.test(french);
  if (frenchQuestion) return 'fr';
  const englishQuestion = /^(?:(?:what|which) model are you (?:using|running|running on|on)|what (?:is|s) your (?:current )?model)(?: right now)?$/.test(input);
  return englishQuestion ? 'en' : null;
}

// Only a standalone question about this assistant. Comparisons, switching,
// quoted speech and questions about other agents belong to the conversation.
function currentModelQuestionLanguage(text, assistantName) {
  const input = normalizeText(text).replace(/[.!? ]+$/, '').replace(/,? (?:s il te plait|stp|svp|please)$/, '');
  const direct = directQuestionLanguage(input);
  if (direct) return direct;
  const name = RegExp.escape(normalizeText(assistantName) || 'nestor');
  const address = new RegExp('^(?:hey |eille )?' + name + '[, ]+');
  return directQuestionLanguage(input.replace(address, ''));
}

function requestsCurrentModel(text, assistantName) {
  return currentModelQuestionLanguage(text, assistantName) !== null;
}

async function readConfiguredTarget(hermes, routing, signal) {
  const configured = await hermes.configuredModel(signal);
  signal.throwIfAborted();
  if (configured !== PRINCIPAL_MODEL_ALIAS && !configured.startsWith('agentx-host/')) return configured;
  const snapshot = await routing.getEffectiveSnapshot({ configuredOnly: true, signal });
  signal.throwIfAborted();
  return resolveGatewayTarget(snapshot, configured)?.model;
}

async function modelReply(text, language, signal, hermes, routing, assistantName) {
  const questionLanguage = currentModelQuestionLanguage(text, assistantName);
  if (!questionLanguage) return null;
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(1500);
  const bounded = signal ? AbortSignal.any([signal, deadline]) : deadline;
  // A dependency can stall even after its signal is aborted.
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(bounded.reason);
    bounded.addEventListener('abort', onAbort, { once: true });
  });
  let model;
  try {
    model = await Promise.race([aborted, readConfiguredTarget(hermes, routing, bounded)]);
    bounded.throwIfAborted();
  } catch {
    model = undefined;
    // A profile name or stale receipt cannot identify the current model.
  } finally {
    bounded.removeEventListener('abort', onAbort);
  }
  signal?.throwIfAborted();
  const known = typeof model === 'string' && model !== PRINCIPAL_MODEL_ALIAS && /^[a-z0-9][a-z0-9_./:+-]{0,199}$/i.test(model);
  const english = (language || questionLanguage) === 'en';
  const reply = known
    ? english ? `Hermes is configured to use ${model}.` : `Hermes est configuré pour utiliser ${model}.`
    : english ? 'I couldn’t verify the current Hermes model.' : 'Je n’ai pas pu vérifier le modèle actuel d’Hermes.';
  const authority = 'core.routing';
  return {
    text: reply,
    metadata: { model: 'agentx-status', routingSource: 'core/model-status' },
    continuity: { status: 'not-required', source: authority },
    tools: { authority, status: 'observed', receipts: [{
      tool: 'model_status', status: known ? 'completed' : 'failed',
      ...(known && { observedAt: new Date().toISOString() })
    }] }
  };
}

module.exports = { requestsCurrentModel, modelReply };
