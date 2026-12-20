'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createVisuals } = require('../visuals');
const { preparePersonalPublicPicture } = require('../family-picture-lookup');

const photo = { names: ['Lune', 'Moon'], url: 'https://images.example.test/moon.jpg',
  origin: 'https://science.example.test/moon', credit: 'Synthetic observatory' };
const text = 'Affiche la photo publique de la Lune.';
const image = { url: photo.url, origin: photo.origin, originTitle: photo.credit, sourceLabel: 'Internet' };

function fixture() {
  const env = { HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([photo]), SEARXNG_URL: 'https://search.example.test',
    HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture' };
  const calls = [];
  const unexpected = async () => { calls.push('unexpected lookup'); throw Error('Unexpected lookup'); };
  const visuals = createVisuals({ env, fetchImpl: unexpected, dataFetch: unexpected });
  const run = harness({ packId: 'personal_operator', backend: 'hermes', conversationEnv: env, visuals,
    validClientTurnId: Boolean, hermesClient: unexpected, conversationImages: { submit: unexpected } });
  return { run, calls, visuals, env };
}

test('personal voice returns one reviewed public photograph without asking Hermes or searching', async () => {
  const { run, calls } = fixture();
  const events = [];
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  const body = { text, language: 'fr', channel: 'voice', stream: true, turnId: 'public-picture-fixture' };
  await run.handle({ params: { sessionId: run.session.sessionId }, body }, res, 'private');
  assert.equal(res.failure, undefined);
  const done = events.find(e => e.type === 'done').data;
  assert.equal(done.routing.tier, 'deterministic');
  assert.equal(done.tools.receipts[0].browserApplied, false);
  assert.equal(done.reply.text, 'J’ai trouvé une image.');
  assert.deepEqual(events.filter(e => e.type === 'delta').map(e => e.delta), [done.reply.text]);
  assert.deepEqual(events.filter(e => e.type === 'show').map(e => e.block), done.display);
  assert.equal(done.display.length, 1);
  const [block] = done.display;
  assert.deepEqual([block.kind, block.source, block.status], ['image', 'web', 'found']);
  assert.deepEqual(block.image, image);
  assert.deepEqual(run.turns[0].display[0].image, image);
  assert.equal(run.turns[0].inputText, text);
  assert.equal(run.turns[0].clientTurnId, body.turnId);
  for (const request of ['Montre moi une image publique de la Lune.', 'Show me a public photograph of the Moon.']) {
    const result = await run.turn(request, 'text');
    assert.deepEqual(result.display[0].image, image);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(run.sent, []);
});

test('the personal shortcut takes only unambiguous available public catalogue requests', () => {
  const { calls, visuals, env } = fixture();
  const prepare = value => preparePersonalPublicPicture(value, { visuals, signal: new AbortController().signal, turnId: 'test' });
  for (const request of ['Affiche la photo de la Lune.', 'Montre-moi nos photos de la Lune.',
    'Affiche la photo publique de la Lune dans nos photos.', 'Affiche la photo publique de la Lune et explique ses phases.',
    'Ne montre pas la photo publique de la Lune.', 'Affiche la photo publique de mon amie.',
    'Dessine une image de la Lune.', 'Crée une photo publique de la Lune.', 'Agrandis cette image.']) {
    assert.equal(prepare(request), null, request);
  }
  env.HOUSEHOLD_IMAGE_FAMILY_SOURCES = 'photos';
  assert.equal(prepare(text), null);
  env.HOUSEHOLD_IMAGE_FAMILY_SOURCES = 'web';
  for (const value of [JSON.stringify([photo, photo]), JSON.stringify([{ ...photo, url: 'https://localhost/moon.jpg' }]), '{', '']) {
    env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON = value;
    assert.equal(prepare(text), null);
  }
  assert.deepEqual(calls, []);
});
