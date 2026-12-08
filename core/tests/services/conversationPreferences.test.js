'use strict';
const express = require('express');
const request = require('supertest');
const Model = require('../../models/ConversationPreferences');
const { createConversationPreferences } = require('../../src/services/conversationPreferences/service');
const { catalogFor, defaultsFor } = require('../../src/services/conversationPreferences/catalog');
const { registerPreferenceRoutes } = require('../../src/services/conversationPreferences/routes');
const store = createConversationPreferences({ Model, env: {} });
const own = (surface = 'nestor', ownerId = 'synthetic-owner') => store.forOwner({ ownerId, surface });
beforeEach(async () => { await Model.deleteMany({}); });

test('environment is a bootstrap default, not a persisted preference', async () => {
  expect(defaultsFor('nestor', {})).toMatchObject({ backgroundReview: false, memoryContext: true });
  const first = await own().read(); expect(first.revision).toBe(0); expect(first.values.recapContext).toBe(true);
  expect(await Model.countDocuments()).toBe(0);
});
test('the deeper review is a personal opt-in, off by default and absent from Famille', async () => {
  expect(defaultsFor('nestor', { HOUSEHOLD_BRAIN_ENABLED: 'true' })).toMatchObject({ backgroundReview: true, deepReview: false });
  expect(catalogFor('nestor', {}).find(item => item.key === 'deepReview')).toMatchObject({ group: 'background' });
  expect(catalogFor('family', {}).some(item => item.key === 'deepReview')).toBe(false);
  expect(defaultsFor('family', {})).not.toHaveProperty('deepReview');
  expect((await own().save({ revision: 0, values: { deepReview: true } })).values.deepReview).toBe(true);
  await expect(own('family').save({ revision: 0, values: { deepReview: true } })).rejects.toMatchObject({ statusCode: 400 });
});
test('saves, reloads and resets without changing another owner or surface', async () => {
  const saved = await own().save({ revision: 0, values: { backgroundReview: false, recapContext: false } });
  expect(saved.values.backgroundReview).toBe(false); expect(saved.revision).toBe(1);
  expect((await own().read()).values.recapContext).toBe(false);
  expect((await own('nestor', 'other').read()).values.recapContext).toBe(true);
  expect((await own('playground').read()).values.historyContext).toBe(true);
  const reset = await own().save({ revision: 1, values: {} });
  expect(reset.values.recapContext).toBe(true); expect(reset.overrides).toEqual({});
});
test('two first saves and two later editors have exactly one winner', async () => {
  const first = await Promise.allSettled([own().save({ revision: 0, values: { recapContext: false } }), own().save({ revision: 0, values: { backgroundReview: false } })]);
  expect(first.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(first.find(result => result.status === 'rejected').reason.code).toBe('CONVERSATION_PREFERENCES_CONFLICT');
  const later = await Promise.allSettled([own().save({ revision: 1, values: {} }), own().save({ revision: 1, values: { recapContext: false } })]);
  expect(later.filter(result => result.status === 'fulfilled')).toHaveLength(1);
  expect(await Model.countDocuments()).toBe(1);
});
test('rejects foreign keys, malformed switches and owner selection in the body', async () => {
  for (const body of [{ revision: 0, values: { security: false } }, { revision: 0, values: { recapContext: 'false' } },
    { revision: 0, values: {}, ownerId: 'other' }, { revision: 0, values: { reviewDelaySeconds: '4' } }, { revision: -1, values: {} }, { revision: 0, values: [] }]) {
    await expect(own().save(body)).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(own('playground').save({ revision: 0, values: { unregisteredOption: false } })).rejects.toMatchObject({ statusCode: 400 });
  expect(await Model.countDocuments()).toBe(0);
});
test('every exposed optional control can be disabled and persists across factories', async () => {
  for (const surface of ['nestor', 'family', 'playground']) {
    const values = Object.fromEntries(catalogFor(surface).map(item => [item.key, ['number', 'enum'].includes(item.type) ? defaultsFor(surface, {})[item.key] : false]));
    await own(surface).save({ revision: 0, values });
    const fresh = createConversationPreferences({ Model, env: {} }).forOwner({ ownerId: 'synthetic-owner', surface });
    expect((await fresh.read()).values).toEqual(values);
  }
});
test('Nestor stores only configured inference profiles and keeps family and other surfaces independent', async () => {
  const env = { PERSONAL_CONVERSATION_WORK_MODE: 'native', PERSONAL_CONVERSATION_GUARDIAN_AGENT_ID: 'test-guardian',
    PERSONAL_CONVERSATION_WORK_AGENT_ID: 'test-worker', PERSONAL_CONVERSATION_WORK_TOKEN: 'synthetic-private-work-binding-token',
    PERSONAL_CONVERSATION_CLOUD_BOSS_MODEL: 'synthetic-cloud/deep-model', PERSONAL_CONVERSATION_CLOUD_GUARDIAN_MODEL: 'synthetic-cloud/fast-model' };
  const selected = createConversationPreferences({ Model, env }).forOwner({ ownerId: 'profile-owner', surface: 'nestor' });
  expect((await selected.read()).values.inferenceProfile).toBe('local');
  for (const [revision, value] of ['boss_cloud', 'full_cloud', 'local'].entries()) {
    expect((await selected.save({ revision, values: { inferenceProfile: value } })).values.inferenceProfile).toBe(value);
  }
  for (const value of [false, {}, 'synthetic-cloud/arbitrary-model', 'guardian_cloud']) {
    await expect(selected.save({ revision: 3, values: { inferenceProfile: value } })).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(own('nestor').save({ revision: 0, values: { inferenceProfile: 'boss_cloud' } })).rejects.toMatchObject({ statusCode: 400 });
  await expect(own('family').save({ revision: 0, values: { inferenceProfile: 'full_cloud' } })).rejects.toMatchObject({ statusCode: 400 });
  expect((await own('family').read()).catalog.some(item => item.key === 'inferenceProfile')).toBe(false);
});
test('routes bind trusted scope, signal a revision conflict, and do not cache preferences', async () => {
  const app = express(); app.use(express.json());
  registerPreferenceRoutes(app, { base: '/preferences', serviceFor: () => own() });
  const first = await request(app).get('/preferences').expect(200).expect('Cache-Control', 'private, no-store');
  expect(first.body.data.surface).toBe('nestor');
  await request(app).put('/preferences').send({ revision: 0, values: { recapContext: false } }).expect(200);
  await request(app).put('/preferences').send({ revision: 0, values: {} }).expect(409);
  await request(app).put('/preferences').send({ revision: 1, values: {}, surface: 'family' }).expect(400);
});

test('the Family editor persists reviewed tool switches beside existing settings and keeps other surfaces scoped', async () => {
  const switches = require('../../surfaces/household/family-tools').familyToolFields({ HOUSEHOLD_FAMILY_TOOLS: 'web_search' });
  const family = store.forOwner({ ownerId: 'synthetic-owner', surface: 'family', switches });
  expect((await family.read()).defaults.tool_web_search).toBe(true);
  await family.save({ revision: 0, values: { historyContext: true, tool_web_search: false } });
  expect((await family.read()).values).toMatchObject({ historyContext: true, tool_web_search: false });
  await expect(family.save({ revision: 1, values: { tool_personal_memory: true } })).rejects.toMatchObject({ statusCode: 400 });
  await expect(own('playground').save({ revision: 0, values: { tool_web_search: true } })).rejects.toMatchObject({ statusCode: 400 });
});

test('Family persists a bounded integer history budget and resets to the current default', async () => {
  const family = own('family');
  expect((await family.read()).values.historyBudgetTokens).toBe(4096);
  for (const value of [0, 255, 8193, 256.5, '512']) {
    await expect(family.save({ revision: 0, values: { historyBudgetTokens: value } })).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(own().save({ revision: 0, values: { historyBudgetTokens: 1024 } })).rejects.toMatchObject({ statusCode: 400 });
  await family.save({ revision: 0, values: { historyBudgetTokens: 1024 } });
  expect((await family.read()).values.historyBudgetTokens).toBe(1024);
  expect((await family.save({ revision: 1, values: {} })).values.historyBudgetTokens).toBe(4096);
});

test('SuperDad stores the illustration prompt, cadence, window and qualified size separately', async () => {
  const { createContextualIllustrationSettings } = require('../../src/services/conversations/contextualIllustrationSettings');
  const sizes = new Map([['768x768', { width: 768, height: 768 }], ['1024x1024', { width: 1024, height: 1024 }]]);
  const settings = createContextualIllustrationSettings({ preferenceStore: store,
    options: () => ({ intervalSeconds: 60, defaultSize: '768x768', sizes }) });
  const initial = await settings.read();
  expect(initial.values).toMatchObject({ turns: 6, intervalSeconds: 60, size: '768x768' });
  expect(initial.values.prompt).toMatch(/sujet visuel/);
  const values = { prompt: 'A fixed prompt with\\na second line', turns: 8, intervalSeconds: 90, size: '1024x1024' };
  for (const invalid of [{ prompt: ' ' }, { turns: 9 }, { intervalSeconds: 1 }, { size: '4096x4096' }]) {
    await expect(settings.save({ revision: 0, values: { ...values, ...invalid } })).rejects.toMatchObject({ statusCode: 400 });
  }
  await expect(settings.save({ revision: 0, values })).resolves.toMatchObject({ revision: 1, values });
  expect((await settings.read()).values).toEqual(values);
  await expect(settings.save({ revision: 0, values })).rejects.toMatchObject({ statusCode: 409 });
  expect((await own().read()).values).not.toHaveProperty('prompt');
  sizes.delete('1024x1024');
  expect((await settings.read()).values.size).toBe('768x768');
  expect((await settings.read()).values.prompt).toBe(values.prompt);
});
