'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { livingSourceContext, prepareLivingSourceContext } = require('../living-source-context');
const { projectWeather } = require('../../../src/services/livingSourceWeather');
const { createFamilyAmbient } = require('../family-ambient');

const initial = {
  pack: { id: 'family', childSafe: true }, familyPackId: 'family',
  backend: 'agentx', channel: 'voice',
  sources: { forAudience: () => ({ catalogue: () => ({ sources: [] }) }) }
};

test('unrelated local Famille turns finish context while one expired weather refresh is held', async () => {
  let now = new Date(Date.now() - 600001), started = 0, callback;
  const ambient = createFamilyAmbient({
    now: () => now,
    nodeHints: [], observer: async () => null, issPasses: async () => null,
    fetchData: async (path, opts) => {
      assert.equal(path, '/api/v1/livedata/ec-weather');
      assert.equal(opts.timeoutMs, 8000);
      started++;
      if (started === 2) await new Promise(resolve => { callback = resolve; });
      return { response: { ok: true }, body: { status: 'success', data: {
        fetchedAt: now.toISOString(), observedAt: now.toISOString(),
        current: { temperatureC: started === 1 ? 9 : 13, observedAt: now.toISOString() }
      } } };
    }
  });
  assert.equal((await ambient.weather()).temperatureC, 9);
  now = new Date(now.getTime() + 600001);
  const ordinary = ['Quelle heure est-il?', 'Raconte-moi une histoire.', 'Présente ma prévision de budget.', 'Et là?',
    'Raconte-moi une histoire sur la météo.', 'Explique la science de la météo.',
    'Météo à Montréal?', 'Quelle météo il fait à Paris ?', 'Quelle météo fait-il dehors en décembre ?',
    'Explique-moi quelle météo il fait dehors.', 'What causes the weather to change?', 'Can you tell me the weather in Montreal?',
    'Ne lance pas la météo.', 'Météo de la journée du mariage?'];
  for (const userText of ordinary) {
    // Exact assertion before any refresh: unrelated speech cannot initiate one.
    const result = await Promise.race([
      livingSourceContext({ ...initial, ambient, userText }),
      new Promise(resolve => setImmediate(() => resolve(null)))
    ]);
    assert.ok(result, 'ordinary turn must resolve without requiring weather I/O');
    assert.doesNotMatch(result, /Household weather|"temperatureC":9/);
  }
  assert.equal(started, 1);
  let explicitComplete = false;
  const explicit = livingSourceContext({ ...initial, ambient, userText: 'Quelle est la météo?' })
    .then(result => { explicitComplete = true; return result; });
  const publicAmbient = ambient.snapshot();
  assert.equal(started, 2);
  // Give both calls one event-loop turn; neither may join the deferred refresh.
  for (const userText of ordinary) {
    const result = await Promise.race([
      livingSourceContext({ ...initial, ambient, userText }),
      new Promise(resolve => setImmediate(() => resolve(null)))
    ]);
    assert.ok(result);
    assert.doesNotMatch(result, /Household weather|"temperatureC":9/);
  }
  assert.equal(explicitComplete, false);
  assert.equal(started, 2);
  callback();
  assert.match(await explicit, /"temperatureC":13/);
  assert.equal((await publicAmbient).weather.temperatureC, 13);
  assert.equal(started, 2);
});

test('explicit weather still uses current source freshness, including French and English', async () => {
  let reads = 0;
  const ambient = { weather: async () => {
    reads++;
    return { fetchedAt: '2000-01-01T00:00:00.000Z', temperatureC: 99 };
  } };
  const questions = ['La météo?', 'Quel temps fait-il?', 'Est-ce qu’il pleut?', 'Il fait combien dehors?',
    'Il fait quel temps?', 'Quelle température dehors?', 'Is it snowing?', 'What’s the temperature?', 'How cold is it?', 'What is the weather?', 'Nestor, peux-tu me dire il fait combien dehors?',
    'Y fait combien dehors?', 'Il fait quelle température ici ?', 'Quelle température fait-il présentement ?',
    'Il pleut-tu dehors?', 'Il neige-tu présentement?', 'Quelle est la météo aujourd’hui?'];
  for (const userText of questions) {
    const result = await livingSourceContext({ ...initial, ambient, userText });
    assert.match(result, /current conditions are unavailable or outdated/);
    assert.doesNotMatch(result, /"temperatureC":99/);
  }
  assert.equal(reads, questions.length);
});

test('a polite request for outdoor weather reads current conditions on a cold cache', async () => {
  let reads = 0, forecasts = 0;
  const observedAt = new Date().toISOString();
  const ambient = {
    peekWeather: () => null,
    weather: async () => { reads++; return { observedAt, fetchedAt: observedAt, temperatureC: 14 }; },
    forecastTomorrow: async () => { forecasts++; return null; }
  };
  const context = userText => livingSourceContext({ ...initial, ambient, userText });
  for (const unrelated of ['Est-ce que tu peux me dire la météo extérieure à Paris?',
    'Est-ce que tu peux me dire comment on prévoit la météo?', 'Est-ce que tu peux me dire une blague?']) {
    assert.doesNotMatch(await context(unrelated), /Household weather/);
  }
  assert.match(await context('La météo demain?'), /Household forecast/);
  assert.equal(forecasts, 1);
  assert.equal(reads, 0);
  for (const current of ['Quelle est la météo?', 'Est-ce que tu peux me dire la météo extérieure?']) {
    assert.match(await context(current), /"temperatureC":14/);
  }
  assert.equal(reads, 2);
  assert.equal(forecasts, 1);
});

test('scope remains limited to the local Famille voice principal', async () => {
  let reads = 0;
  const ambient = { weather: async () => { reads++; return null; } };
  const common = { ...initial, ambient, userText: 'Bonjour' };
  for (const options of [{ channel: 'text' }, { backend: 'openclaw' }, { guardian: true },
    { pack: { id: 'personal_operator' }, session: { scopeId: 'personal' } }]) {
    assert.match(await livingSourceContext({ ...common, ...options }), /Household weather/);
  }
  assert.equal(reads, 4);
  for (const options of [{ member: {} }, { consult: true }, { isLlmX: true }]) {
    assert.equal(await livingSourceContext({ ...common, ...options }), '');
  }
  assert.equal(reads, 4);
});

test('short follow-up uses only hot, independently fresh and dated observations without I/O', async () => {
  const now = new Date();
  const iso = (delta = 0) => new Date(now.getTime() + delta).toISOString();
  const values = [
    [iso(-60000), true], [iso(-30 * 60000 - 2000), false], [iso(60000), false], [null, false]
  ];
  for (const [observedAt, accepted] of values) {
    let reads = 0;
    const ambient = createFamilyAmbient({
      now: () => now, nodeHints: [],
      fetchData: async () => {
        reads++;
        return { response: { ok: true }, body: { status: 'success', data: {
          fetchedAt: iso(), current: { temperatureC: 7, observedAt }
        } } };
      }
    });
    const common = { ...initial, ambient, userText: 'Et là?' };
    assert.doesNotMatch(await livingSourceContext(common), /Household weather/);
    assert.equal(reads, 0);
    await ambient.weather();
    const followup = await livingSourceContext(common);
    if (accepted) {
      assert.match(followup, /"temperatureC":7/);
      assert.match(followup, /never substitute it for observedAt/);
    } else assert.doesNotMatch(followup, /Household weather/);
    assert.doesNotMatch(await livingSourceContext({ ...common, userText: 'Raconte-moi une histoire.' }), /Household weather/);
    assert.equal(reads, 1);
  }
});

for (const prepared of [false, true]) {
  test('hourly observations cover spoken weather and anchored follow-ups only, prepared=' + prepared, async () => {
    const now = new Date();
    const ago = minutes => new Date(+now - minutes * 60000).toISOString();
    const measurement = { temperatureC: 14, condition: 'Nuageux' };
    const expected = prepared ? { ...measurement, prepared: true } : measurement;
    const screenReading = prepared ? { ...expected, requireMeasurement: true } : expected;
    const valid = { ...measurement, observedAt: ago(47), fetchedAt: ago(1) };
    let reads = 0;
    const context = (userText, previous = '', reading = valid) => prepareLivingSourceContext({
      ...initial, userText, history: [{ role: 'user', content: previous }], requestAt: now,
      sourceReadEnabled: prepared, env: { HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: String(prepared) },
      ambient: {
        weather: async () => { reads++; return reading; },
        peekWeather: () => reading,
        preparedWeather: async () => ({ current: projectWeather(reading, now) })
      }
    });
    const first = 'Y fait combien dehors ?';
    const combined = 'Quelle température fait-il ici, et à quelle heure remonte la mesure ?';
    for (const text of ['Et là ?', 'Et maintenant ?', 'Et dehors ?', 'Et celle que tu vois à l’écran ?']) {
      assert.deepEqual((await context(text, first)).coveredWeather, text.includes('écran') ? screenReading : expected);
      assert.equal((await context(text, 'L’écran est allumé.')).coveredWeather, null);
      assert.equal((await context(text, 'La météo demain ?')).coveredWeather, null);
    }
    const compoundQuestions = [combined, 'La météo qu’il fait dehors et de quand date l’observation ?',
      'La météo que tu fais ici, puis le relevé date de quand ?', 'Il pleut et de quelle heure tu as l’observation ?',
      'Donne-moi la température actuelle et l’heure du relevé.'];
    const followups = ['Puis la température que tu vois à l’écran ?', 'Lis-moi celle affichée sur l’écran.',
      'Et puis, lis-moi celle qui est indiquée à l’écran.', 'Pis celle que tu vois sur l’écran ?',
      'Merci, puis quelle température est affichée à l’écran ?'];
    const unrelated = ['La météo à Paris et de quand date le relevé ?', 'La météo demain et de quand date le relevé ?',
      'Quel temps fait-il et à quelle heure est le repas ?', 'Pas la météo et de quand date la mesure ?', 'Une photo ?'];
    for (const text of followups) {
      for (const previous of compoundQuestions) assert.deepEqual((await context(text, previous)).coveredWeather, screenReading);
      for (const previous of unrelated) assert.equal((await context(text, previous)).coveredWeather, null);
    }
    for (const fragment of ['Merci, puis euh ben tu vois à l’écran ?', 'Et tu vois sur l’écran ?']) {
      const ambiguous = await context(fragment, combined);
      assert.equal(ambiguous.coveredWeather, null);
      assert.match(ambiguous.text, /ask one short question/);
      assert.doesNotMatch(ambiguous.preparedRelayContext || ambiguous.relayWeatherContext, /temperatureC/);
      for (const previous of unrelated) assert.doesNotMatch((await context(fragment, previous)).text, /ask one short question/);
    }
    for (const text of [...unrelated, 'Et la météo de demain à l’écran ?', 'La météo demain ?', 'L’écran est trop clair.',
      'Dis-moi ce que tu vois à l’écran.', 'Et quel film tu vois à l’écran ?', 'Et la photo que tu vois à l’écran ?',
      'Puis la température à Paris à l’écran ?', 'Puis ne lis pas celle à l’écran.',
      'Je ne veux pas la météo à l’écran.', 'La météo à l’écran est jolie.', 'Il fait froid.', 'I fait combien à Paris ?']) {
      const result = await context(text, combined);
      assert.equal(result.coveredWeather, null);
      assert.doesNotMatch(result.text, /ask one short question/);
    }
    assert.equal(reads, 0, 'short follow-ups, forecasts and screen comments must not refresh current weather');
    for (const text of [first, 'I fait combien de hors ?', 'Fait-tu froid dehors ?', 'Y fait-tu chaud ?',
      'Et la météo que tu vois à l’écran ?', 'La météo affichée sur l’écran ?', 'Puis la météo à l’écran ?',
      'Lis-moi la météo affichée sur l’écran.']) {
      assert.deepEqual((await context(text)).coveredWeather, text.includes('écran') ? screenReading : expected);
    }
    for (const reading of [null, { ...valid, observedAt: ago(190) }, { ...valid, observedAt: ago(-2) },
      { ...valid, fetchedAt: ago(31) }, { ...valid, condition: '' }]) {
      for (const text of [first, combined, 'Et maintenant ?', 'Et la météo que tu vois à l’écran ?', ...followups]) {
        assert.equal((await context(text, combined, reading)).coveredWeather, null);
      }
    }
    if (prepared) assert.equal(reads, 0, 'a prepared excerpt never initiates a live weather read');
  });
}
