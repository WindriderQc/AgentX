'use strict';

function validDraftNumPredict(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 32;
}

// Ollama distinguishes an omitted model default from explicitly disabling MTP.
function draftPredictOptions(entry) {
  return validDraftNumPredict(entry?.draftNumPredict) ? { draft_num_predict: entry.draftNumPredict } : {};
}

module.exports = { validDraftNumPredict, draftPredictOptions };
