'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { videoRequest } = require('../personal-video');
const { presentationEvidence } = require('../screen-context');
const { presentationForTurn } = require('../turn-presentation');
const { parse } = require('../public/screen-commands');
const { text } = require('../../../public/js/conversation-written');

const packId = 'personal_operator';
const id = 'Ab123-X_yZ9';
const watch = 'https://www.youtube.com/watch?v=' + id;

test('French and English requests isolate the topic or direct URL and optional full-screen preference', () => {
  for (const [request, input, full = false] of [
    ['montre moi une video sur comment faire des avions en papier', 'comment faire des avions en papier'],
    ['Hey Nestor, peux-tu me montrer une vidéo YouTube sur les volcans, s’il te plaît ?', 'les volcans'],
    ['Mets-moi une vidéo en plein écran sur les volcans', 'les volcans', true],
    ['Montre-moi en plein écran une vidéo de ski', 'ski', true],
    ['Montre-moi comment faire une tarte sur YouTube', 'comment faire une tarte'],
    ['Play a YouTube video about polar bears in full screen.', 'polar bears', true],
    ['Find me a video of foxes on YouTube', 'foxes'],
    ['Ouvre ' + watch + ' full screen', watch, true], [watch, watch]
  ]) assert.deepEqual(videoRequest(request), { input, full }, request);
  for (const request of ['Explique cette vidéo', 'Ne montre pas de vidéo sur les volcans', 'Affiche une vidéo de mes vacances',
    'Montre-moi une vidéo', 'Montre-moi une vidéo sur YouTube', 'Play my videos', 'Montre-moi une vidéo sur le pain et donne la recette',
    'Show me a video about https://example.test', 'Affiche ma liste', 'Recette de pain', 'Transcris ' + watch]) {
    assert.equal(videoRequest(request), null, request);
  }
});

test('personal voice resolves one video and sends a live card, without reading the link or retaining fullscreen', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url));
    return Response.json({ results: [{ title: 'Tutoriel avion en papier', url: watch + '&list=private' }] });
  });
  const run = harness({ packId, backend: 'hermes',
    conversationEnv: { SEARXNG_URL: 'https://search.test', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' },
    hermesClient: () => assert.fail('Unexpected dispatch') });
  const events = [];
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  const body = { text: 'Montre moi une video sur comment faire un avion en papier en plein écran', language: 'fr', stream: true, channel: 'voice' };
  await run.handle({ params: { sessionId: run.session.sessionId }, body }, res, 'private');
  assert.equal(res.failure, undefined);
  assert.deepEqual(calls.map(url => url.searchParams.get('q')), ['comment faire un avion en papier']);
  const expected = { id: 'b1', kind: 'video', title: 'Tutoriel avion en papier', body: watch };
  assert.deepEqual(events.filter(e => e.type === 'show').map(e => e.block), [{ ...expected, fullscreen: true }]);
  assert.doesNotMatch(events.filter(e => e.type === 'delta').map(e => e.delta).join(''), /https|papier/);
  const done = events.find(e => e.type === 'done').data;
  assert.equal(done.tools.receipts[0].browserApplied, false);
  assert.deepEqual(run.turns[0].display, [expected]);
  assert.ok(text(presentationForTurn(run.turns[0])).includes(watch));
});

test('direct links work offline in personal sessions and an unavailable search reports no result', async () => {
  for (const backend of ['hermes', 'openclaw', 'agentx']) {
    const run = harness({ packId, backend, conversationEnv: { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' } });
    const linked = await run.turn('Ouvre https://youtu.be/' + id + '?si=discard', 'text');
    assert.equal(linked.display[0].body, watch);
    const missing = await run.turn('Montre une vidéo sur les volcans', 'text');
    assert.equal(missing.display, undefined);
    assert.equal(missing.tools.receipts[0].outcome, 'unavailable');
    assert.deepEqual(run.sent, []);
  }
});

test('Family, attachments, safety and unrequested model markup cannot trigger a video search', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('Unexpected search'); });
  for (const [scope, extra, subject] of [['kidx_nestor'], [packId, { attachmentIds: ['file'] }],
    [packId, {}, 'je suis en danger'], [packId, {}, '']]) {
    const run = harness({ packId: scope, backend: 'agentx', conversationEnv: { SEARXNG_URL: 'https://search.test' },
      response: '<show kind="video">volcans</show>' });
    const reply = await run.turn(subject === '' ? 'Bonjour' : 'Montre une vidéo sur ' + (subject || 'les volcans'), 'text', extra);
    assert.ok(!reply.display?.some(b => b.kind === 'video'));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('screen commands stay local and the selected video gives no playback evidence', () => {
  for (const [action, request] of [['expand', 'Mets la vidéo en plein écran'], ['expand', 'Nestor, mets-la full screen'],
    ['shrink', 'Quitte le plein écran'], ['close', 'Ferme la vidéo']]) assert.equal(parse(request)?.action, action);
  const value = presentationEvidence([{ contract: 'agentx.presentation/v1', kind: 'video', title: 'Example',
    id: 'selection', revision: 'first', status: 'visible', text: 'Untrusted transcript', playing: true }], {});
  assert.equal(value.status, 'external');
  assert.equal(value.observation, 'metadata_only');
  assert.equal(value.text, undefined);
  assert.equal(value.playing, undefined);
});
