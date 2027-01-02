'use strict';

const { VOICE_PRESENTATION_INSTRUCTION, personalComposition } = require('../voice/presentation');
const { nativeInputOnly, protectedSourcesLocalOnly, nativeUserText } = require('./protectedSources');
const { surfaceDialogue } = require('../routing/conversationIntent');
const { PRINCIPAL_MODEL_ALIAS } = require('../routing/principalAlias');

// Opt-in personal speech only. The caller has already checked native
// reconciliation and any same-session occupation. Never reuse or replace an
// admitted turn, even when the next request has exactly the same words.
async function tryVoiceRelay(request, { inference, consumerContract, env, readLocalDialogue, readResident }) {
  if (env.HOUSEHOLD_HERMES_VOICE_PRIORITY !== 'true' || !env.HOUSEHOLD_SPOKEN_RELAY_HOST
      || !nativeInputOnly('hermes', env) || protectedSourcesLocalOnly(env)
      || request.backend !== 'hermes' || request.channel !== 'voice' || request.streaming !== true
      || request.session?.scopeId !== 'personal' || (request.session.agentId && request.session.agentId !== 'main')
      || !request.pack || request.pack.childSafe
      || !surfaceDialogue(request, env) || request.pageSelected || request.spoken
      || !request.turnId || !inference?.conversation) return null;
  const prior = request.session.hermesRuntime;
  if (prior && (prior.turnId === request.turnId || prior.state !== 'completed'
      || prior.receipt?.partial || prior.receipt?.completed === false || prior.deliveryError)) return null;
  request.signal?.throwIfAborted();
  const text = nativeUserText(request);
  const result = await inference.conversation({
    mode: 'chat', model: PRINCIPAL_MODEL_ALIAS, stream: true,
    messages: [{ role: 'user', content: text }]
  }, {
    signal: request.signal, consumerContract, voicePriority: true, directRelay: true,
    ...(request.localLayout === true && typeof readResident === 'function' && { readResident }),
    ...(readLocalDialogue && { readVoiceDialogue: busy => {
      if (busy === false && !require('./voiceRelayDialogue').refersBack(text)
          && !/^(?:(?:le|la|du|des|de la|the)\s+)?[\p{L}-]+[.!]?$/iu.test(text.trim())) return null;
      return readLocalDialogue({ session: request.session, turnId: request.turnId, text });
    } }),
    requireOccupied: true, relayHostKey: env.HOUSEHOLD_SPOKEN_RELAY_HOST,
    relayPresentation: [VOICE_PRESENTATION_INSTRUCTION, personalComposition(false),
      'Réponds tout de suite, sans préambule ni plan. Donne seulement les mots demandés. '
      + 'Garde les nombres et les unités fournis. Si un tableau et une liste sont demandés, suis ce format, '
      + 'en remplaçant les exemples. Ferme chaque bloc avant le suivant. Aucun bloc imbriqué.\n'
      + '<show kind="table" title="Comparaison">\n| Nom | Valeur |\n| --- | --- |\n| A | 1 |\n| B | 2 |\n</show>\n'
      + '<show kind="list" title="Liste">\n- X\n- Y\n</show>'].join(' ')
  });
  if (result === null) return null;
  if (!result?.ok || !['backup', 'status_only'].includes(result.metadata?.conversationContinuity?.state)) {
    throw Object.assign(new Error('Unverified voice relay result'), { code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
  }
  return result;
}

module.exports = { tryVoiceRelay };
