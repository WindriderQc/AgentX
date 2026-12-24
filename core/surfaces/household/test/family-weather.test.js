'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFamilyWeather, familyWeatherReading } = require('../family-weather');
const familyWeatherContext = async (...args) => (await readFamilyWeather(...args)).text;
const { createFamilyAmbient } = require('../family-ambient');
const { harness } = require('./fixtures/persona-journey.cjs');
const { runLocalConversation } = require('../conversation-inference');

test('screen and conversation share one cached weather read, never the operations snapshot', async () => {
  let calls = 0;
  const now = new Date();
  const ambient = createFamilyAmbient({ now: () => now, fetchData: async path => {
    calls++; assert.equal(path, '/api/v1/livedata/ec-weather');
    return { response: { ok: true }, body: { status: 'success', data: { fetchedAt: now.toISOString(),
      current: { condition: 'Nuageux', temperatureC: 0, windKmh: 12, privateField: 'private-sentinel' } } } };
  } });
  assert.equal((await ambient.weather()).temperatureC, 0);
  const context = await familyWeatherContext(ambient, { now });
  assert.match(context, /Environnement Canada/); assert.match(context, /"temperatureC":0/);
  assert.match(context, /not a forecast/); assert.doesNotMatch(context, /private-sentinel/);
  assert.equal(calls, 1);
});

test('stale, missing, future and failed weather never become current conditions', async () => {
  for (const fetchedAt of [null, 'invalid', '2000-01-01', '2099-01-01']) {
    const context = await familyWeatherContext({ weather: async () => ({ fetchedAt, temperatureC: 99 }) });
    assert.match(context, /unavailable or outdated/); assert.doesNotMatch(context, /99/);
  }
  assert.match(await familyWeatherContext({ weather: async () => { throw Error('offline'); } }), /unavailable/);
  assert.match(await familyWeatherContext(null), /unavailable/);
});

for (const backend of ['agentx', 'openclaw']) test('dated family weather reaches the ' + backend + ' turn and personal principal, never a reader turn', async () => {
  let reads = 0;
  const ambient = { weather: async () => { reads++; return { fetchedAt: new Date().toISOString(), temperatureC: 4.5, condition: 'Nuageux' }; } };
  const family = harness({ packId: 'kidx_nestor', backend, ambient });
  await family.turn('Quelle est la météo?', 'voice');
  assert.match(family.sent[0].request, /"temperatureC":4.5/);
  assert.doesNotMatch(family.sent[0].prefix, /"temperatureC"/);
  for (const packId of ['personal_operator', 'kidx_reader']) {
    const other = harness({ packId, backend, ambient }); await other.turn('Bonjour', 'voice');
    if (packId === 'personal_operator') assert.match(other.sent[0].request, /Household weather/);
    else assert.doesNotMatch(other.sent[0].request, /Household weather/);
  }
  assert.equal(reads, 2);
});

test('local guardian keeps the supplied weather and reports actual execution before reply parsing', async () => {
  let evidence;
  const request = { backend: 'agentx', session: { packId: 'kidx_nestor', modeId: 'chat' },
    pack: { childSafe: true, id: 'kidx_nestor', taskType: 'test' }, text: 'La météo?', history: [],
    agentxInstructions: 'Family instructions', familyWeatherContext: 'Dated weather: 4.5 C', onExecution: value => { evidence = value; } };
  const result = await runLocalConversation({ request, prepared: [], env: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' },
    inference: { conversation: async (_body, options) => {
      assert.match(options.familyInstructions, /Dated weather: 4.5 C/);
      assert.match(options.familyInstructions, /Household clock observed/);
      return { ok: true, body: { response: 'Il fait 4,5 degrés.' }, metadata: { model: 'synthetic-guardian',
        conversationContinuity: { state: 'backup', reason: 'primary_busy', model: 'synthetic-guardian' } } };
    } } });
  assert.equal(evidence.model, 'synthetic-guardian'); assert.equal(evidence.continuity.reason, 'primary_busy');
  assert.equal(result.tools.conversationRelay.role, 'relay');
});

test('weather observation and retrieval get separate local times across a date boundary', async () => {
  const now = new Date('2026-02-04T03:15:00Z');
  const ambient = { weather: async () => ({ fetchedAt: now.toISOString(), observedAt: '2026-02-04T02:00:00Z', temperatureC: -2 }) };
  const context = await familyWeatherContext(ambient, { now, timeZone: 'America/New_York' });
  assert.match(context, /"timeZone":"America\/New_York"/);
  assert.match(context, /"observedAtLocal":"2026-02-03 21:00"/);
  assert.match(context, /"fetchedAtLocal":"2026-02-03 22:15"/);
  assert.match(context, /"observationAgeMinutes":75/);
  assert.match(context, /Never read a raw UTC Z timestamp as local time/);
  assert.match(context, /"observationStatus":"recent"/);
  assert.match(context, /lead with the temperature and conditions/);
  assert.doesNotMatch(context, /start the spoken reply with|D’après le relevé/);
});

test('an expired observation preserves its local date and minutes for an explicit time question', async () => {
  const now = new Date('2026-02-04T03:15:00Z');
  const context = await familyWeatherContext({ weather: async () => ({
    fetchedAt: now.toISOString(), observedAt: '2026-02-03T02:30:00Z', temperatureC: -2
  }) }, { now, timeZone: 'America/New_York' });
  assert.match(context, /"observedAtLocal":"2026-02-02 21:30"/);
  assert.match(context, /"observationStatus":"expired"/);
  assert.match(context, /current conditions cannot be confirmed/);
});

test('unknown observation time never borrows the fresh retrieval time for the spoken introduction', async () => {
  const now = new Date('2026-02-04T03:15:00Z');
  const context = await familyWeatherContext({ weather: async () => ({
    fetchedAt: now.toISOString(), temperatureC: 2
  }) }, { now, timeZone: 'America/New_York' });
  assert.match(context, /"observedAtLocal":null/);
  assert.match(context, /"observationStatus":"undated"/);
});

test('the spoken observation hour uses the timezone offset at observation, including a DST transition', async () => {
  const now = new Date('2026-03-08T07:30:00Z');
  const context = await familyWeatherContext({ weather: async () => ({
    fetchedAt: now.toISOString(), observedAt: '2026-03-08T06:30:00Z', temperatureC: 2
  }) }, { now, timeZone: 'America/New_York' });
  assert.match(context, /"observedAtLocal":"2026-03-08 01:30"/);
  assert.match(context, /"observationAgeMinutes":60/);
});

test('fresh but empty or direction-only readings disclose missing conditions', async () => {
  const now = new Date();
  for (const current of [{}, { condition: '   ' }, { windDirection: 'N' },
    { temperatureC: null, windKmh: NaN, gustKmh: Infinity }]) {
    const ambient = createFamilyAmbient({ now: () => now, fetchData: async () => ({
      response: { ok: true }, body: { status: 'success', data: { fetchedAt: now.toISOString(), current } }
    }) });
    const context = await familyWeatherContext(ambient, { now });
    assert.match(context, /no usable current conditions/);
    assert.doesNotMatch(context, /supplied conditions/);
  }
});

test('zero and partial measurements remain usable and timestamps mean retrieval only', async () => {
  const now = new Date();
  for (const current of [{ temperatureC: 0 }, { windKmh: 0 }, { gustKmh: 0 }, { condition: 'Nuageux' }]) {
    const context = await familyWeatherContext({ weather: async () => ({ fetchedAt: now.toISOString(), ...current }) }, { now });
    assert.match(context, /supplied conditions/);
    assert.match(context, /retrieval timestamp/);
    assert.match(context, /not an observation time/);
    assert.doesNotMatch(context, /no usable/);
  }
});

test('automatic context uses the exact source_read observation projection', async () => {
  const { forAudience } = require('../../../src/services/livingSourceService');
  const now = new Date('2026-03-15T12:00:00Z');
  for (const observedAt of ['2026-03-14T12:00:00Z', '2099-01-01T00:00:00Z', 'invalid', null]) {
    const ambient = { weather: async () => ({ fetchedAt: now.toISOString(), observedAt, temperatureC: 4 }) };
    const context = await familyWeatherContext(ambient, { now });
    const explicit = await forAudience('household', { ambient, now: () => now }).read({ source: 'weather' });
    assert.ok(context.includes(JSON.stringify({ ...explicit.data, freshness: explicit.freshness })));
    assert.match(context, /Do not present an old or undated observation as current/);
    assert.match(context, /current observation freshness is not established/);
    assert.doesNotMatch(context, /These are current conditions/);
    if (observedAt === '2026-03-14T12:00:00Z') assert.match(context, /"observationAgeMs":86400000/);
    else {
      assert.match(context, /"observedAt":null/);
      assert.match(context, /"observationAgeMs":null/);
    }
  }
});

for (const packId of ['personal_operator', 'kidx_nestor']) {
  for (const backend of ['agentx', 'openclaw']) {
    test(packId + ' ' + backend + ' receives old or unknown observation evidence without current-weather claims', async () => {
      for (const observedAt of ['2000-01-01T00:00:00Z', '2099-01-01T00:00:00Z', 'invalid']) {
        const ambient = { weather: async () => ({ fetchedAt: new Date().toISOString(), observedAt, temperatureC: 4 }) };
        const journey = harness({ packId, backend, ambient });
        await journey.turn('Quelle est la meteo?', 'voice');
        const request = journey.sent[0].request;
        assert.match(request, /"observationFreshness":"unknown"/);
        assert.match(request, /Do not present an old or undated observation as current/);
        assert.match(request, /current observation freshness is not established/);
        assert.doesNotMatch(request, /These are current conditions/);
        if (observedAt === '2000-01-01T00:00:00Z') {
          assert.match(request, /"observedAt":"2000-01-01T00:00:00.000Z"/);
          assert.match(request, /"observationAgeMs":[1-9][0-9]+/);
        } else assert.match(request, /"observedAt":null/);
      }
    });
  }
}

test('a sufficient observation covers the exact wind measurement only within its freshness window', () => {
  const now = new Date('2026-06-01T13:00:00Z');
  const weather = { fetchedAt: now.toISOString(), observedAt: '2026-06-01T12:00:00Z', condition: 'Nuageux', temperatureC: 0 };
  const covers = (value, currentQuestion) => Boolean(familyWeatherReading(value, { now, currentQuestion }).coveredWeather);
  assert.equal(covers(weather, 'quelle meteo'), true);
  assert.equal(covers(weather, 'est ce qu il vente'), false);
  assert.equal(covers({ ...weather, windKmh: 0 }, 'est ce qu il vente'), true);
  assert.equal(covers({ ...weather, observedAt: '2026-06-01T13:00:30Z' }, 'quelle meteo'), false);
  assert.equal(covers({ ...weather, observedAt: null }, 'quelle meteo'), false);
  assert.equal(covers({ ...weather, fetchedAt: '2026-06-01T12:00:00Z' }, 'quelle meteo'), false);
});

test('the fallback keeps decimals, sign and the requested wind measurement in the spoken language', () => {
  const { projectionFor } = require('../family-weather-speech');
  const reading = { temperatureC: -0.3, condition: 'Nuageux' };
  const project = projectionFor(reading, 'fr');
  const expected = 'Il fait moins 0,3 degré Celsius. Nuageux.';
  for (const text of ['', 'Je te propose ce contenu à l’écran.', 'Je n’ai pas un seul chiffre en degrés à te donner.',
    'Il fait trente degrés.', 'À moins 0,3 pendant le trajet, il fait 8 degrés.', 'Il fait 0,3 degré.',
    'Il fait moins 0,3 degré Fahrenheit.']) assert.equal(project(text), expected);
  for (const text of ['Il fait −0,3 °C, tu peux sortir !', 'Il fait moins 0,3 degré et le ciel est nuageux.']) {
    assert.equal(project(text), text);
  }
  assert.equal(projectionFor({ ...reading, temperatureC: 14 }, 'fr')('Il fait quatorze degrés, bon matin !'),
    'Il fait quatorze degrés, bon matin !');
  assert.equal(projectionFor(null, 'fr'), null);
  const wind = projectionFor({ ...reading, windKmh: 12 }, 'en');
  assert.equal(wind('It is minus 0.3 degrees Celsius.'), 'It is minus 0.3 degrees Celsius. Cloudy skies. The wind speed is 12 kilometres per hour.');
  const normal = 'The wind is twelve kilometres per hour.';
  assert.equal(wind(normal), normal);
  assert.match(projectionFor({ temperatureC: 0, condition: 'Pluie', windKmh: 0 }, 'fr')(''), /0 degré Celsius\. Pluie\. Le vent souffle à 0 kilomètre à l’heure/);
});

test('a combined weather reply keeps the local observation time across speech repairs and busy fallback', () => {
  const { projectionFor, busyReply } = require('../family-weather-speech');
  const now = new Date('2026-02-04T03:15:00Z');
  const { coveredWeather } = familyWeatherReading({
    temperatureC: -2, condition: 'Nuageux', observedAt: '2026-02-04T02:07:00Z', fetchedAt: now.toISOString()
  }, { now, timeZone: 'America/New_York', currentQuestion: 'quel temps fait il', includeTime: true });
  const project = projectionFor({ ...coveredWeather, prepared: true }, 'fr');
  const expected = 'Il fait moins 2 degrés Celsius. Nuageux. Le relevé date de 21 h 07.';
  for (const missing of ['Il fait moins 2 degrés.', 'Le relevé date de 21 h 07.', 'Il fait moins 2 degrés à 22 h 15.']) {
    assert.equal(project(missing), expected);
  }
  const answer = 'À 21:07, il faisait moins deux degrés avec un ciel couvert.';
  assert.equal(project(answer), answer);
  assert.equal(busyReply({ observation: coveredWeather }, null, 'fr'), expected);
});

test('prepared weather repairs refusals and contradictory measurements without replacing the principal’s own answer', () => {
  const { projectionFor } = require('../family-weather-speech');
  const reading = { temperatureC: 14, condition: 'Nuageux', prepared: true };
  const french = projectionFor(reading, 'fr');
  const english = projectionFor(reading, 'en');
  for (const text of ['Le ciel est couvert. Pense à ta veste !', 'Il fait quatorze degrés, bonne sortie !']) {
    assert.equal(french(text), text);
  }
  for (const text of ['', 'Je ne peux pas accéder à la météo.', 'Je n’ai pas le relevé.', 'La météo est indisponible.',
    'Il fait moins quatorze degrés.', 'Je vois 99 °C sur l’écran.']) {
    assert.equal(french(text), 'Il fait 14 degrés Celsius. Nuageux.');
  }
  assert.equal(english('Cloudy skies. Bring a jacket.'), 'Cloudy skies. Bring a jacket.');
  for (const text of ['I can’t check that right now.', 'Weather is unavailable.', 'It is 14 degrees Fahrenheit.']) {
    assert.match(english(text), /^It is 14 degrees Celsius\./);
  }
});
