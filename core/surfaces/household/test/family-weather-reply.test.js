'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectWeather } = require('../../../src/services/livingSourceWeather');
const { harness } = require('./fixtures/persona-journey.cjs');

const options = { HOUSEHOLD_FAMILY_TOOLS: 'source_read', HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: 'true' };
const question = 'Pourrais-tu me donner la météo extérieure, s’il te plaît ?';

function family({ observation = {}, status, ...overrides } = {}) {
  const now = new Date(), fetchedAt = now.toISOString();
  const current = projectWeather({ observedAt: new Date(+now - 42 * 60000).toISOString(),
    fetchedAt, temperatureC: -2.4, condition: 'Bancs de brouillard', ...observation }, now);
  if (status) current.status = status;
  const forecast = { status: 'available', data: { periods: [{ period: 'Demain', short: 'Pluie' }] } };
  const reads = [];
  const ambient = { preparedWeather: async () => { reads.push('prepared'); return { current, forecast }; },
    weather: async () => { reads.push('live'); return null; } };
  const h = harness({ packId: 'kidx_nestor', backend: 'agentx', ambient, conversationEnv: options,
    response: 'Il fait moins 2,4 degrés. Ce soir, 18 degrés.\n\nDemain, un autre bulletin.', ...overrides });
  return { ...h, reads, current };
}

test('a simple spoken weather request uses one prepared observation for the answer and subsequent history', async () => {
  const h = family();
  const reply = await h.turn(question, 'voice');
  const expected = 'Il fait moins 2,4 degrés, avec des bancs de brouillard.';
  assert.equal(reply.reply.text, expected);
  assert.equal(h.turns[0].replyText, expected);
  assert.equal(h.sent.length, 0);
  assert.deepEqual(h.reads, ['prepared']);
  assert.deepEqual(h.turns[0].toolEvidence.receipts, []);
  assert.equal(h.turns[0].toolEvidence.preparedWeather.observedAt, h.current.data.observedAt);
  assert.equal(h.turns[0].toolEvidence.preparedWeather.fetchedAt, h.current.data.fetchedAt);
  await h.turn('Et demain ?', 'voice');
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.sent[0].messages.find(message => message.role === 'assistant'), { role: 'assistant', content: expected });
  assert.match(h.sent[0].messages[1].content, /Demain.*Pluie/);
});

test('short local weather respects the spoken language and preserves zero', async () => {
  for (const [text, language, expected] of [
    ['Tu peux me dire la météo dehors s’il te plaît ?', 'fr', 'Il fait 0 degré et le ciel est nuageux.'],
    ['What’s the weather outside?', 'en', 'It is 0 degrees Celsius. Cloudy skies.']
  ]) {
    const h = family({ observation: { condition: 'Nuageux', temperatureC: 0 } });
    const reply = await h.turn(text, 'voice', { language });
    assert.equal(reply.reply.text, expected);
    assert.equal(h.sent.length, 0);
  }
});

test('dated, mixed, negated, other-place and other-surface questions stay conversational', async () => {
  for (const [text, overrides, channel = 'voice'] of [
    ['Donne-moi la météo extérieure et conseille-moi un manteau.'],
    ['La météo extérieure à Paris ?'], ['La météo demain ?'], ['La météo aujourd’hui ?'],
    ['Ne me donne pas la météo.'], ['Peux-tu traduire « la météo » ?'],
    [question, {}, 'text'], [question, { packId: 'kidx_reader' }], [question, { backend: 'openclaw' }],
    [question, { conversationEnv: { HOUSEHOLD_FAMILY_TOOLS: 'source_read' } }],
    [question, { preferencesFor: () => ({ read: () => ({ values: { tool_source_read: false } }) }) }]
  ]) {
    const h = family(overrides);
    await h.turn(text, channel);
    assert.equal(h.sent.length, 1, text);
  }
});

test('a stale, partial or future observation cannot supply a direct reply', async () => {
  for (const options of [{ status: 'stale' }, { observation: { observedAt: null } }, { observation: { condition: '' } },
    { observation: { temperatureC: null } }, { observation: { observedAt: new Date(Date.now() - 4 * 3600000).toISOString() } },
    { observation: { observedAt: new Date(Date.now() + 3600000).toISOString() } }]) {
    const h = family(options);
    await h.turn(question, 'voice');
    assert.equal(h.sent.length, 1);
    assert.ok(!h.reads.includes('live'));
  }
});
