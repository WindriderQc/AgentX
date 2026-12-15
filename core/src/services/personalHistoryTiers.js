'use strict';

// Review tiers let the owner work through a large consolidated history by
// richness instead of one long list. A tier only selects and orders entries;
// every decision still goes through the existing revision-fenced review.
const NOT_KEPT = { souvenirNoteId: { $in: ['', null] } };
const NO_PEOPLE = { $or: [{ people: { $exists: false } }, { people: { $size: 0 } }] };
const NO_RELATED = { $or: [{ relatedSources: { $exists: false } }, { relatedSources: { $size: 0 } }] };
const CANDIDATE_FACT = { reviewState: 'candidate', kind: 'fact' };
const RICH = { ...CANDIDATE_FACT, 'people.0': { $exists: true }, eventDatePrecision: 'day' };
const POOR = { ...CANDIDATE_FACT, eventDatePrecision: { $ne: 'day' }, $and: [NO_PEOPLE, NO_RELATED] };

const TIERS = {
  // Retained by an earlier automated review: the owner has not chosen them.
  'auto-retained': { reviewState: 'retained', kind: 'fact', ...NOT_KEPT },
  rich: RICH,
  partial: { ...CANDIDATE_FACT, $nor: [
    { 'people.0': { $exists: true }, eventDatePrecision: 'day' },
    { eventDatePrecision: { $ne: 'day' }, $and: [NO_PEOPLE, NO_RELATED] }
  ] },
  poor: POOR,
  followups: { reviewState: 'candidate', kind: { $in: ['action', 'deliverable', 'invoice'] } }
};

// Contiguous groups: by exchange or by the first person named. The sample
// order follows the content hash, a stable spread across years and senders.
const ORDERS = {
  thread: { 'source.threadId': 1, sourceDate: 1, _id: 1 },
  person: { 'people.0': 1, actor: 1, sourceDate: 1, _id: 1 },
  sample: { contentHash: 1, _id: 1 }
};

function filterFor(tier, failure) {
  if (!Object.hasOwn(TIERS, tier)) throw failure(`Choose ${Object.keys(TIERS).join(', ')}`);
  return { scope: 'owner', ...TIERS[tier] };
}

function orderFor(group, failure) {
  if (group === undefined || group === '') return null;
  if (!Object.hasOwn(ORDERS, group)) throw failure(`Choose ${Object.keys(ORDERS).join(', ')}`);
  return ORDERS[group];
}

async function counts(Entry) {
  const names = Object.keys(TIERS);
  const totals = await Promise.all(names.map(name => Entry.countDocuments({ scope: 'owner', ...TIERS[name] })));
  return { authority: 'agentx.core', tiers: Object.fromEntries(names.map((name, i) => [name, totals[i]])) };
}

module.exports = { TIERS: Object.keys(TIERS), filterFor, orderFor, counts };
