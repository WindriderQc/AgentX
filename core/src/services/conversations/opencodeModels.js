'use strict';

// Only the instance operator can add native provider/model references to the picker.
// Ordering is significant: the first entry is the default even when it is offline.
function modelChoices(env) {
  return [...new Set((env.HOUSEHOLD_OPENCODE_MODELS || '').split(',').map(key => key.trim())
    .filter(key => /^[a-zA-Z0-9_.-]+\/[^\s,]+$/.test(key)))];
}

function modelUnavailable(key) {
  return Object.assign(new Error(key ? 'Modèle OpenCode indisponible : ' + key + '. Aucun autre modèle ne sera utilisé.'
    : 'Aucun modèle OpenCode configuré pour Nestor.'), { statusCode: 503, code: 'OPENCODE_MODEL_UNAVAILABLE' });
}

function selectModel(env, requested) {
  const allowed = modelChoices(env);
  const selected = requested === undefined ? allowed[0] : requested;
  if (!allowed.includes(selected)) throw modelUnavailable(typeof selected === 'string' ? selected.slice(0, 240) : null);
  return selected;
}

function modelKey(ref) {
  return ref?.providerID && ref?.id ? ref.providerID + '/' + ref.id : '';
}

module.exports = { modelChoices, modelUnavailable, selectModel, modelKey };
