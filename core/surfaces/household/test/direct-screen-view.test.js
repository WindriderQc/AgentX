'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog } = require('../../../public/js/screen-pages');
const { harness } = require('./fixtures/persona-journey.cjs');
const { directScreenView, pageExplanation } = require('../direct-screen-view');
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
    if (id === 'ecosystem') assert.equal(result.reply.text, 'J’ouvre la page de l’écosystème.');
    if (id === 'pipeline') assert.equal(result.reply.text, 'J’ouvre la page du Pipeline.');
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

test('spoken page explanations use a fixed voice style without losing the subject or sharing the catalogue', async () => {
  const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
  const { HERMES_VOICE_STYLE, HERMES_PAGE_VOICE_STYLE } = require('../../../src/services/conversations/protectedSources');
  for (const [id, text, question] of [
    ['iss', 'Ouvre la page de la Station Spatiale Internationale et explique en une phrase ce que font les astronautes.',
      'explique en une phrase ce que font les astronautes.'],
    ['iss', 'Ouvre la page ISS puis explique le prochain passage.'],
    ['pipeline', 'Ouvre la page Pipeline et explique les tâches bloquées.']
  ]) {
    const calls = [], journal = [];
    const client = createHermesTransport({ env, pageExplanation,
      persist: async (_, data) => journal.push(data), pollMs: 1, stopMs: 100, fetchImpl: async (url, init) => {
        if (url.endsWith('/v1/runs')) {
          calls.push(JSON.parse(init.body));
          return Response.json({ run_id: 'run_explanation' });
        }
        if (url.endsWith('/events')) return new Response('data: {"event":"run.completed"}\n\n');
        return Response.json({ run_id: 'run_explanation', status: 'completed', output: 'Une explication.', completed: true });
      } });
    const run = personal(client);
    const answer = await run.turn(text, 'voice');
    assert.deepEqual(answer.display.map(b => b.body), [id]);
    assert.deepEqual(calls.map(post => post.input), [[{ role: 'user', content: question || text }]]);
    assert.equal(calls[0].instructions, HERMES_PAGE_VOICE_STYLE);
    assert.notEqual(calls[0].instructions, HERMES_VOICE_STYLE);
    assert.doesNotMatch(calls[0].instructions, /https|observer|pipeline/i);
    assert.equal(run.turns[0].inputText, text);
    assert.equal(journal[0].requestText, text);
    assert.equal(journal[0].inputPolicy, question ? 'explicit-page-question' : 'explicit-user-text');
  }
});

test('recovery of a page explanation verifies the original request and exact voice payload', async () => {
  const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
  const { directHermesBody, householdUserText } = require('../../../src/services/conversations/protectedSources');
  const text = 'Ouvre la page ISS puis explique le rôle des astronautes.';
  const body = directHermesBody('explique le rôle des astronautes.', 'voice', true);
  for (const altered of [false, 'input', 'instructions']) {
    const posts = [];
    const client = createHermesTransport({ env, pageExplanation, persist: async () => {},
      fetchImpl: async (url, init) => {
        if (url.endsWith('/v1/runs')) posts.push(JSON.parse(init.body));
        return Response.json({ run_id: 'run_recovery', status: 'completed', completed: true, output: 'Réponse.' });
      } });
    const key = require('node:crypto').createHash('sha256').update('fixture:lost').digest('hex');
    const session = { sessionId: 'fixture', packId: 'personal_operator', scopeId: 'personal', hermesRuntime: {
      state: 'dispatching', key, startedAt: new Date().toISOString(), channel: 'voice', inputPolicy: 'explicit-page-question',
      requestText: text, body: structuredClone(body), sessionKey: 'agentx:personal:fixture' } };
    if (altered === 'instructions') session.hermesRuntime.body.instructions += ' Extra.';
    if (altered === 'input') session.hermesRuntime.body.input[0].content = 'Autre demande';
    const turn = client({ session, turnId: 'lost', channel: 'voice', text, [householdUserText]: text });
    if (altered) await assert.rejects(turn, { code: 'HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED' });
    else await turn;
    assert.deepEqual(posts, altered ? [] : [body]);
  }
});

test('page explanation excerpts require a named subject and no other instruction', () => {
  assert.equal(pageExplanation('Open the ISS page and explain what astronauts do.'), null);
  assert.equal(pageExplanation('Show the page ISS and explain how astronauts sleep.'), 'explain how astronauts sleep.');
  assert.equal(pageExplanation('Ouvre le Pipeline puis explique le fonctionnement du Pipeline.'), 'explique le fonctionnement du Pipeline.');
  for (const suffix of ['explique le prochain passage.', 'explique comment les astronautes y vivent.',
    'explique leur rôle.', 'explique la page des astronautes.', 'explique le rôle des astronautes et affiche la Terre.',
    'explique le rôle des astronautes. Ouvre le site.']) {
    assert.equal(pageExplanation('Ouvre la page ISS et ' + suffix), null);
  }
});

test('a personal tour command selects the existing narrator without a native inventory call', async () => {
  const run = personal();
  for (const text of ["Nestor, est-ce que tu peux nous faire visiter l'écosystème, s'il te plaît ?",
    'Fais-moi visiter l’écosystème.', 'Je veux que tu me fasses visiter l’écosystème',
    'Peux-tu me faire visiter Ecosystem ?', 'Give me a tour of the ecosystem']) {
    const result = await run.turn(text, 'voice');
    assert.deepEqual(result.display?.map(block => block.body), ['ecosystem play=overview,services,network,memory,summary']);
    assert.equal(result.routing.tier, 'deterministic');
    assert.equal(run.turns[0].inputText, text);
  }
  assert.equal(run.sent.length, 0);
});

test('the tour control needs an authorized personal frame and a complete positive command', () => {
  const text = 'Fais-moi visiter l’écosystème';
  assert.equal(directScreenView(text, pages, { family: true }), null);
  assert.equal(directScreenView(text, createCatalog([])), null);
  assert.equal(directScreenView(text, createCatalog([{ ...station, id: 'ecosystem', mode: 'link' }])), null);
  for (const phrase of ['Ne me fais pas visiter l’écosystème', '« Fais-moi visiter l’écosystème »',
    text + ' et explique les services', text + ' sans écran', 'Comment visiter l’écosystème ?',
    'Fais-moi visiter le Pipeline', 'Fais-moi visiter https://example.invalid']) {
    assert.equal(directScreenView(phrase, pages), null, phrase);
  }
});

test('disabling the personal page shortcut keeps the full tour request for conversation', async () => {
  const calls = [];
  const run = harness({ packId: 'personal_operator', backend: 'hermes', conversationEnv: env, screenPages: pages,
    shortcuts: { ...require('../personal-shortcuts'), page: () => null },
    hermesClient: async request => {
      calls.push(request.text);
      const text = 'Quelle partie souhaitez-vous explorer ?';
      request.onDelta(text);
      return { text, metadata: {}, tools: { status: 'observed', receipts: [] } };
    } });
  const text = 'Fais-moi visiter l’écosystème';
  await run.turn(text, 'voice');
  assert.deepEqual(calls, [text]);
});

test('guided tours keep the voice request and select one authorised frame alongside the explanation', async () => {
  for (const [text, body] of [
    ['Peux-tu me faire visiter DiskX ?', 'diskx play=overview,duplicates,pairs,summary'],
    ['Fais-moi visiter ISS Tracker', 'iss'],
    ['Fais-moi visiter la page Analytics', 'analytics']
  ]) {
    const calls = [];
    const run = personal(async request => {
      calls.push(request.text);
      const text = 'Voici le point de départ.';
      request.onDelta(text);
      return { text, metadata: {}, tools: { status: 'observed', receipts: [{ tool: 'ecosystem_snapshot' }] } };
    });
    const result = await run.turn(text, 'voice');
    assert.deepEqual(calls, [text]);
    assert.deepEqual(result.display?.map(b => b.body), [body], text);
    assert.equal(result.reply.text, 'Voici le point de départ.');
  }
  for (const text of ['Ne me fais pas visiter DiskX', 'Fais-moi visiter DiskX sans écran',
    'Il a dit « fais-moi visiter ISS »', 'Fais-moi visiter https://example.org', 'Fais-moi visiter DiskX et ferme tout',
    'Fais-moi visiter DiskX et explique tout sans écran']) {
    assert.equal(directScreenView(text, pages), null);
  }
  assert.equal(directScreenView('Fais-moi visiter DiskX', pages, { family: true }), null);
});

test('a tour mounts before the first spoken answer and a second page cannot replace it', async () => {
  const events = [];
  let during;
  const h = personal(async request => {
    await new Promise(resolve => setImmediate(resolve));
    during = events.filter(e => e.type === 'show').map(e => e.block.body);
    const text = 'Commençons par les services. <show kind="page">pipeline</show>';
    request.onDelta(text);
    return { text, metadata: {}, tools: { receipts: [] } };
  });
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  const body = { text: 'Fais-moi visiter DiskX', channel: 'voice', stream: true };
  await h.handle({ params: { sessionId: h.session.sessionId }, body }, res, 'private');
  assert.equal(res.failure, undefined);
  assert.deepEqual(during, ['diskx play=overview,duplicates,pairs,summary']);
  assert.deepEqual(events.filter(e => e.type === 'show').map(e => e.block.body), during);
  assert.deepEqual(h.turns[0].display.map(b => b.body), during);
  assert.ok(events.findIndex(e => e.type === 'delta') > events.findIndex(e => e.type === 'show'));
});

test('the model alone can request registered tour blocks while explicit refusals veto them', async () => {
  const shortcuts = Object.fromEntries(Object.keys(require('../personal-shortcuts')).map(k => [k, () => null]));
  for (const [text, body] of [
    ['Je voudrais découvrir le stockage', 'diskx play=overview,duplicates,pairs,summary'],
    ['Montre la station en orbite', 'iss'],
    ['Ouvre les tendances', 'analytics section=trend']
  ]) {
    const h = harness({ shortcuts, packId: 'personal_operator', backend: 'hermes', conversationEnv: env, screenPages: pages,
      hermesClient: async request => {
        const answer = 'Suivons le parcours. <show kind="page">' + body + '</show>';
        request.onDelta(answer);
        return { text: answer, metadata: {}, tools: { receipts: [] } };
      } });
    const result = await h.turn(text, 'voice');
    assert.deepEqual(result.display.map(b => b.body), [body]);
    for (const refusal of [' sans écran', ' à la voix seulement', ' mais n’affiche rien', ' without visuals, voice only']) {
      const declined = await h.turn(text + refusal, 'voice');
      assert.equal(declined.display?.some(b => b.kind === 'page') || false, false);
      assert.doesNotMatch(declined.reply.text, /<show|play=/);
    }
  }
  const changed = createCatalog([{ ...station, mode: 'link' }]);
  assert.equal(directScreenView('Fais-moi visiter ISS Tracker', changed), null);
  assert.equal(directScreenView('Fais-moi visiter l’écosystème', pages, { family: true }), null);
  const contract = require('../reply-channels').contract;
  assert.match(contract({ pages: true, pageCatalog: pages }), /diskx play=overview,duplicates,pairs,summary/);
  assert.doesNotMatch(contract({ pages: true, pageCatalog: changed }), /diskx play|>iss<\/show>/);
});
