'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { harness } = require('./fixtures/persona-journey.cjs');
const { CLOCK_GUIDANCE } = require('../family-clock');

function family(preparedWeather, options = {}) {
  return harness({ packId: 'kidx_nestor', backend: 'agentx', kitchenTimer: {},
    conversationEnv: { HOUSEHOLD_FAMILY_TOOLS: 'iss_passes,source_read,family_cards_read,get_sound',
      HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: 'true' }, ambient: { preparedWeather }, ...options });
}

const bulletin = short => ({ forecast: { status: 'available', data: {
  issueDate: '2026-01-01', forecastIssuedAt: '2026-01-01T11:00:00Z', timeZone: 'America/Toronto',
  periods: [{ period: 'Ce soir', short, temperatures: [{ value: -2 }] }]
} } });

for (const available of [false, true]) {
  test('two full Family voice turns keep reusable policy and current source facts, bulletin ' + available, async () => {
    const scope = family(async () => available ? bulletin('Synthetic forecast A') : null);
    scope.state.notes = [{ source: 'memory-review', text: 'First scoped synthetic note.' }];
    const voice = { soundPlayback: true };
    const question = 'Pourquoi les feuilles changent-elles de couleur ?';
    await scope.turn(question, 'voice', voice);
    scope.state.notes = [{ source: 'memory-review', text: 'Corrected scoped synthetic note.' }];
    scope.state.advice = 'A current synthetic correction.';
    const followup = 'Et pourquoi deviennent-elles rouges ?';
    await scope.turn(followup, 'voice', voice);
    const [first, next] = scope.sent;
    const core = available ? 2 : 1;
    assert.deepEqual(first.messages.slice(0, core), next.messages.slice(0, core));
    assert.equal(first.messages[0].role, 'system');
    assert.ok(first.prefix.includes(CLOCK_GUIDANCE));
    assert.doesNotMatch(first.prefix, /Synthetic forecast|scoped synthetic note|Household clock observed/);
    if (available) {
      assert.equal(next.messages[1].role, 'user');
      assert.match(next.messages[1].content, /reference for the latest request only/);
      assert.match(next.messages[1].content, /Environnement Canada.*reference data/);
      assert.match(next.messages[1].content, /"forecastIssuedAt":"2026-01-01T11:00:00Z"/);
    }
    assert.deepEqual(next.messages.slice(core, -1), [
      { role: 'user', content: question }, { role: 'assistant', content: 'Réponse synthétique.' }]);
    assert.equal(next.messages.at(-1).role, 'user');
    assert.ok(next.request.endsWith(followup));
    assert.match(next.request, /Household clock observed[^\n]*"timeZone"/);
    assert.match(next.request, /\[from memory review\] Corrected scoped synthetic note/);
    assert.match(next.request, /current synthetic correction/);
    assert.match(next.request, /preceding exchange did not use the kitchen timer/);
    const full = JSON.stringify(next.messages);
    assert.doesNotMatch(full, /First scoped synthetic note/);
    assert.equal(full.split('Synthetic forecast A').length - 1, Number(available));
    assert.deepEqual(next.tools, first.tools);
    assert.ok(next.tools.some(t => t.function.name === 'family_kitchen_timer'));
    assert.ok(next.tools.some(t => t.function.name === 'source_read'));
    assert.ok(!next.tools.some(t => t.function.name === 'personal_calendar'));
  });
}

test('only the current Family bulletin survives an update or an unavailable producer', async () => {
  let current = bulletin('Old source data');
  const h = family(async () => current);
  await h.turn('Raconte une histoire.', 'voice');
  current = bulletin('Changed source data');
  await h.turn('Parlons des saisons.', 'voice');
  assert.match(h.sent[1].messages[1].content, /Changed source data/);
  assert.doesNotMatch(JSON.stringify(h.sent[1].messages), /Old source data/);
  current = { current: { status: 'available', data: { condition: 'Expired condition' }, freshness: { observationAgeMs: 86400000 } } };
  await h.turn('Quel temps fait-il ?', 'voice');
  assert.doesNotMatch(JSON.stringify(h.sent[2].messages), /source data|Expired condition|Core reference for the latest request only/);
  for (const row of h.turns) assert.doesNotMatch(JSON.stringify(row), /Old source data|Changed source data/);
});

test('source-specific photo instructions follow the reusable Family policy and expire on a new topic', async () => {
  const hint = 'Synthetic instruction for the selected reviewed public image.';
  const photo = 'Montre une photo du renard.';
  const h = family(async () => null, { visuals: { sources: () => ['web'], publicWebHint: text => text === photo ? hint : '' } });
  await h.turn(photo, 'voice');
  await h.turn('Pourquoi la neige est-elle blanche ?', 'voice');
  assert.ok(h.sent[0].prefix.endsWith(hint));
  assert.ok(h.sent[0].prefix.startsWith(h.sent[1].prefix));
  assert.doesNotMatch(h.sent[1].request, /Synthetic instruction/);
});

test('the next Family voice and text turns use the saved tool switches and retain the conversation', async () => {
  let values = {};
  const scope = family(async () => null, { preferencesFor: () => ({ read: async () => ({ values }) }) });
  await scope.turn('First question', 'voice');
  const names = i => scope.sent[i].tools.map(tool => tool.function.name);
  assert.ok(names(0).includes('family_kitchen_timer') && names(0).includes('source_read'));
  values = { tool_source_read: false, tool_family_kitchen_timer: false, tool_web_search: true };
  await scope.turn('A follow-up', 'voice');
  await scope.turn('Another follow-up', 'text');
  for (const i of [1, 2]) {
    assert.ok(names(i).includes('iss_passes'));
    assert.ok(!names(i).some(n => ['source_read', 'family_kitchen_timer', 'web_search'].includes(n)));
    assert.ok(scope.sent[i].messages.some(row => row.content === 'First question'));
  }
  values = {};
  await scope.turn('Restore tools', 'voice');
  assert.ok(names(3).includes('source_read') && names(3).includes('family_kitchen_timer'));
});

test('a Family follow-up keeps the earlier joke and its screen text across voice and written turns', async () => {
  const request = 'Raconte-moi une petite blague.';
  const joke = 'Pourquoi la lampe étudie-t-elle tard ? Elle suit des cours du soir.';
  const screen = 'Le dessin montre une lampe devant un cahier.';
  const scope = family(async () => null, {
    response: body => body.messages.at(-1).content.endsWith(request)
      ? joke + ' <show kind="text">' + screen + '</show>' : 'Réponse synthétique.'
  });
  await scope.turn('Parlons du vent dans les arbres.', 'voice');
  const firstReply = await scope.turn(request, 'voice');
  assert.equal(firstReply.reply.text, joke);
  assert.equal(scope.turns[0].display[0].body, screen);
  await scope.turn('De quoi parlais-tu ?', 'text');
  await scope.turn('Hum, je réfléchis.', 'voice');
  await scope.turn('Explique ce qui est amusant dans ta blague.', 'voice');
  await scope.turn('Tu te rappelles ce que tu viens de dire ?', 'text');
  await scope.turn('Que montrait le dessin de la blague ?', 'voice');

  for (const { messages } of scope.sent.slice(4)) {
    const dialogue = messages.slice(1, -1);
    const index = dialogue.findIndex(message => message.role === 'user' && message.content === request);
    assert.ok(index >= 0, 'the original request is still in the same-session dialogue');
    assert.equal(dialogue[index + 1].role, 'assistant');
    assert.ok(dialogue[index + 1].content.includes(joke));
    assert.ok(dialogue[index + 1].content.includes(screen));
  }
});

test('changing the Family history budget selects whole exchanges from the same saved conversation', async () => {
  const earlier = 'Peux-tu résumer cette carte ?';
  const screen = 'Détail de la carte. '.repeat(80).trim();
  let values = { historyBudgetTokens: 256 };
  const scope = family(async () => null, {
    preferencesFor: () => ({ read: async () => ({ values }) }),
    response: body => body.messages.at(-1).content.endsWith(earlier)
      ? 'Je résume ici. <show kind="text">' + screen + '</show>' : 'Réponse synthétique.'
  });
  await scope.turn(earlier, 'voice');
  const recent = 'Quelle couleur ont les nuages ?';
  await scope.turn(recent, 'text');
  const followup = await scope.turn('Et après ?', 'voice');
  const shortHistory = scope.sent.at(-1).messages.slice(1, -1);
  assert.deepEqual(shortHistory.map(row => row.content), [recent, 'Réponse synthétique.']);
  assert.equal(followup.continuity.messageCount, 2);

  values = { historyBudgetTokens: 2048 };
  await scope.turn('Reviens sur la carte.', 'text');
  const restored = scope.sent.at(-1).messages.slice(1, -1);
  assert.equal(restored[0].content, earlier);
  assert.ok(restored[1].content.includes(screen));
  assert.equal(scope.turns.find(row => row.inputText === earlier).display[0].body, screen);

  values.historyContext = false;
  await scope.turn('Prochain sujet.', 'voice');
  assert.equal(scope.sent.at(-1).messages.length, 2);
});
