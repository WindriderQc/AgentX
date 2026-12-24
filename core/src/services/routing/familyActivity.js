'use strict';

const { hostUrlKey } = require('../../../../shared/ollamaHostConfig');
const { inferenceConflict } = require('../runtimeInferenceConflict');
const { resourceTopology, resourcesFor, topologyMatches, overlaps } = require('../runtimePhysicalResources');
const { categoryFor } = require('../conversations/familyHandoff');
const { safeOccupation } = require('./conversationRelayContinuation');

// A standalone question about the current principal, never an instruction to
// inspect another person's work. Leave compound and historical requests alone.
function asksActivity(text) {
  if (typeof text !== 'string' || text.length > 140) return false;
  const question = text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/['’‐‑-]/g, ' ')
    .replace(/[,?!.\s]+$/g, '').replace(/\s+/g, ' ').trim().replace(/\bbig brain\b/g, 'bigbrain')
    .replace(/^(?:(?:est ce que )?tu peux|peux tu|pourrais tu) me dire /, '').replace(/ s il te plait$/, '');
  return /^(?:que fait|ce que fait|qu est ce que fait|qu est ce qui occupe|il fait quoi|ou en est|a quoi travaille|a quoi est occupe) bigbrain(?: en ce moment| actuellement)?$/.test(question)
    || /^qu est ce que bigbrain (?:fait|est en train de faire)(?: en ce moment| actuellement)?$/.test(question)
    || /^bigbrain,? (?:il )?(?:fait quoi|est occupe (?:a|par) quoi|travaille sur quoi)(?: en ce moment| actuellement| la)?$/.test(question)
    || /^(?:a quoi|pourquoi|par quoi) (?:est ce que )?bigbrain est(?: il)? occupe(?: en ce moment| actuellement)?$/.test(question)
    || /^(?:what (?:is|s) bigbrain (?:doing|working on|busy with)|why is bigbrain busy)(?: right now)?$/.test(question);
}

// Use the same native host and device boundaries as exclusive admission. Do
// not infer that a host is free when no positive proof of activity is found.
function categoryFromState(state, url, now = new Date(), topology = resourceTopology()) {
  if (!state || !topologyMatches(state, topology)) return 'unknown';
  const host = hostUrlKey(url), resourceIds = resourcesFor(topology, [host]);
  const related = item => overlaps(item, host, resourceIds);
  const work = (state.workloads || []).filter(related);
  const calls = (state.inferences || []).filter(related);
  const live = item => new Date(item.expiresAt) > now && item.acquiredAt && new Date(item.acquiredAt) <= now;
  if (work.some(w => !live(w) || w.recoveryOwnerId || w.cancellation || (w.recoveryState && !['PREPARED', 'MUTATING'].includes(w.recoveryState)))
    || calls.some(i => !live(i) || i.state !== 'ACTIVE')) return 'unknown';
  const failure = inferenceConflict(state, { host, resourceIds, mode: 'exclusive' }, now);
  if (failure.holder?.type === 'maintenance' && !live(state.maintenance)) return 'unknown';
  return categoryFor({ occupied: safeOccupation(failure), cause: failure.cause, holder: failure.holder });
}

async function readActivity(target) {
  const state = await require('../../../models/RuntimeCoordination').findById('runtime')
    .select('maintenance workloads inferences hostControls resourceTopologyHash').maxTimeMS(400).lean();
  return categoryFromState(state, target.hostUrl);
}
module.exports = { asksActivity, categoryFromState, readActivity };
