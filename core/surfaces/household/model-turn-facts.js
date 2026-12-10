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

function usesCoreAlias(configured) {
  return configured === PRINCIPAL_MODEL_ALIAS || configured.startsWith('agentx-host/');
}

async function readPin(configured, routing, signal) {
  const snapshot = await routing.getEffectiveSnapshot({ configuredOnly: true, signal });
  signal.throwIfAborted();
  return resolveGatewayTarget(snapshot, configured);
}

async function readConfiguredTarget(hermes, routing, signal) {
  const configured = await hermes.configuredModel(signal);
  signal.throwIfAborted();
  return usesCoreAlias(configured) ? (await readPin(configured, routing, signal))?.model : configured;
}

async function personalModelProfile(hermes, routing, signal, readControls) {
  const { provider, model } = await hermes.configuredProfile(signal);
  const profile = { provider, model, coreAlias: provider === 'custom' && usesCoreAlias(model), pin: null };
  if (!profile.coreAlias) return profile;
  // The native profile remains useful when the pin or its manifest is unavailable.
  try {
    const pin = await readPin(model, routing, signal);
    profile.pin = { model: pin.model, context: pin.contextSize, defaultThink: null };
    const controls = await readControls(pin.hostUrl, pin.model, { signal });
    profile.pin.defaultThink = controls.defaultThink;
    profile.pin.thinkingValues = controls.thinkingValues;
    profile.pin.samplingDefaults = controls.samplingDefaults;
  } catch { /* Keep each verified field; do not substitute another target. */ }
  return profile;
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

module.exports = { requestsCurrentModel, modelReply, personalModelProfile };
