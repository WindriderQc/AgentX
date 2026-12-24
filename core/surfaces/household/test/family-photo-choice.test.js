'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createVisuals } = require('../visuals');

function fixture(reviewed = false) {
  const queries = [];
  const env = { SEARXNG_URL: 'https://search.invalid', HOUSEHOLD_IMAGE_FAMILY_SOURCES: 'web' };
  if (reviewed) env.HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON = '[]';
  const visuals = createVisuals({ env, fetchImpl: async url => {
    queries.push(new URL(url).searchParams.get('q'));
    return { ok: true, json: async () => ({ results: [{ img_src: 'https://fixture.example/photo.png' }] }) };
  } });
  const h = harness({ packId: 'kidx_nestor', backend: 'agentx', visuals, response: 'Réponse indépendante.' });
  return { h, queries };
}

test('a named public source preserves the animal with and without reviewed picture configuration', async () => {
  for (const reviewed of [true, false]) {
    const { h, queries } = fixture(reviewed);
    for (const qualifier of ['sur le Web', 'sur Internet']) {
      const out = await h.turn('Montre-moi une image de renard ' + qualifier + '.', 'voice');
      assert.equal(out.display[0].source, 'web');
    }
    assert.deepEqual(queries, ['animal un renard', 'animal un renard']);
    assert.equal(h.sent.length, 0);
  }
});

test('ordinary Family voice and text turns carry a photo subject only across adjacent source choices', async () => {
  const { h, queries } = fixture(true);
  assert.match((await h.turn('Montre-moi un renard.', 'voice')).reply.text, /Dans nos photos ou sur le Web/);
  assert.deepEqual(queries, []);
  assert.match((await h.turn('Dans nos photos.', 'text')).reply.text, /pas accessible/);
  assert.deepEqual(queries, []);
  assert.equal((await h.turn('Sur le Web.', 'voice')).display[0].source, 'web');
  assert.deepEqual(queries, ['animal un renard']);
  await h.turn('Pourquoi le ciel est bleu?', 'voice');
  assert.match((await h.turn('Sur le Web.', 'voice')).reply.text, /photo de quoi/);
  assert.deepEqual(queries, ['animal un renard']);
});

test('a private label never becomes an external query, including a later explicit source choice', async () => {
  const { h, queries } = fixture(true);
  assert.match((await h.turn('Montre-moi une photo de projet synthétique dans Immich.', 'voice')).reply.text, /pas accessible/);
  await h.turn('Montre-moi nos photos de projet synthétique.', 'voice');
  assert.match((await h.turn('Sur le Web.', 'voice')).reply.text, /catalogue/);
  assert.deepEqual(queries, []);
});

test('an unrelated request that names the Web stays on its original conversation route', async () => {
  const { h, queries } = fixture(true);
  await h.turn('Cherche la météo sur le Web.', 'voice');
  assert.equal(h.sent.length, 1);
  assert.deepEqual(queries, []);
});

test('a missing private subject and an ephemeral photo turn never go to inference or the Web', async () => {
  const { h, queries } = fixture();
  assert.match((await h.turn('Retrouve une photo dans nos photos.', 'text')).reply.text, /dans nos photos/);
  h.session.ephemeral = true;
  assert.match((await h.turn('Montre-moi nos photos de triangle.', 'voice')).reply.text, /pas accessible/);
  assert.deepEqual(h.sent, []);
  assert.deepEqual(queries, []);
});

test('a receipt expires and cannot be claimed by an unverified or unlocked device', () => {
  const { createFamilyFrameReceipts } = require('../family-frame-receipts');
  let now = 0;
  const receipts = createFamilyFrameReceipts({ now: () => now });
  const pin = { tokenHash: 'fixture-device' };
  const grantKey = 'b'.repeat(64);
  assert.equal(receipts.issue(pin, 'session', 'asset'), null);
  const receipt = receipts.issue(pin, 'session', 'asset', grantKey).split('/').at(-2);
  for (const device of [null, { ...pin, unverified: true }, { ...pin, unlockedUntil: new Date() }]) {
    assert.equal(receipts.claim(device, receipt), null);
  }
  assert.deepEqual(receipts.claim(pin, receipt), { sessionId: 'session', assetId: 'asset', grantKey });
  now += 120000;
  assert.equal(receipts.claim(pin, receipt), null);
});

test('spoken photo requests with standard or STT spacing take the same local source choice', async () => {
  for (const prefix of ['Est-ce que tu peux me montrer', 'Est ce que tu peux me montrer', 'Peux tu me montrer',
    'Pourrais-tu me trouver', 'Tu peux me montrer', 'Montre moi', 'Montre‑moi', 'Cherche']) {
    const { h, queries } = fixture(true);
    const question = prefix + ' une photo de randonnée en montagne ?';
    const first = await h.turn(question, 'voice');
    assert.equal(first.reply.text, 'Dans nos photos ou sur le Web?', prefix);
    assert.equal(h.turns[0].knowledgeStatus, 'not-required-picture-lookup');
    const next = await h.turn('Dans nos photos.', 'voice');
    assert.match(next.reply.text, /pas accessible/);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(queries, []);
  }
});

test('a spoken photo source is preserved without inferring a drawing, a name or a public search', async () => {
  const { h, queries } = fixture(true);
  for (const text of ['Est ce que tu peux me montrer une photo de la mer dans nos photos ?',
    'Est-ce que tu peux me trouver une photo de la mer sur Immich ?',
    'Could you show me a photo of the sea in our photos?']) {
    assert.match((await h.turn(text, 'voice')).reply.text, /pas accessible|unavailable/);
  }
  assert.equal(h.sent.length, 0);
  assert.deepEqual(queries, []);
  await h.turn('Explique pourquoi une photo de montagne est floue.', 'voice');
  assert.equal(h.sent.length, 1);
});

test('a local picture lookup never schedules a second model but ordinary turns still can', async () => {
  let reviews = 0;
  const h = harness({ packId:'kidx_nestor', backend:'agentx', onReview: () => reviews++ });
  await h.turn('Montre-moi une photo de montagne.', 'voice');
  assert.equal(reviews, 0);
  await h.turn('Pourquoi le ciel est bleu?', 'voice');
  assert.equal(reviews, 1);
});
