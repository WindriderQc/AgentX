'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { harness } = require('./fixtures/persona-journey.cjs');
const service = require('../../../src/services/photos/photoFrameService');
const { replyForTurn } = require('../family-picture-lookup');
const { createVisuals } = require('../visuals');

const pin = { tokenHash: 'synthetic-device' };
const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function fixture(t, { ranked = true, hermes = false, visuals } = {}) {
  const previous = process.env.AGENTX_INSTANCE_ROOT;
  const root = mkdtempSync(join(tmpdir(), 'frame-followup-'));
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTX_INSTANCE_ROOT;
    else process.env.AGENTX_INSTANCE_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(root, 'config'));
  process.env.AGENTX_INSTANCE_ROOT = root;
  const config = extra => writeFileSync(join(root, 'config/photo-frame.json'), JSON.stringify({
    version: 1, originalPathPrefix: '/fixture', conversationLookupEnabled: true, conversationLookupMode: 'frame-only', ...extra
  }));
  config();
  const lookups = [], effects = [];
  t.mock.method(service, 'createPhotoFrameService', () => ({ async lookup(query, signal, language, exclude) {
    lookups.push({ query, exclude });
    // The real lookup always returns the grant that selected the photo (family-curated lookup).
    return { id: exclude ? second : first, ranked, grantKey: 'f'.repeat(64) };
  } }));
  const h = harness({ packId: 'kidx_nestor', backend: hermes ? 'hermes' : 'agentx',
    onReview: () => effects.push('review'), validClientTurnId: Boolean,
    visuals: visuals || { sources: () => ['web'], present: async block => { effects.push('web'); return block; } },
    response: 'Independent. <show kind="image" source="web" title="fox">fox</show>',
    conversationEnv: hermes ? { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', HOUSEHOLD_FAMILY_HERMES_URL: 'http://localhost:8002',
      HOUSEHOLD_FAMILY_HERMES_TOKEN: 'family-synthetic-token', HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: 'family-synthetic-provider' } : {}
  });
  if (hermes) {
    const store = h.conversations;
    store.acceptTurn = async row => ({ turn: await store.recordTurn({ ...row, outcome: 'pending' }) });
    store.settleTurn = async row => Object.assign(h.turns.find(t => t.traceId === row.traceId), row, { outcome: 'completed' });
    store.listTurns = async (query, { limit }) => h.turns.filter(r => r.traceId !== query.traceId?.$ne).slice(0, limit);
  }
  let index = 0;
  async function turn(text) {
    const res = { on() {}, removeListener() {}, writableEnded: false, headersSent: false };
    await h.handle({ params: { sessionId: h.session.sessionId }, familyDevice: pin,
      body: { text, channel: 'voice', language: 'fr', turnId: 'fixture-' + ++index } }, res, 'child');
    assert.equal(res.failure, undefined, JSON.stringify(res.failure));
    return res.payload;
  }
  return { h, config, turn, lookups, effects };
}

for (const hermes of [false, true]) test('local frame comments and requests for another on ' + (hermes ? 'Family Hermes' : 'Core'), async t => {
  const { h, turn, effects, lookups } = fixture(t, { hermes });
  const found = await turn('Montre-moi une photo de la mer.');
  assert.equal(found.display[0].source, 'photos');
  for (const [text, expected] of [
    ["C'était à la plage, ça.", /Je ne peux pas confirmer le lieu\. J’ai choisi cette photo par ressemblance\./],
    ['C’était à la plage, ça ?', /confirmer le lieu/],
    ['Est-ce que tu vois les photos ?', /je ne vois pas/],
    ['Qu’est-ce que tu vois sur la photo ?', /je ne vois pas/],
    ['Pourquoi celle-là ?', /par ressemblance/]
  ]) {
    const result = await turn(text);
    assert.match(result.reply.text, expected, text);
    assert.equal(result.display?.length || 0, 0);
    assert.equal(h.turns[0].knowledgeStatus, 'not-required-picture-lookup');
  }
  assert.deepEqual(lookups, [{ query: 'mer', exclude: undefined }]);
  const other = await turn('Une autre, s’il te plaît.');
  assert.equal(other.display[0].source, 'photos');
  assert.notEqual(other.display[0].image.url, found.display[0].image.url);
  assert.deepEqual(lookups[1], { query: 'mer', exclude: first });
  assert.deepEqual(h.sent, []);
  assert.deepEqual(effects, []);
});

for (const hermes of [false, true]) test('an explicit public photograph uses only the reviewed catalogue on ' + (hermes ? 'Family Hermes' : 'Core'), async t => {
  const photo = { names: ['Lune', 'Moon'], url: 'https://images.example.test/moon.jpg',
    origin: 'https://science.example.test/moon', credit: 'Synthetic observatory' };
  const env = { SEARXNG_URL: 'https://search.example.test', HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON: JSON.stringify([photo]) };
  const calls = [];
  const visuals = createVisuals({ env, fetchImpl: async url => { calls.push(url); throw Error('Unexpected search'); } });
  const { h, lookups, turn } = fixture(t, { hermes, visuals });
  for (const text of ['Affiche la photo publique de la Lune.', 'Montre moi une photographie publique de la Lune.',
    'Show me a public photo of the Moon.']) {
    const out = await turn(text);
    assert.equal(out.display?.length, 1, text);
    const [block] = out.display;
    assert.equal(block.source, 'web');
    assert.equal(block.status, 'found');
    assert.deepEqual(block.image, { url: photo.url, origin: photo.origin, originTitle: photo.credit, sourceLabel: 'Internet' });
    assert.doesNotMatch(out.reply.text, /Cadre|https:/);
  }
  assert.match((await turn('Montre-moi une photo de la Lune sur le Web.')).reply.text, /Cadre/);
  for (const text of ['Affiche la photo publique de mon amie.', 'Montre-moi la photo publique du renard.',
    'Affiche la photo publique de la Lune dans nos photos.']) {
    assert.equal((await turn(text)).display?.length || 0, 0, text);
  }
  env.HOUSEHOLD_IMAGE_FAMILY_SOURCES = 'photos';
  assert.equal((await turn('Affiche la photo publique de la Lune.')).display?.length || 0, 0);
  assert.deepEqual(lookups, []);
  assert.deepEqual(calls, []);
  assert.deepEqual(h.sent, []);
  assert.equal((await turn('Montre-moi une photo de la Lune.')).display[0].source, 'photos');
  assert.deepEqual(lookups, [{ query: 'lune', exclude: undefined }]);
});

test('the search method is accurate and a different request breaks the sequence', async t => {
  const { h, turn, lookups } = fixture(t, { ranked: false });
  await turn('Montre-moi une photo de triangle.');
  assert.match((await turn('Pourquoi cette photo ?')).reply.text, /nom du fichier/);
  await turn('Quelle météo à la plage demain ?');
  await turn('C’était à la plage, ça.');
  assert.equal(h.sent.length, 2);
  assert.equal(lookups.length, 1);
});

test('only an uninterrupted, authorized recent frame result can supply the reference', async t => {
  const { h, turn, config, lookups } = fixture(t);
  await turn('Montre-moi une photo de bateau.');
  const row = h.turns[0];
  const ask = ({ device = pin, session = h.session, text = 'Une autre.', prior = row, extra } = {}) =>
    replyForTurn({ familyDevice: device }, false, session.packId, session,
      { text, language: 'en', signal: new AbortController().signal, conversations: { listTurns: async () => [prior] }, ...extra });
  for (const outcome of [undefined, 'not_recorded', 'completed']) {
    assert.match((await ask({ text: 'Can you see this photo?', prior: { ...row, outcome } })).text, /can’t see/);
  }
  for (const text of ['Tu vois les photos que tu me montres ?', 'Qu’est-ce que tu vois dessus ?',
    'Tu vois ce qu’il y a sur cette photo ?', 'Pourquoi tu me montres ça ?', 'Quel rapport ?']) {
    const answer = await ask({ text, extra: { language: 'fr' } });
    assert.match(answer?.text, /je ne vois pas|par ressemblance/, text);
    assert.deepEqual(answer.display, []);
  }
  for (const fields of [{ interrupted: true }, { safetyFlags: ['fixture'] }, { createdAt: new Date(Date.now() - 120001) },
    { outcome: 'pending' }, { outcome: 'failed' }, { knowledgeStatus: 'other' }, { display: [] },
    { display: [{ ...row.display[0], status: 'missing' }] }, { display: [{ ...row.display[0], source: 'web' }] }]) {
    assert.equal(await ask({ prior: { ...row, ...fields } }), null);
  }
  for (const device of [null, { tokenHash: 'different' }, { ...pin, unverified: true }, { ...pin, unlockedUntil: new Date() }])
    assert.equal(await ask({ device }), null);
  const session = { ...h.session, sessionId: 'other' };
  assert.equal(await ask({ session, prior: { ...row, sessionId: session.sessionId } }), null);
  for (const fields of [{ status: 'ended' }, { ephemeral: true }, { scopeId: 'personal' }, { packId: 'personal_operator' }])
    assert.equal(await ask({ session: { ...h.session, ...fields } }), null);
  assert.equal(await ask({ extra: { followupAllowed: false } }), null);
  for (const text of ['C’est à quelle heure ?', 'C’était à la plage et montre-moi un dessin.', 'Explique la marée.', 'Ouvre la page météo.'])
    assert.equal(await ask({ text }), null);
  for (const fields of [{ conversationLookupEnabled: false }, { conversationLookupMode: undefined }]) {
    config(fields);
    assert.equal(await ask(), null);
  }
  assert.equal(lookups.length, 1);
});
