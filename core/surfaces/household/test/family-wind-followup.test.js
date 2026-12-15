'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareLivingSourceContext } = require('../living-source-context');
const { busyReply } = require('../family-weather-speech');
const { projectWeather } = require('../../../src/services/livingSourceWeather');

test('a voice wind follow-up uses only a fresh station measurement after local current weather', async () => {
  const now = new Date('2026-01-02T12:00:00Z'), fetchedAt = now.toISOString();
  const make = async (previous, question = 'Et le vent ?', windKmh = 0, age = 60, channel = 'voice') => {
    const current = projectWeather({ fetchedAt, observedAt: new Date(+now - age * 1000).toISOString(), windKmh, condition: 'Nuageux' }, now);
    const forecast = { status: 'available', data: { hourly: [{ temperatureC: 10, windKmh: 99 }] } };
    const context = await prepareLivingSourceContext({ pack: { id: 'family' }, familyPackId: 'family', backend: 'agentx',
      env: { HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: 'true' }, sourceReadEnabled: true, channel, userText: question, requestAt: now,
      ambient: { preparedWeather: async () => ({ current, forecast }) }, history: [{ role: 'user', content: previous }] });
    return busyReply(context.busyWeather, null, 'fr');
  };
  const weather = 'Quelle est la météo dehors ?';
  assert.match(await make(weather), /0 kilomètre/);
  assert.match(await make(weather, 'Et le vent ?', 17), /17 kilomètres/);
  for (const [speed, age] of [[null, 60], [-1, 60], [17, 1801], [17, -60]]) {
    assert.match(await make(weather, 'Et le vent ?', speed, age), /ne peux pas confirmer la vitesse du vent/);
  }
  for (const previous of ['La météo demain ?', 'La météo à Paris ?', 'Ouvre la station spatiale.', '']) {
    assert.equal(await make(previous), null);
  }
  assert.equal(await make(weather, 'Et le vent demain ?'), null);
  assert.equal(await make(weather, 'Et le vent ?', 17, 60, 'text'), null);
});
