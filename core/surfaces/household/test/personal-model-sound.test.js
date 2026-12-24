'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createSoundLibrary } = require('../sound-library');
const { bind, preselectSound, soundTools } = require('../turn-tools');
const { receiptSound } = require('../turn-receipts');

const sounds = createSoundLibrary();
const session = { packId: 'personal_operator', scopeId: 'personal', agentId: 'main' };
const owner = { session, ownerScreen: true, backend: 'agentx', sounds, soundTurnId: 'current',
  entry: { attachments: [], abort: new AbortController(), clientTurnId: 'current' }, safety: {} };
const call = play => ({ function: { name: 'get_sound', arguments: { query: 'elephant', play } } });

test('only direct commands for a named clip use the personal shortcut', () => {
  assert.equal(preselectSound(sounds, 'Fais-moi le bruit d’un éléphant.').id, 'elephant');
  assert.equal(preselectSound(sounds, 'Cet éléphant est immense. Est-ce que tu peux faire le bruit d’un oiseau?').id, 'bird');
  assert.equal(preselectSound(sounds, 'Play the sound of a wolf.').id, 'wolf');
  for (const text of ['Ne joue pas le son du loup.', '« Fais le son du loup »', 'Pourquoi le loup pousse-t-il ce cri ?',
    'Je cherche une vidéo du cri du loup.', 'Le loup', 'Fais le son du loup sans faire de bruit.',
    'Fais-moi entendre le loup. Non, laisse tomber.', 'Play the sound of a wolf on YouTube.']) {
    assert.equal(preselectSound(sounds, text), null, text);
  }
});

test('personal playback is independent of the local wording, with no family grants or page navigation', async () => {
  const text = 'J’aimerais écouter un pachyderme barrir.';
  assert.equal(sounds.select(text), null);
  const h = harness({ packId: session.packId, backend: 'agentx', sounds,
    response: body => body.messages.at(-1).role === 'tool' ? 'Voici son barrissement.'
      : { message: { tool_calls: [call(true), call(true)] } } });
  const result = await h.turn(text, 'voice', { soundPlayback: true });
  assert.ok(h.sent[0].tools.some(tool => tool.function.name === 'get_sound'));
  assert.equal(result.tools.receipts.length, 1);
  assert.deepEqual(result.sound, { ...sounds.get('elephant'), play: 'after-reply' });
  assert.equal(h.turns[0].soundId, 'elephant');
});

test('looking up a personal clip without requesting playback never attaches it', async () => {
  const h = harness({ packId: session.packId, backend: 'agentx', sounds,
    response: body => body.messages.at(-1).role === 'tool' ? 'Oui.' : { message: { tool_calls: [call(false)] } } });
  const result = await h.turn('Ton catalogue contient-il un barrissement ?', 'text', { soundPlayback: true });
  assert.equal(result.tools.receipts[0].availability, 'available');
  assert.equal(result.tools.receipts[0].playbackRequested, false);
  assert.equal(result.sound, null);
});

test('ephemeral personal playback works with and without the shortcut and acquires no persistent activity tools', async () => {
  const h = harness({ packId: session.packId, backend: 'agentx', sounds, kitchenTimer: {},
    validClientTurnId: id => Boolean(id), failContext: name => assert.fail('read private context: ' + name),
    response: body => body.messages.at(-1).role === 'tool' ? 'Voilà.'
      : body.tools?.some(t => t.function.name === 'get_sound') ? { message: { tool_calls: [call(true)] } } : 'Voici le son.' });
  h.session.ephemeral = true;
  const say = (text, turnId) => h.turn(text, 'text', { ephemeral: true, soundPlayback: true, turnId });
  const direct = await say('Fais-moi le bruit d’un éléphant.', 'direct');
  assert.equal(direct.sound.id, 'elephant');
  assert.ok(!direct.tools.receipts.some(r => r.tool === 'get_sound'));
  const free = await say('Un pachyderme qui barrit, je pourrais entendre ça ?', 'free');
  assert.equal(free.sound.id, direct.sound.id);
  assert.ok(free.tools.receipts.some(r => r.tool === 'get_sound' && r.turnId === 'free' && r.playbackRequested));
  assert.ok(h.sent.every(body => !body.tools?.some(t => t.function.name === 'family_kitchen_timer')));
});

test('disabling personal clips also blocks a direct command from bypassing the grant', async () => {
  const h = harness({ packId: session.packId, backend: 'agentx', sounds,
    preferencesFor: () => ({ read: async () => ({ values: { tool_get_sound: false } }) }) });
  for (const text of ['Fais-moi le bruit d’un éléphant.', 'Un pachyderme qui barrit, je pourrais entendre ça ?']) {
    const result = await h.turn(text, 'voice', { soundPlayback: true });
    assert.equal(result.sound, null);
    assert.ok(!h.sent.at(-1).tools?.some(t => t.function.name === 'get_sound'));
  }
});

test('the personal sound grant adds only the clip catalog and preserves separately bound tools', () => {
  const { personalSound, localTimer, familyTools } = bind({ ...owner, kitchenTimer: {},
    env: { HOUSEHOLD_FAMILY_TOOLS: 'network_devices,source_read' } });
  assert.deepEqual(personalSound.names, ['get_sound']);
  assert.deepEqual(localTimer.names, ['family_kitchen_timer']);
  assert.equal(familyTools, null);
  for (const change of [
    { soundTurnId: null }, { sounds: null }, { preselected: true }, { ownerScreen: false }, { backend: 'openclaw' },
    { features: { tool_get_sound: false } }, { session: { ...session, scopeId: 'family' } },
    { session: { ...session, agentId: 'specialist' } }, { session: { ...session, llmx: true } },
    { inputOnly: true }, { member: true }, { picture: true }, { consult: true }, { guardianSession: true },
    { safety: { flagIds: ['danger'] } }, { entry: { ...owner.entry, attachments: [{}] } }
  ]) assert.equal(soundTools({ ...owner, ...change }), null, JSON.stringify(change));
});

test('only an observed Core receipt of this personal turn can select a local clip', async () => {
  const { receipt } = await soundTools(owner).execute(call(true));
  const proof = { authority: 'agentx/core', status: 'observed', receipts: [receipt] };
  const check = (evidence, extra) => receiptSound({ pack: { id: session.packId, childSafe: false },
    clipPlayer: true, sounds, soundTurnId: 'current', evidence, ...extra });
  assert.equal(check(proof).id, 'elephant');
  for (const change of [{ turnId: 'older' }, { availability: 'unavailable' }, { playbackRequested: false },
    { status: 'failed' }, { soundId: '../outside' }, { tool: 'other' }]) {
    assert.ok(!check({ ...proof, receipts: [{ ...receipt, ...change }] }));
  }
  assert.ok(!check({ ...proof, status: 'unavailable' }));
  assert.ok(!check({ ...proof, authority: 'other' }));
  assert.ok(!check(proof, { clipPlayer: false }));
  assert.ok(!check(proof, { preselected: true }));
});

test('native clip discovery and playback stay separate even when the client can play clips', async () => {
  const { callSecretaryTool } = require('../secretary-mcp');
  for (const play of [undefined, false, 'true', true]) {
    const result = await callSecretaryTool('get_sound', { query: 'elephant', play }, { sounds });
    assert.equal(result.structuredContent.playbackRequested, play === true ? true : undefined);
  }
  const conversationEnv = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture' };
  for (const soundPlayback of [false, true]) {
    const h = harness({ packId: session.packId, backend: 'hermes', sounds, conversationEnv, hermesClient: async request => {
      assert.equal(request.soundEnabled, soundPlayback);
      return { text: 'Le barrissement.', metadata: { model: 'synthetic' }, tools: { status: 'observed', receipts: [] }, soundId: 'elephant' };
    } });
    const result = await h.turn('J’aimerais écouter un pachyderme barrir.', 'voice', { soundPlayback });
    assert.equal(result.sound?.id, soundPlayback ? 'elephant' : undefined);
  }
});
