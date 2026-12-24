'use strict';

const { readModelStatus, readPin, usesCoreAlias } = require('../../src/services/conversations/hermesModelStatus');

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
  const { status, model, observedAt } = await readModelStatus(hermes, routing, signal);
  const known = status === 'available';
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
      ...(known && { observedAt })
    }] }
  };
}

module.exports = { requestsCurrentModel, modelReply, personalModelProfile };
