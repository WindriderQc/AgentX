'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog } = require('../../../public/js/screen-pages');
const { harness } = require('./fixtures/persona-journey.cjs');
const { directScreenView } = require('../direct-screen-view');
const { createScreenServices } = require('../screen-services');

const station = { id: 'iss', label: 'Station spatiale', href: 'https://scene.invalid/iss#observer', mode: 'frame', family: true };
const pages = createScreenServices({ env: {}, services: [station] });
const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture' };
function personal(hermesClient = async () => assert.fail('Unexpected native dispatch')) {
  return harness({ packId: 'personal_operator', backend: 'hermes', conversationEnv: env, screenPages: pages, hermesClient });
}

test('explicit page selections are local even with a retained personal Hermes session', async () => {
  const run = personal();
  for (const [text, id] of [
    ['Ouvre l’écosystème.', 'ecosystem'],
    ["Dans Agent X, affiche la page de l'écosystème à côté de ta réponse, sans faire de recherche.", 'ecosystem'],
    ['Affiche la page PeopleIn dans le volet de cette conversation AgentX sans navigateur externe.', 'pipeline'],
    ['Montre-moi la page du Pipeline.', 'pipeline'],
    ['Peux-tu ouvrir la page ISS ?', 'iss'],
    ['Open the international space station.', 'iss'],
    ['Affiche la page Analytics.', 'analytics']
  ]) {
    const result = await run.turn(text, 'voice');
    assert.deepEqual(result.display?.map(b => [b.kind, b.body]), [['page', id]], text);
    assert.equal(result.routing.tier, 'deterministic');
    assert.equal(run.turns[0].inputText, text);
    assert.equal(run.turns[0].display[0].body, id);
    assert.doesNotMatch(result.reply.text, /https|observer|<show/);
  }
  assert.equal(run.sent.length, 0);
});

test('a compound ISS request retains the exact human question and one canonical view', async () => {
  const calls = [];
  const run = personal(async request => {
    calls.push(request);
    const text = 'Les astronautes font des expériences. <show kind="page" title="Pipeline">pipeline</show>';
    request.onDelta(text);
    return { text, metadata: {}, tools: { status: 'observed', receipts: [] } };
  });
  const text = 'Ouvre la page de la station spatiale internationale et explique en une phrase le travail des astronautes.';
  const result = await run.turn(text, 'voice');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, text);
  assert.deepEqual(calls[0].history, []);
  assert.match(result.reply.text, /expériences/);
  assert.deepEqual(result.display.map(b => [b.kind, b.body]), [['page', 'iss']]);
  assert.equal(result.display[0].title, station.label);
  assert.equal(run.turns[0].inputText, text);
});

test('family accepts the ecosystem but never an owner page or a link-only ISS', async () => {
  const run = harness({ packId: 'kidx_nestor', backend: 'agentx', screenPages: pages });
  const result = await run.turn('Ouvre l’écosystème.', 'voice');
  assert.deepEqual(result.display?.map(b => b.body), ['ecosystem']);
  assert.equal(result.tools.receipts[0].source, 'surface_policy');
  assert.equal(run.sent.length, 0);
  const unavailable = await run.turn('Ouvre la page Pipeline.', 'voice');
  assert.deepEqual(unavailable.display || [], []);
  assert.match(unavailable.reply.text, /pas disponible/);
  assert.equal(run.sent.length, 0);
  const links = createCatalog([{ ...station, mode: 'link' }]);
  assert.equal(directScreenView('Ouvre la page ISS', links).target, null);
  assert.equal(directScreenView('Ouvre la page Pipeline', pages, { family: true }).target, null);
});

test('only positive direct navigation is handled and the STT alias is restricted to an explicit voice page', () => {
  for (const text of ['Ouvre PeopleIn', 'Quel est le statut du Pipeline ?', 'Affiche les tâches bloquées du pipeline.',
    'Ouvre la page Pipeline et ferme une tâche.', 'N’ouvre pas la page ISS.', 'Ne montre pas l’écosystème.',
    'Il a dit « ouvre la page ISS »', 'Ouvre https://example.test', 'Montre l’écosystème et guide-moi dans la mémoire.',
    'Montre la page ISS et le pipeline', 'Affiche la page Pipeline dans un navigateur externe', 'Ouvre la page de la licorne',
    'Ouvre la porte du garage', 'Ouvre la page ISS et ouvre le garage.']) {
    assert.equal(directScreenView(text, pages, { voice: true }), null, text);
  }
  assert.equal(directScreenView('Ouvre la page PeopleIn', pages), null);
  assert.equal(directScreenView('Ouvre la page Finance', pages.family, { family: true }), null);
  const duplicates = createCatalog(['one', 'two'].map(id => ({ id, href: '/' + id, label: 'Match', mode: 'frame' })));
  assert.equal(directScreenView('Open the page Match', duplicates), null);
});
