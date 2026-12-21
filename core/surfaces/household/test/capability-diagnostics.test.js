'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const alerts = require('../../../src/services/alertService');
const { remember, published } = require('../capability-diagnostics');
const { deniedSubject, candidates } = require('../../../src/services/conversations/capabilityDenial');
const { videoRequest } = require('../personal-video');

const packId = 'personal_operator';
const session = { scopeId: 'personal', packId, sessionId: 'PRIVATE_SESSION_ID' };
const conversationEnv = { SEARXNG_URL: 'https://search.invalid' };
const question = 'Des vidéos YouTube avec du pliage en papier, ça serait chouette. PRIVATE_QUESTION';
const reply = 'Désolé, je n’ai pas la capacité de jouer des vidéos YouTube. PRIVATE_REPLY';
const native = { status: 'observed', authority: 'hermes', receipts: [], runId: 'PRIVATE_NATIVE' };
const local = { status: 'observed', authority: 'agentx/core', offered: ['youtube_search'], receipts: [] };
function events(t) {
  const captured = [];
  t.mock.method(alerts, 'evaluateEvent', async event => { captured.push(event); });
  return captured;
}
function submit(options = {}, context = {}) {
  const entry = options.entry || {};
  remember(entry, { ownerScreen: true, backend: 'agentx', ...context });
  const turn = { entry, session, channel: 'voice', userText: question, replyText: reply, toolEvidence: local, ...options };
  published(turn);
  published(turn); // single-use observation, even if a delivery callback repeats
}

test('a retained local refusal raises one content-free Core alert after publication', async t => {
  const captured = events(t);
  assert.equal(videoRequest(question), null);
  const h = harness({ packId, backend: 'agentx', conversationEnv, response: reply });
  const result = await h.turn(question, 'voice');
  assert.equal(h.sent.length, 1);
  assert.ok(result.tools.offered.includes('youtube_search'));
  assert.match(h.turns[0].replyText, /YouTube/);
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0], {
    source: 'nestor', component: 'nestor', metric: 'possible_capability_denial', value: 1,
    additionalData: { backend: 'agentx', channel: 'voice', tools: 'youtube_search',
      basis: 'Core offered the tool on this turn.', incidentKey: 'agentx/offered/youtube_search' }
  });
  assert.ok(!JSON.stringify(result).includes('possible_capability_denial'));
});

test('the actual Hermes input-only journey uses a turn-enabled tool without adding native context', async t => {
  const captured = events(t);
  const h = harness({ packId, backend: 'hermes', conversationEnv: { ...conversationEnv, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
    HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture' },
    hermesClient: async request => {
      assert.equal(request.currentContent, question);
      assert.equal(request.youtube, undefined);
      return { text: 'I cannot play YouTube videos.', metadata: { model: 'synthetic' }, tools: native };
    } });
  await h.turn(question, 'text');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].additionalData.tools, 'youtube_search');
  assert.match(captured[0].additionalData.basis, /native profile/);
  assert.doesNotMatch(JSON.stringify(captured), /PRIVATE|synthetic/);
});

test('eligibility distinguishes direct speech, consulted reads and native discovery from actual offers', t => {
  const captured = events(t);
  submit({ toolEvidence: { ...local, offered: [], spokenDialogue: 'direct' }, replyText: 'Je ne peux pas consulter ton calendrier.' },
    { spoken: { personalReads: { names: ['personal_calendar'] } } });
  submit({ toolEvidence: { ...local, offered: ['source_read'] }, replyText: 'Je n’ai pas accès aux prévisions météo.' });
  submit({ toolEvidence: { ...native, receipts: [{ tool: 'tool_describe', status: 'completed' }] },
    replyText: 'I do not have access to the calendar.' }, { backend: 'hermes' });
  assert.deepEqual(captured.map(event => event.additionalData.incidentKey), [
    'agentx/consultation/personal_calendar', 'agentx/offered/source_read', 'hermes/catalogue/personal_calendar'
  ]);
});

test('disabled tools, stale scopes, failed calls, private turns and real limitations stay silent', t => {
  const captured = events(t);
  for (const change of [
    { session: { ...session, ephemeral: true } }, { entry: { ephemeral: true } },
    { session: { ...session, llmx: true } }, { session: { ...session, scopeId: 'family' } },
    { session: { ...session, agentId: 'specialist' } }, { entry: { workId: 'work' } }, { entry: { detached: true } },
    { safety: { flagIds: ['flag'] } }, { entry: { abort: { signal: { aborted: true } } } },
    { toolEvidence: { ...local, status: 'not_supported' } }, { toolEvidence: { ...local, offered: [] } },
    { toolEvidence: { ...local, offered: ['youtube_PRIVATE_QUESTION'] } },
    { toolEvidence: { ...local, conversationRelay: {} } },
    { toolEvidence: { ...local, receipts: [{ tool: 'youtube_search', status: 'failed' }] } },
    { toolEvidence: { ...local, receipts: [{ tool: 'youtube_search', status: 'completed' }] } }
  ]) submit(change);
  for (const replyText of ['Ça marche.', '« Je ne peux pas utiliser YouTube. »', 'I cannot guarantee YouTube playback.',
    'Je ne peux pas confirmer la lecture sur YouTube.', 'Je ne peux pas ouvrir YouTube sans autorisation.',
    'Je ne peux pas télécharger cette vidéo.', 'Je ne peux pas lancer la fusée.', 'I cannot get or read this.']) {
    submit({ replyText });
  }
  submit({}, { ownerScreen: false });
  submit({ toolEvidence: native }, { backend: 'hermes' });
  submit({ toolEvidence: { ...native, offered: [] } }, { backend: 'hermes', youtube: { names: ['youtube_search'] } });
  submit({ toolEvidence: native, replyText: 'Je ne peux pas ajuster le volume.' }, { backend: 'hermes' });
  submit({ toolEvidence: native, replyText: 'I cannot play sound clips.' }, { backend: 'hermes' });
  assert.deepEqual(captured, []);
});

test('player controls require a live player and a text card permits only its own controls', t => {
  const captured = events(t);
  const context = screen => ({ backend: 'hermes', youtube: require('../video-tools').bind({
    ownerScreen: true, session, entry: { abort: new AbortController(), attachments: [] },
    backend: 'hermes', body: { stream: true, screen: [screen] }, env: conversationEnv
  }) });
  const card = { id: 'b1', revision: 'r1', contract: 'agentx.presentation/v1', kind: 'text', status: 'visible' };
  const video = { ...card, kind: 'video', status: 'external', observation: 'metadata_only', player: 1 };
  const turn = { toolEvidence: native, replyText: 'Je ne peux pas régler le volume de la vidéo.' };
  submit(turn, context(card));
  assert.deepEqual(captured, []);
  submit(turn, context(video));
  assert.equal(captured[0].additionalData.tools, 'control_presentation');
  submit({ toolEvidence: native, replyText: 'Je ne peux pas passer en plein écran.' }, context(card));
  assert.equal(captured[1].additionalData.tools, 'control_presentation');
});

test('new tool names supply topical words automatically without triggering on generic verbs', () => {
  const names = ['get_telescope', 'read_constellations'];
  assert.deepEqual(candidates(names, deniedSubject('I cannot use the telescope.'), ''), ['get_telescope']);
  assert.deepEqual(candidates(names, deniedSubject('Je ne peux pas faire ça.'), 'Les constellations ?'), ['read_constellations']);
  assert.deepEqual(candidates(names, deniedSubject('I cannot read this.'), ''), []);
});

test('an alert sink failure never prevents or repeats delivery', async t => {
  const report = t.mock.method(alerts, 'evaluateEvent', async () => { throw new Error('offline'); });
  const h = harness({ packId, backend: 'agentx', conversationEnv, response: reply });
  await h.turn(question, 'voice');
  assert.equal(h.turns.length, 1);
  assert.equal(report.mock.callCount(), 1);
});
