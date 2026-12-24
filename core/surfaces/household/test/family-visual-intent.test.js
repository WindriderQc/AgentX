'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { command, prepare } = require('../family-visual-intent');
const { qualifyTurnSources } = require('../persona-turn-sources');
const { harness } = require('./fixtures/persona-journey.cjs');
const family = { packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' };

test('explicit placement in both languages leaves creation, negation, lists and ordinary names alone', () => {
  for (const [words, use, term] of [
    ['Nestor, ajoute le logo du club sur mon dessin !', 'sticker', 'logo du club'],
    ['Colle l’écusson Boréal sur cette image.', 'sticker', 'ecusson boreal'],
    ['Peux-tu mettre le chalet en fond ?', 'background', 'le chalet'],
    ['Use The Lake as the background', 'background', 'the lake'],
    ['Add Rive as a sticker', 'sticker', 'rive'],
    ['Use Camp as the background', 'background', 'camp'],
    ['Use Camp as a sticker, please.', 'sticker', 'camp']
  ]) {
    const result = command(words);
    assert.equal(result.use, use);
    assert.equal(result.terms[0], term);
  }
  assert.deepEqual(command('Ajoute un autocollant'), { use: 'sticker' });
  assert.deepEqual(command('Mets le chalet en fond').terms, ['le chalet', 'chalet']);
  for (const unrelated of ['Pas de logo', 'Dessine un logo', 'Ajoute le lait à la liste', 'Put the logo on my list',
    'I want the chalet', 'Décris le logo', 'Mets une minuterie', 'Crée un fond bleu', 'Don’t add a sticker']) {
    assert.equal(command(unrelated), null);
  }
});

test('only opaque selections go to the browser, with a choice for homonyms and no selection on a miss', async () => {
  const matches = [1, 2].map(version => ({ id: randomUUID(), version, name: 'Example', aliases: ['alias'], uses: ['sticker'] }));
  const events = [];
  const ask = prepare('Ajoute le logo du club', item => events.push(item), { resolve: async (use, query) => {
    assert.equal(use, 'sticker'); assert.equal(query, 'logo du club'); return matches;
  } });
  const reply = await ask('fr');
  assert.match(reply.text, /Plusieurs/);
  assert.deepEqual(events.pop(), { use: 'sticker', language: 'fr', choices: matches.map(({ id, version }) => ({ id, version })) });
  assert(!JSON.stringify(reply).includes(matches[0].id));
  matches.pop();
  await ask('fr');
  assert.equal(events.pop().choices.length, 1);
  matches.pop();
  assert.match((await ask('fr')).text, /pas ce visuel/);
  assert.deepEqual(events.pop(), { use: 'sticker', language: 'fr' });
  const failed = prepare('Add the logo as a sticker', e => events.push(e), { resolve: async () => { throw Error('private'); } });
  assert.match((await failed('en')).text, /can’t check/);
  assert.equal(events.length, 0);
});

test('no lookup on a private, native, ephemeral, consultation, attachment or non-Family request', async () => {
  const base = { entry: {}, familyVisualEvent() { assert.fail(); } };
  for (const scope of [{ ...family, scopeId: 'personal' }, { ...family, packId: 'kidx_reader' },
    { ...family, ephemeral: true }, { ...family, modeId: 'mission' }]) {
    assert.equal(await qualifyTurnSources(scope, 'Ajoute un autocollant', base), null);
  }
  for (const opt of [{ familyVisualEvent: null }, { isLlmX: true }, { consult: true }, { attachmentIds: ['x'] }]) {
    assert.equal(await qualifyTurnSources(family, 'Ajoute un autocollant', { ...base, ...opt }), null);
  }
});

test('typed and transcribed browser turns use the local path after safety without requesting a drawing', async () => {
  for (const channel of ['voice', 'text']) {
    const h = harness({ packId: family.packId, backend: 'agentx', validClientTurnId: () => true });
    const chunks = [];
    const res = { on() {}, removeListener() {}, status() { return this; }, set() {}, write(line) { chunks.push(line); }, end() {}, writableEnded: false };
    const body = { channel, text: 'Ajoute un autocollant.', stream: true, language: 'fr', turnId: randomUUID() };
    await h.handle({ params: { sessionId: h.session.sessionId }, body }, res, 'child', { ...family, browser: true });
    assert.equal(res.failure, undefined, JSON.stringify(res.failure));
    const messages = chunks.join('').trim().split('\n').map(JSON.parse);
    assert.deepEqual(messages.filter(row => row.type === 'family-visuals'), [{ type: 'family-visuals', use: 'sticker', language: 'fr' }]);
    assert.match(messages.find(row => row.type === 'done').data.reply.text, /autocollants/);
    assert.equal(h.sent.length, 0);
    assert.equal(h.turns.length, 1);
    assert.equal(h.turns[0].display?.length || 0, 0);
  }
});
