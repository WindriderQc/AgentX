'use strict';

const mongoose = require('mongoose');
const HostPreference = require('../../models/HostPreference');
const { draftPredictOptions, getPinnedEntries, pinNamesMatch, positiveInteger } = require('./hostPinPrimitives');

// A restore or a probe must reproduce the pinned runner's load options.
async function pinRunnerOptions(hostUrl, model) {
  // Never wait on a disconnected database: Mongoose would buffer the query.
  if (!hostUrl || !model || mongoose.connection.readyState !== 1) return {};
  try {
    const pref = await HostPreference.findOne({ hostUrl }).select('pinnedModels').maxTimeMS(1000).lean();
    const entry = getPinnedEntries(pref).find(item => pinNamesMatch(item.model, model));
    if (!entry) return {};
    const numThread = positiveInteger(entry.numThread);
    return {
      ...(numThread && { numThread }),
      ...(entry.draftNumPredict != null && { draftNumPredict: entry.draftNumPredict })
    };
  } catch {
    return {};
  }
}

async function pinNumThread(hostUrl, model) {
  return (await pinRunnerOptions(hostUrl, model)).numThread || 0;
}

async function watchdogProbeOptions(hostUrl, model, contextLength) {
  const pin = await pinRunnerOptions(hostUrl, model);
  const cpuHost = require('../helpers/hostResidency').hostResidency(hostUrl) === 'cpu';
  return {
    num_predict: 1,
    ...(model && Number.isSafeInteger(contextLength) && contextLength > 0 && { num_ctx: contextLength }),
    ...(pin.numThread && cpuHost && { num_thread: pin.numThread }),
    ...draftPredictOptions(pin)
  };
}

module.exports = { pinRunnerOptions, pinNumThread, watchdogProbeOptions };
