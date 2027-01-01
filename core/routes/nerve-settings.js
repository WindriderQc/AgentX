'use strict';

const express = require('express');
const { registerAccess } = require('../src/services/settingsAccess');
const { createConversationPreferences, validValue } = require('../src/services/conversationPreferences/service');
const { getUserId } = require('../src/helpers/userHelpers');
const { protectedSourcesLocalOnly, nativeInputOnly } = require('../src/services/conversations/protectedSources');
const router = express.Router();
const names = ['nestor', 'family', 'images', 'playground'];
const preferences = createConversationPreferences();
const conflict = () => Object.assign(new Error(), { status: 409 });
const refuse = () => Object.assign(new Error(), { status: 400 });
const receipts = () => require('mongoose').connection.db.collection('nerve_schedule_receipts');

function binding(req, res, name) {
  if (!names.includes(name)) throw refuse();
  if (name === 'playground') return { service: preferences.forOwner({ ownerId: getUserId(res), surface: name }) };
  return req.app.locals.householdSettings?.[name];
}

function policy(env) {
  const engines = require('../surfaces/household/conversation-executor');
  const local = protectedSourcesLocalOnly(env);
  let personal;
  try { personal = engines.conversationBackend(local ? null : env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND, env); }
  catch { personal = 'unavailable'; }
  let family;
  try { family = local ? 'agentx' : engines.familyConversationBackend(env) || engines.conversationBackend(null, env); }
  catch { family = 'unavailable'; }
  const familyReady = family === 'agentx' || (family === 'hermes'
    ? engines.familyConversationBackend(env) === 'hermes' && engines.configuredFamilyHermes(env)
    : family === 'openclaw' && engines.configuredOpenClaw(env));
  if (personal === 'openclaw' && !engines.configuredOpenClaw(env)) personal = 'unavailable';
  return { local, personal, family, explicit: nativeInputOnly('hermes', env), familyReady,
    browserSpeech: engines.browserSpeechFallback(env) };
}

async function inspect(req, res, name) {
  try {
    const view = await binding(req, res, name).service.inspect();
    const fields = view.catalog.filter(f => f.type !== 'text').map(field => ({
      ...field, value: view.values[field.key], initial: view.defaults[field.key],
      overridden: Object.hasOwn(view.overrides, field.key)
    }));
    return { name, revision: view.revision, fields, changes: view.changes || [] };
  } catch { return { name, unavailable: true, fields: [], changes: [] }; }
}

function jobProjection(snapshot, job) {
  const source = snapshot.sources.find(s => s.id === job.owner);
  const stale = Boolean(!source?.available || source.stale || job.stale);
  const allowed = Boolean(snapshot.operationsAvailable && !stale && !job.declared && job.owner === 'operations');
  const blocked = job.kind === 'scheduled-report' && job.legacyTask && !job.enabled;
  const cadence = allowed && !!job.schedule?.timezone && !['gmail-triage', 'memory-review-synthesis', 'local-wrapper', 'scheduled-report'].includes(job.kind);
  const { id, owner, name, enabled, state, nextRunAt, schedule, lastSuccessAt } = job;
  return { id, owner, name, enabled, state, nextRunAt, lastSuccessAt, schedule, stale,
    toggle: allowed && !blocked, cadence };
}

registerAccess(router);

function destinations(req, res) {
  const { playgroundConfiguration } = require('../src/ui/playgroundConfiguration');
  const { publicUrls, agentxProfile } = req.app.locals;
  const { navAllowedRoute, trustedRuntimeNavItems } = res.locals;
  const groups = playgroundConfiguration({ publicUrls, agentxProfile, navAllowedRoute, trustedRuntimeNavItems });
  const seen = new Set();
  return groups.flatMap(group => group.entries.flatMap(({ id, href, label, embedded }) => {
    if (!href || id === 'nerve-center' || seen.has(href)) return [];
    let url;
    try { url = new URL(href, 'https://agentx.invalid'); } catch { return []; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return [];
    seen.add(href);
    return [{ id, href, label, embedded, group: group.label }];
  }));
}

router.get('/', async (req, res) => {
  try {
    const env = req.app.locals.agentxConversationEnv || process.env;
    const scopes = await Promise.all(names.map(name => inspect(req, res, name)));
    res.json({ ok: true, data: { scopes, destinations: destinations(req,res), policy: policy(env), generatedAt: new Date(),
      expiresAt: res.locals.settingsGrant?.expiresAt || null } });
  } catch { res.sendStatus(503); }
});

// Recompute only public engine decisions on a detached copy. No transport,
// environment mutation or service reconfiguration in this simulation.
const simulationKeys = new Map([
  ['HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY', ['true','false']],
  ['HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY', ['true','false']],
  ['HOUSEHOLD_CONVERSATION_RELAY_ENABLED', ['true','false']],
  ['HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND', ['agentx','hermes','auto','opencode','openclaw']],
  ['HOUSEHOLD_FAMILY_CONVERSATION_BACKEND', ['agentx','hermes','openclaw']],
  ['HOUSEHOLD_BROWSER_STT_FALLBACK', ['true','personal','false']]
]);
router.post('/simulate', (req, res) => {
  const { key, value } = req.body || {};
  if (!simulationKeys.get(key)?.includes(value)) return res.sendStatus(400);
  try {
    const env = req.app.locals.agentxConversationEnv || process.env;
    res.json({ data: policy({ ...env, [key]: value }) });
  } catch { res.sendStatus(503); }
});

router.get('/jobs', async (req, res) => {
  try {
    const snapshot = await req.app.locals.settingsOperations.read();
    const changes = await receipts().find({}, { projection: { _id: 0 } }).sort({ at: -1 }).limit(100).toArray();
    res.json({ ok: true, data: { revision: snapshot.revision, observedAt: snapshot.observedAt, changes,
      jobs: snapshot.jobs.map(job => jobProjection(snapshot, job)) } });
  } catch { res.sendStatus(503); }
});

// A preview never writes. On confirmation, re-resolve the exact same scope,
// policy and revision. The native revision check remains authoritative.
async function preference(req, res, input, commit) {
  const { scope, key, value, revision } = input;
  const target = binding(req, res, scope);
  if (!target) throw conflict();
  const view = await target.service.inspect();
  if (view.revision !== revision) throw conflict();
  const field = view.catalog.find(f => f.key === key);
  if (!field || field.unavailable || field.type === 'text' || value !== null && !validValue(field, value)) throw refuse();
  const values = { ...view.overrides };
  if ((values[key] ?? null) === value) throw refuse();
  if (value === null) delete values[key];
  else values[key] = value;
  const plan = { scope, key, revision, from: view.values[key], to: value ?? view.defaults[key], reset: value === null };
  if (!commit) return plan;
  const result = await target.service.save({ revision, values });
  await target.onSaved?.();
  return { ...plan, revision: result.revision };
}

function cadenceOf(schedule) {
  const { type, timezone, at, weekday, minutes } = schedule;
  if (type === 'interval') return { type, timezone, minutes };
  return type === 'weekly' ? { type, timezone, at, weekday } : { type, timezone, at };
}

async function operation(req, input, commit) {
  const { key, revision, value } = input;
  const api = req.app.locals.settingsOperations;
  const snapshot = await api.read();
  if (!Number.isSafeInteger(revision) || snapshot.revision !== revision) throw conflict();
  const job = snapshot.jobs.find(j => j.id === key);
  if (!job) throw conflict();
  const rights = jobProjection(snapshot, job);
  const toggle = typeof value === 'boolean';
  const field = toggle ? 'enabled' : 'schedule';
  if (toggle) {
    if (!rights.toggle || value === job.enabled) throw refuse();
  } else {
    if (!rights.cadence || !value || !['daily', 'weekdays', 'weekly', 'interval'].includes(value.type)
      || value.timezone !== job.schedule?.timezone || Object.keys(value).some(k => !Object.hasOwn(cadenceOf(value), k))
      || (value.type === 'interval' ? !Number.isSafeInteger(value.minutes) || value.minutes < 5 || value.minutes > 1440
        : typeof value.at !== 'string' || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(value.at))
      || value.type === 'weekly' && (!Number.isInteger(value.weekday) || value.weekday < 0 || value.weekday > 6)) throw refuse();
  }
  const from = toggle ? job.enabled : cadenceOf(job.schedule);
  if (!toggle && JSON.stringify(from) === JSON.stringify(cadenceOf(value))) throw refuse();
  const plan = { scope: 'jobs', key, revision, field, from, to: value };
  if (!commit) return plan;
  const result = await api.patch(key, { revision, [field]: value });
  if (result?.jobId !== key || !Number.isSafeInteger(result.revision) || result.revision <= revision) {
    throw new Error('Unconfirmed native change');
  }
  const confirmed = { ...plan, revision: result.revision, at: new Date() };
  try { await receipts().insertOne({ ...confirmed }); }
  catch { confirmed.auditUnavailable = true; }
  return confirmed;
}

for (const action of ['preview', 'apply']) {
  router.post('/' + action, async (req, res) => {
    try {
      const input = req.body;
      const commit = action === 'apply';
      if (!input || typeof input.key !== 'string' || !Number.isSafeInteger(input.revision) ||
          Object.keys(input).some(k => !['key','scope','value','revision','confirmed'].includes(k)) ||
          commit && input.confirmed !== true) throw refuse();
      const plan = input.scope === 'jobs' ? await operation(req, input, commit)
        : await preference(req, res, input, commit);
      res.json({ ok: true, data: plan });
    } catch (error) {
      const status = error.statusCode || error.status;
      res.sendStatus([400, 403, 409, 422].includes(status) ? status : 503);
    }
  });
}

module.exports = router;
