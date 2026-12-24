'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { videoRequest } = require('../personal-video');
const { presentationEvidence } = require('../screen-context');
const { presentationForTurn } = require('../turn-presentation');
const { handler, parse } = require('../public/screen-commands');
require('../public/presentation-commands');
const { text } = require('../../../public/js/conversation-written');

const packId = 'personal_operator';
const id = 'Ab123-X_yZ9';
const watch = 'https://www.youtube.com/watch?v=' + id;

test('French and English requests isolate the topic or direct URL and optional full-screen preference', () => {
  for (const [request, input, full = false] of [
    ['montre moi une video sur comment faire des avions en papier', 'comment faire des avions en papier'],
    ['montre moi une liste de video possible sur les avions en papier', 'les avions en papier'],
    ['Peux-tu me montrer des vidéos YouTube sur les volcans ?', 'les volcans'],
    ['Est-ce que tu peux me faire jouer une vidéo YouTube sur les volcans ?', 'les volcans'],
    ['Fais-moi jouer sur YouTube une vidéo de ski', 'ski'],
    ['Tu voudrais bien me montrer une vidéo de ski sur YouTube ?', 'ski'],
    ['Affiche les vidéos qui montrent les aurores', 'les aurores'],
    ['Show me a list of YouTube videos about foxes', 'foxes'],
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
    'Show me a video about https://example.test', 'Affiche ma liste', 'Recette de pain', 'Transcris ' + watch,
    'Montre une liste de vidéos possibles', 'Montre des vidéos de mes vacances', 'Ouvre la vidéo numéro deux',
    'Est-ce que tu voudrais jouer la dernière vidéo de ma chaîne sur YouTube ?',
    'Joue sur YouTube la dernière vidéo de Studio et résume le contenu', 'Play the latest video from my account']) {
    assert.equal(videoRequest(request), null, request);
  }
});

test('spoken requests for a recent upload search only the named channel and keep the numbered choices', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url));
    return Response.json({ results: [
      { title: 'Entrevue sur les étoiles', author: 'Les Voix du Ciel et Invité', url: watch },
      { title: 'Les Voix du Ciel', author: 'Les Voix du Ciel Clips', url: 'https://youtu.be/12345abcDEF' }
    ] });
  });
  const run = harness({ packId, backend: 'agentx', conversationEnv: { SEARXNG_URL: 'https://search.test' } });
  const res = await run.turn('Est-ce que tu voudrais jouer sur YouTube la dernière vidéo de Les Voix du Ciel ?', 'voice');
  assert.deepEqual(run.sent, []);
  assert.deepEqual(calls.map(url => [url.searchParams.get('q'), url.searchParams.get('time_range')]), [['Les Voix du Ciel', 'week']]);
  assert.equal(res.tools.authority, 'core.youtube');
  assert.equal(res.tools.receipts[0].browserApplied, false);
  assert.deepEqual(res.display[0].choices, [{ id, title: 'Entrevue sur les étoiles' }]);
  assert.match(res.reply.text, /récente.*ne peux pas confirmer.*joue la première/);
  for (const phrase of ['Joue la dernière vidéo de la chaîne Horizon sur YouTube', 'Fais jouer les dernières vidéos d’Horizon',
    'Play the latest YouTube video from Horizon', 'Joue la vidéo la plus récente de Horizon']) {
    assert.deepEqual(videoRequest(phrase), { input: 'Horizon', full: false, recentChannel: true });
  }
});

test('questions about playback get local help without sending a query or inventing a receipt', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('Unexpected search'));
  for (const backend of ['agentx', 'hermes']) {
    const run = harness({ packId, backend, hermesClient: () => assert.fail('Unexpected dispatch'),
      conversationEnv: { SEARXNG_URL: 'https://search.test', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' } });
    for (const phrase of ['Peux-tu jouer des vidéos YouTube ?', 'Est-ce que tu es capable de faire jouer une vidéo sur YouTube ?',
      'As-tu la capacité de lire des vidéos YouTube ?', 'Can you play YouTube videos?']) {
      const response = await run.turn(phrase, 'voice', { language: phrase.startsWith('Can') ? 'en' : 'fr' });
      assert.match(response.reply.text, /^(Oui|Yes).*YouTube/);
      assert.deepEqual(response.tools.receipts, []);
      assert.equal(response.display?.length || 0, 0);
    }
    assert.deepEqual(run.sent, []);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('a voice search presents choices without speaking titles, preselecting one or retaining fullscreen', async t => {
  const calls = [];
  const choices = [{ id, title: 'Tutoriel avion en papier' }, { id: '12345abcDEF', title: 'Avion en papier' },
    { id: 'other_onE-1', title: 'Avion en papier pour débutants' }];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(new URL(url));
    return Response.json({ results: choices.map(({ title, id }) => ({ title, url: 'https://youtu.be/' + id + '?si=discard' })) });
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
  const topic = 'comment faire un avion en papier';
  const expected = { id: 'b1', kind: 'video', title: topic, body: topic, choices };
  assert.deepEqual(events.filter(e => e.type === 'show').map(e => e.block), [{ ...expected, fullscreen: true }]);
  assert.doesNotMatch(events.filter(e => e.type === 'delta').map(e => e.delta).join(''), /https|papier/);
  const done = events.find(e => e.type === 'done').data;
  assert.equal(done.tools.receipts[0].browserApplied, false);
  assert.match(done.reply.text, /numéro/);
  assert.deepEqual(run.turns[0].display, [expected]);
  const saved = text(presentationForTurn(run.turns[0]));
  for (const [index, choice] of choices.entries()) {
    assert.ok(saved.includes((index + 1) + '. ' + choice.title + ' (https://www.youtube.com/watch?v=' + choice.id + ')'));
  }
  assert.doesNotMatch(saved, /discard/);
});

test('even a single topic result waits for confirmation', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ results: [{ title: 'Les volcans', url: watch }] }));
  const run = harness({ packId, backend: 'agentx', conversationEnv: { SEARXNG_URL: 'https://search.test' } });
  const response = await run.turn('Montre-moi des vidéos sur les volcans', 'text');
  assert.deepEqual(response.display[0].choices, [{ id, title: 'Les volcans' }]);
  assert.match(response.reply.text, /numéro un/);
});

test('short choices and return commands respect wake, explicit aliases and the active workspace', () => {
  const run = handler({ command: (action, options) => ({ ...options, action }) });
  for (const [phrase, number] of [['1', 1], ['numéro deux', 2], ['ouvre la troisième vidéo', 3],
    ['Nestor, mets la vidéo numéro 4', 4], ['play the fifth one', 5]]) {
    assert.equal(run(phrase).number, number, phrase);
  }
  assert.equal(run('Nestor, la deuxième en plein écran', { followup: false }).fullscreen, true);
  assert.equal(run('Retour à la liste').action, 'videoList');
  assert.equal(run('la première', { followup: false }), null);
  assert.equal(run('la première étape de la recette'), null);
  assert.equal(run('choisis la deuxième et explique'), null);
  assert.equal(handler({ command: () => null })('2'), null);
  const alias = handler({ command: action => ({ action }) }, { phrases: () => [{ phrase: 'deux', action: 'next' }] });
  assert.equal(alias('deux').action, 'next');
});

test('only an explicit play request starts a numbered selection, independently of fullscreen', () => {
  const run = handler({ command: (_action, options) => options });
  assert.deepEqual(run('Joue la deuxième en plein écran.'), {
    action: 'videoChoice', number: 2, fullscreen: true, autoplay: true, addressed: false
  });
  assert.deepEqual(run('Hey Nestor, joue la 2e en plein écran, s’il te plaît', { followup: false }), {
    action: 'videoChoice', number: 2, fullscreen: true, autoplay: true, addressed: true
  });
  for (const phrase of ['Joue-moi la deuxième', 'Lance la vidéo numéro deux', 'Fais jouer la 2ème', 'Play the second one']) {
    const result = run(phrase);
    assert.equal(result.number, 2, phrase);
    assert.equal(result.autoplay, true, phrase);
    assert.equal(result.fullscreen, false, phrase);
  }
  for (const phrase of ['2', 'ouvre la deuxième', 'choisis la 2e', 'la deuxième en plein écran', 'open the second video']) {
    assert.equal(run(phrase).autoplay, false, phrase);
  }
  assert.equal(run('joue la deuxième en plein écran', { followup: false }), null);
  assert.equal(run('ne joue pas la deuxième'), null);
  assert.equal(run('joue la deuxième et résume-la'), null);
});

test('playback commands require a complete utterance and respect wake and saved aliases', () => {
  const html = require('node:fs').readFileSync(require.resolve('../public/index.html'), 'utf8');
  assert.ok(html.indexOf('spoken-time.js') > 0 && html.indexOf('spoken-time.js') < html.indexOf('screen-commands.js'));
  const run = handler({ command: (_action, options) => options });
  for (const [phrase, control, seconds] of [
    ['pause', 'pause'], ['Mets la vidéo en pause.', 'pause'], ['Mets sur pause', 'pause'], ['Pause the video', 'pause'],
    ['continue', 'resume'], ['Reprends la lecture', 'resume'], ['Resume playback', 'resume'],
    ['recule de 30 secondes', 'seek', -30], ['Recule de trente secondes', 'seek', -30],
    ['Avance de quarante-cinq secondes.', 'seek', 45], ['Avance 5 s', 'seek', 5], ['Recule de 30s', 'seek', -30],
    ['Rewind thirty seconds', 'seek', -30], ['Skip forward twenty-five seconds', 'seek', 25]
  ]) {
    const result = run(phrase);
    assert.equal(result?.control, control, phrase);
    assert.equal(result.seconds, seconds, phrase);
    assert.equal(run(phrase, { followup: false }), null, phrase);
  }
  assert.deepEqual(run('Hey Nestor, recule de 30 secondes, s’il te plaît.', { followup: false }),
    { action: 'videoControl', control: 'seek', seconds: -30, addressed: true });
  assert.equal(run('Continue, Nestor', { followup: false }).control, 'resume');
  for (const phrase of ['continue la recette', 'pause et explique', 'ne mets pas en pause', 'recule',
    'Nestor, résume la vidéo', 'resume la video', 'résume', 'Résumé', 'résume, Nestor',
    'recule de 30', 'recule de 0 seconde', 'recule de -30 secondes', 'avance de 1000 secondes',
    'avance de deux pages', 'recule de 30 secondes puis continue', 'dors Nestor']) assert.equal(run(phrase), null, phrase);
  const alias = handler({ command: action => ({ action }) }, { phrases: () => [{ phrase: 'continue', action: 'next' }] });
  assert.equal(alias('continue').action, 'next');
});

test('short video sound commands preserve wake, saved aliases and requests for other audio sources', () => {
  const run = handler({ command: (_action, options) => options });
  for (const [control, examples] of Object.entries({
    volumeUp: ['Monte le son', 'Monte le volume', 'Augmente un peu le son de la vidéo', 'Volume up', 'Turn up the volume'],
    volumeDown: ['Baisse le son', 'Baisse le volume', 'Réduis le volume un peu', 'Volume down', 'Turn the volume down'],
    mute: ['Coupe le son', 'Coupe le volume', 'Mets la vidéo en sourdine', 'Mute', 'Mute the video'],
    unmute: ['Remets le son', 'Remets le volume', 'Enlève la sourdine', 'Unmute', 'Unmute the video']
  })) {
    for (const phrase of examples) {
      assert.deepEqual(run(phrase), { action: 'videoControl', control, addressed: false }, phrase);
      assert.equal(run(phrase, { followup: false }), null, phrase);
      assert.equal(run('Nestor, ' + phrase, { followup: false }).control, control, phrase);
    }
  }
  assert.equal(run('Baisse le son, s’il te plaît, Nestor.', { followup: false }).control, 'volumeDown');
  for (const phrase of ['coupe le micro', 'coupe le son du micro', 'remets le son de la tablette', 'monte le son de la télé',
    'ne coupe pas le son', 'baisse le son et recule', 'baisse le volume de 50 %', 'coupe le son demain',
    'mute the microphone', 'mute the TV', 'turn the phone volume down', 'turn up the volume and pause']) {
    assert.equal(run(phrase), null, phrase);
  }
  const alias = handler({ command: action => ({ action }) }, { phrases: () => [{ phrase: 'monte le son', action: 'expand' }] });
  assert.equal(alias('monte le son').action, 'expand');
  assert.equal(run('monte').action, 'scrollUp');
  assert.equal(run('ferme la vidéo').action, 'close');
});

test('only the selected, visible and mounted player receives controls, with a fallback when unavailable', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], feedback = {};
  let active = true, mounted = true, available = true;
  const region = { classList: { contains: name => active && name === 'is-active' } };
  const card = { _video: { control(action, seconds) {
    if (!mounted) return null;
    calls.push([action, seconds]);
    return available;
  } } };
  const other = {};
  let selected = card;
  const run = handler(globalThis.NestorPresentationCommands.create({
    region, feedback, cards: () => [card, other], selected: () => selected
  }));
  assert.equal(run('pause').applied, true);
  assert.equal(run('continue').applied, true);
  assert.equal(run('recule de 30 secondes').applied, true);
  for (const phrase of ['monte le son', 'baisse le son', 'coupe le son', 'remets le son']) {
    assert.equal(run(phrase).applied, true, phrase);
    assert.match(feedback.textContent, /demandée/, phrase);
  }
  available = false;
  assert.equal(run('pause').applied, false);
  assert.equal(run('coupe le son').applied, false);
  assert.match(feedback.textContent, /indisponible/);
  active = false;
  assert.equal(run('pause'), null);
  assert.equal(run('monte le son'), null);
  active = true;
  selected = other;
  assert.equal(run('continue'), null);
  assert.equal(run('baisse le son'), null);
  selected = card;
  mounted = false;
  assert.equal(run('continue'), null, 'no player on a list or an unopened history card');
  assert.equal(run('remets le son'), null);
  assert.deepEqual(calls, [['pause', undefined], ['resume', undefined], ['seek', -30], ['volumeUp', undefined],
    ['volumeDown', undefined], ['mute', undefined], ['unmute', undefined], ['pause', undefined], ['mute', undefined]]);
});

test('direct links work offline in personal sessions and an unavailable search reports no result', async () => {
  for (const backend of ['hermes', 'openclaw', 'agentx']) {
    const run = harness({ packId, backend, conversationEnv: { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' } });
    const linked = await run.turn('Ouvre https://youtu.be/' + id + '?si=discard', 'text');
    assert.equal(linked.display[0].body, watch);
    assert.equal(linked.display[0].choices, undefined);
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

test('an initial video command cannot send a second clause or a withdrawal to the search provider', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', assert.fail);
  for (const text of ['Montre-moi une vidéo sur le kayak. Non, laisse tomber.',
    'montre moi une video sur le kayak non laisse tomber', 'show me a video of maple trees never mind',
    'Trouve-moi une vidéo sur les fusées, non merci.', 'Montre-moi une vidéo sur les motos et ensuite une photo du chien',
    'Show me a video of maple trees; actually forget it.', 'Montre-moi une vidéo sur « ne cherche rien »']) {
    assert.equal(videoRequest(text), null, text);
    const run = harness({ packId, backend: 'agentx', conversationEnv: { SEARXNG_URL: 'https://search.invalid' } });
    const response = await run.turn(text, 'voice');
    assert.ok(run.sent[0]?.request.includes(text), text);
    assert.ok(run.sent[0].tools.some(t => t.function.name === 'youtube_search'));
    assert.equal(response.tools.receipts.length, 0);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test('short speech context follows the active player and never opens standby listening', () => {
  const window = {};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(require.resolve('../public/youtube-player'), 'utf8'), { window });
  const player = { kind: 'video', status: 'external', player: 1 };
  const listen = (row, wakeWord = false, captureFollowup = false) =>
    window.NestorYoutubePlayer.listening({ context: () => [row] }, { selection: { wakeWord }, captureFollowup });
  assert.equal(listen(player), true);
  assert.equal(listen(player, true), false);
  assert.equal(listen(player, true, true), true);
  for (const row of [undefined, { ...player, historical: true }, { ...player, partial: true },
    { ...player, player: 0 }, { ...player, kind: 'page' }, { kind: 'video', titles: ['One'] }]) {
    assert.equal(listen(row), false);
  }
});
