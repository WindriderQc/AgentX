'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { bind } = require('../turn-tools');
const { messagesFor } = require('../spoken-consultation');

const session = { packId: 'personal_operator', scopeId: 'personal', agentId: 'main' };
const option = { session, backend: 'agentx', ownerScreen: true, env: {}, safety: {}, body: {},
  entry: { abort: new AbortController(), attachments: [] } };
const call = (args, name = 'source_read') => ({ function: { name, arguments: args } });

test('an indirect weather question reaches the same dated household forecast in personal voice and text', async () => {
  for (const channel of ['voice', 'text']) {
    const ambient = { weather: async () => ({ fetchedAt: new Date().toISOString(), temperatureC: 0 }),
      preparedWeather: async () => ({ forecast: { status: 'available', sourceUpdatedAt: new Date().toISOString(),
        data: { section: 'forecast', periods: [{ period: 'Demain', short: 'Neige' }] } } }) };
    const h = harness({ packId: session.packId, backend: 'agentx', ambient, response: body => {
      const last = body.messages.at(-1);
      if (last.role === 'tool') {
        const read = JSON.parse(last.content);
        assert.equal(read.audience, 'household');
        assert.equal(read.data.periods[0].short, 'Neige');
        return 'De la neige est annoncée.';
      }
      const definition = body.tools.find(t => t.function.name === 'source_read');
      assert.deepEqual(definition.function.parameters.properties.source.enum, ['weather']);
      return { message: { tool_calls: [call('{"source":"weather","section":"forecast"}')] } };
    } });
    const result = await h.turn('Ça va-tu être une bonne journée pour sortir ma pelle demain ?', channel);
    assert.equal(result.tools.receipts.length, 1);
    assert.equal(result.tools.receipts[0].tool, 'source_read');
    assert.equal(result.tools.receipts[0].status, 'completed');
  }
});

test('weather is the only source exposed through this personal read, including with hostile arguments', async () => {
  let reads = 0;
  const ambient = { weather: async () => { reads++; return { fetchedAt: new Date().toISOString(), temperatureC: 3, hidden: 'PRIVATE' }; } };
  const { personalWeather } = bind({ ...option, ambient, env: { HOUSEHOLD_FAMILY_TOOLS: 'web_search,source_read' } });
  assert.deepEqual(personalWeather.names, ['source_read']);
  const spoken = { pack: {}, spoken: {}, session, text: 'Un peu de vent ?' };
  assert.match(messagesFor({ ...spoken, personalWeather })[0].content, /météo locale.*consulter/);
  assert.doesNotMatch(messagesFor(spoken)[0].content, /météo locale/);
  for (const request of [call({ source: 'secretary' }), call({ source: 'comptable' }), call('{"source":"agentx"}'),
    call({ source: 'weather' }, 'source_catalogue'), call({ source: 'weather', audience: 'owner' }), call('{')]) {
    const answer = await personalWeather.execute(request);
    assert.ok(['refused', 'failed'].includes(answer.receipt.status));
  }
  assert.equal(reads, 0);
  const current = await personalWeather.execute(call({ source: 'weather' }));
  assert.equal(reads, 1);
  assert.equal(JSON.parse(current.message.content).data.temperatureC, 3);
  assert.doesNotMatch(current.message.content, /PRIVATE/);
});

test('unavailable weather, disabled reads and other execution scopes keep their own grants', () => {
  const ambient = { weather() {} };
  for (const change of [
    { ambient: null }, { features: { tool_source_read: false } }, { features: { householdContext: false } },
    { backend: 'hermes' }, { backend: 'openclaw' }, { session: { ...session, agentId: 'specialist' } },
    { session: { ...session, scopeId: 'family' } }, { session: { ...session, llmx: true } }, { inputOnly: true },
    { ownerScreen: false }, { guardianSession: true }, { safety: { flagIds: ['danger'] } }, { member: true },
    { entry: { ...option.entry, attachments: [{}] } }
  ]) assert.equal(bind({ ...option, ambient, ...change }).personalWeather, null);
});
