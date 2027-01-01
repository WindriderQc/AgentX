'use strict';
const { SURFACES, catalogFor, defaultsFor } = require('./catalog');
const CONTRACT = 'agentx.conversation-preferences/v1';
const invalid = message => Object.assign(new Error(message), { statusCode: 400, code: 'CONVERSATION_PREFERENCES_INVALID' });
const conflict = () => Object.assign(new Error('Ces réglages ont changé dans un autre onglet. Recharge avant de les enregistrer.'), { statusCode: 409, code: 'CONVERSATION_PREFERENCES_CONFLICT' });
function validValue(field, value) {
  if (!field) return false;
  switch (field.type) {
    case 'number': return Number.isFinite(value) && value >= field.min && value <= field.max
      && (field.step !== 1 || Number.isInteger(value));
    case 'enum': return field.choices.some(choice => choice.value === value && !choice.disabled);
    case 'text': return typeof value === 'string' && Boolean(value.trim()) && value.length <= field.maxLength;
    default: return typeof value === 'boolean';
  }
}
function createConversationPreferences({ Model = require('../../../models/ConversationPreferences'), env = process.env } = {}) {
  let indexes;
  function forOwner({ ownerId, surface, defaults = {}, switches = [] }) {
    if (typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 200 || !SURFACES.includes(surface)) throw invalid('Un espace de réglages exact est requis.');
    const scope = { ownerId, surface }, catalog = [...catalogFor(surface, env), ...switches];
    const initial = { ...defaultsFor(surface, env), ...Object.fromEntries(switches.map(field => [field.key, true])), ...defaults };
    const allowed = new Map(catalog.map(item => [item.key, item]));
    const view = row => ({ contract: CONTRACT, surface, revision: row?.revision || 0, defaults: initial,
      overrides: row?.values || {}, values: { ...initial, ...row?.values }, catalog });
    async function read() { return view(await Model.findOne(scope, { changes: 0 }).lean()); }
    async function inspect() {
      const row = await Model.findOne(scope).lean();
      return { ...view(row), changes: row?.changes || [] };
    }
    async function save(body) {
      if (!body || Object.keys(body).some(key => !['revision', 'values'].includes(key)) || !Number.isSafeInteger(body.revision) || body.revision < 0
        || !body.values || typeof body.values !== 'object' || Array.isArray(body.values)) throw invalid('Les réglages et leur version sont requis.');
      for (const [key, value] of Object.entries(body.values)) {
        if (!validValue(allowed.get(key), value)) throw invalid('Une option est inconnue, indisponible ou sa valeur est invalide.');
      }
      if (Model.createIndexes) await (indexes ||= Model.createIndexes().catch(error => { indexes = null; throw error; }));
      // Record only reversible typed overrides. Never copy free-form instructions.
      const prior = await read();
      if (prior.revision !== body.revision) throw conflict();
      const deltas = [];
      for (const field of catalog) {
        const key = field.key, from = prior.overrides[key] ?? null, to = body.values[key] ?? null;
        if (from === to || field.type === 'text') continue;
        if (from !== null && !validValue(field, from)) continue;
        deltas.push({ key, from, to, revision: body.revision + 1, at: new Date() });
      }
      let row;
      try {
        row = await Model.findOneAndUpdate({ ...scope, revision: body.revision || { $exists: false } },
          { $set: { ...scope, values: body.values, revision: body.revision + 1 },
            ...(deltas.length && { $push: { changes: { $each: deltas, $slice: -100 } } }) },
          { new: true, upsert: body.revision === 0, runValidators: true, setDefaultsOnInsert: true }).lean();
      } catch (error) { if (error.code === 11000) throw conflict(); throw error; }
      if (!row) throw conflict();
      return view(row);
    }
    return Object.freeze({ read, save, inspect });
  }
  return Object.freeze({ forOwner });
}
module.exports = { CONTRACT, createConversationPreferences, validValue };
