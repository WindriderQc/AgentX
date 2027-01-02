'use strict';

const { VOICE_PLAN_INSTRUCTION, VOICE_PRESENTATION_INSTRUCTION, FIXED_VOICE_PRESENTATION } = require('../voice/presentation');

// A configured native agent may choose a cloud provider after accepting the
// request. Protect the whole household turn, including its unclassified text,
// retained native session, local source results and attachments.
function protectedSourcesLocalOnly(env = process.env) {
  return env.HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY === 'true';
}

function requireProtectedBackend(backend, env) {
  // A local native endpoint does not qualify the provider behind it.
  if (!protectedSourcesLocalOnly(env) || backend === 'agentx') return;
  throw Object.assign(new Error('Cette conversation contient des sources privées. Pour continuer localement, ouvrez une nouvelle conversation avec AgentX / Ollama.'), {
    code: 'HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY', statusCode: 409
  });
}

// This marker is set only by the guarded browser turn handler after it verifies
// a human text/voice turn. JSON clients and background workers cannot set it.
const householdUserText = Symbol('householdUserText');

function nativeInputOnly(backend, env = process.env) {
  return env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY === 'true' && ['hermes', 'openclaw'].includes(backend);
}

function sourceTransferError() {
  return Object.assign(new Error('Ce moteur reçoit uniquement le texte saisi ou dicté. Ouvrez une conversation AgentX / Ollama pour utiliser une pièce jointe ou une source privée.'), {
    code: 'HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED', statusCode: 409
  });
}

function nativeUserText(request) {
  const text = request[householdUserText];
  if (typeof text !== 'string' || !text.trim() || text !== request.text ||
      request.attachments?.length || request.applicationEvent || request.channel && !['text', 'voice'].includes(request.channel)) throw sourceTransferError();
  return text;
}

// Fixed style only. Never interpolate a persona, request field or private source.
const VOICE_ACCURACY = [
  'Start with one short useful complete sentence. Avoid filler. Clarify uncertain transcription before using a tool.',
  'A request, observation or criticism is not a lasting preference. Before saving an inferred preference ask for explicit confirmation and wait for the reply.',
  'Use the latest verified result for the requested scope. Preserve each value with its metric, unit, source and partial coverage across turns. Never extrapolate totals. If corrected, distinguish user reports from tool evidence and recheck conflicts or state uncertainty.'
].join(' ');
const HERMES_VOICE_STYLE = VOICE_ACCURACY + ' ' + VOICE_PLAN_INSTRUCTION + ' ' + FIXED_VOICE_PRESENTATION;

// Local layout owns placement. Keep facts and utterance constraints in
// the single voice generation. No screen state enters this fixed style.
const LOCAL_LAYOUT_VOICE_STYLE = HERMES_VOICE_STYLE + ' ' + [
  'For comparisons, corrections and checklists, use only facts supplied by the user or verified by tools.',
  'Keep the original set. Apply each explicit change once. Preserve every other item and exact quantity. Never turn your suggestions into requirements.',
  'Check the latest values against the stated limit before choosing. If none qualify, say so. Do not invent properties, estimates or extra advice.',
  'For a requested display, default to one factual clause of at most eight words in the user’s language. If given exact words, say only those. Follow requests for more detail.',
  'Copy quantities and units as given. Omit unrequested calculations, projected totals, return trips and assumptions. Check that the spoken claim agrees with the displayed values.',
  'Keep prose and lists outside table blocks. Give a requested table and list separate blocks in the requested order.'
].join(' ');

// Core owns the view. Keep the complete utterance so references to the
// requested page still make sense. Do not transmit any catalogue or URL.
const HERMES_PAGE_VOICE_STYLE = [
  VOICE_PRESENTATION_INSTRUCTION, VOICE_ACCURACY,
  'Core handles the page separately. Answer the accompanying question. For a guided tour, explain the first step and invite the user to choose the next focus. Selection does not confirm display. Do not announce navigation, open anything, describe unseen contents or emit page tags.',
  'For a general explanation, answer directly from your knowledge without any tool calls or extra facts. Use tools only for data actually requested. Respect the exact sentence count, including any introduction.'
].join(' ');

function directHermesBody(text, channel, pageSelected = false, localLayout = false) {
  const style = pageSelected ? HERMES_PAGE_VOICE_STYLE : localLayout ? LOCAL_LAYOUT_VOICE_STYLE : HERMES_VOICE_STYLE;
  return { input: [{ role: 'user', content: text }], instructions: channel === 'voice' ? style : '' };
}

module.exports = { protectedSourcesLocalOnly, requireProtectedBackend, nativeInputOnly, sourceTransferError, householdUserText, nativeUserText, directHermesBody, LOCAL_LAYOUT_VOICE_STYLE, HERMES_VOICE_STYLE, HERMES_PAGE_VOICE_STYLE };
