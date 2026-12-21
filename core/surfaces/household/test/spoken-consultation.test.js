'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const spoken = require('../spoken-consultation');
const { runLocalConversation } = require('../conversation-inference');
const { readReplyFrames } = require('../persona-catalog');
const { prepare } = require('../persona-relay-turn');
const { personalReads } = require('../spoken-personal-reads');

const env = { HOUSEHOLD_SPOKEN_HOST: 'speaker', HOUSEHOLD_THINKER_HOST: 'worker' };
const family = { sessionId: 'f', packId: 'kidx_nestor', scopeId: 'family', modeId: 'family' };
const personal = { sessionId: 'p', packId: 'personal_operator', scopeId: 'personal', modeId: 'operator' };
const target = key => ({ model: key, hostUrl: 'http://' + key, contextSize: 8192 });
const pack = { id: 'kidx_nestor', childSafe: true, maxTokens: 512, systemPrompt: 'Family scope.' };
const request = () => ({ backend: 'agentx', session: family, channel: 'voice', text: 'Question originale',
  agentxInstructions: 'Scoped worker instructions', pack, history: [], spoken: { context: 'Source publique', consulting() {} } });
const result = (model, content, fields = {}) => ({ ok: true, metadata: { model, hostUrl: target(model).hostUrl },
  ...(model !== 'worker' && { stream: [JSON.stringify({ model, done: true, done_reason: 'stop', message: { content }, ...fields })],
    completion: Promise.resolve({ completed: true, terminalComplete: true }) }),
  body: { model, done: true, done_reason: 'stop', message: { content }, ...fields } });
const run = (req, execute) => runLocalConversation({ request: req, prepared: [{ role: 'user', content: req.text }],
  inference: { execute }, consumerContract: 'household-test', env });

test('only ordinary scoped microphone sessions can use a local pair', () => {
  assert.ok(spoken.enabled(family, 'voice', env)); assert.ok(spoken.enabled(personal, 'voice', env));
  for (const invalid of [{ ...family, scopeId: 'personal' }, { ...personal, agentId: 'other' },
    { ...personal, ephemeral: true }, { ...personal, modeId: 'open' }, { ...family, llmx: {} }]) assert.equal(spoken.enabled(invalid, 'voice', env), false);
  assert.equal(spoken.enabled(family, 'text', env), false);
  assert.equal(spoken.enabled(family, 'voice', {}), false);
});

test('a direct spoken reply has a single nonthinking call, canonical voice text, no tools', async t => {
  t.mock.method(spoken, 'pinned', target);
  const req = request(), deltas = [], calls = [];
  req.onDelta = delta => deltas.push(delta);
  const reply = await run(req, async (body, options) => {
    calls.push(body); assert.equal(options.hostUrl, 'http://speaker'); assert.equal(body.think, false); assert.equal(body.stream, true);
    assert.equal(body.tools, undefined); assert.ok(body.format); assert.match(body.messages.at(-1).content, /Question originale$/);
    return result('speaker', JSON.stringify({ mode: 'parler', texte: 'Oui.' }));
  });
  assert.equal(calls.length, 1); assert.deepEqual(deltas, ['Oui.']); assert.equal(reply.tools.spokenDialogue, 'direct');
});

test('interrupting the foreground waits for verified release and discards its decision', async () => {
  for (const verified of [true, false]) {
    const controller = new AbortController();
    let settled = false, release;
    const receipt = new Promise((resolve, reject) => { release = () => verified ? resolve({ completed: true }) : reject(new Error('unverified release')); });
    const reply = spoken.decide({ ...request(), signal: controller.signal, onSettled: () => { settled = true; } },
      { execute: async () => {
        controller.abort();
        return { ...result('speaker', '{"mode":"consulter","texte":""}'), completion: receipt };
      } }, 'test', env, target);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    release();
    await assert.rejects(reply, verified ? { name: 'AbortError' } : /unverified release/);
    assert.equal(settled, verified);
  }
});

test('a consultation uses the original request, same scope and only its own tools', async t => {
  t.mock.method(spoken, 'pinned', target);
  const req = request(), called = [];
  req.spoken.consulting = () => called.push('consulting');
  req.familyTools = { names: ['family_read'], definitions: ['only family'], maxRounds: 1, maxCallsPerRound: 1,
    execute: async () => { called.push('read'); return { message: { role: 'tool', content: '42' }, receipt: { tool: 'family_read' } }; } };
  const reply = await run(req, async (body, options) => {
    if (body.model === 'speaker') return result('speaker', JSON.stringify({ mode: 'consulter', texte: 'Une autre intention' }));
    assert.equal(body.thinkingMode, 'auto'); assert.equal(options.hostUrl, 'http://worker'); assert.equal(options.retry.enabled, false);
    assert.equal(body.messages[1].content, req.text); assert.equal(body.messages[0].content, req.agentxInstructions);
    if (body.tools) { assert.deepEqual(body.tools, ['only family']); return result('worker', '', { message: { tool_calls: [{ function: { name: 'family_read' } }] } }); }
    return result('worker', 'Quarante-deux.');
  });
  assert.deepEqual(called, ['consulting', 'read']); assert.equal(reply.text, 'Quarante-deux.'); assert.equal(reply.tools.spokenDialogue, 'consulted');
});

test('incomplete and misrouted decisions cannot be spoken or execute a tool', async () => {
  const req = request();
  const limited = await spoken.decide(req, { execute: async () => result('speaker', '{"mode":', { done_reason: 'length' }) }, 'test', env, target);
  assert.equal(limited.mode, 'consulter');
  await assert.rejects(spoken.decide(req, { execute: async () => result('wrong', '{}') }, 'test', env, target));
  await assert.rejects(readReplyFrames([JSON.stringify({ done: true, done_reason: 'length', message: { content: 'part' } })], () => {}), { code: 'VOICE_REPLY_INCOMPLETE' });
  await assert.rejects(readReplyFrames([JSON.stringify({ done: false })], () => {}), /before completion/);
  req.history = [{ role: 'user', content: 'a'.repeat(2300) }, { role: 'assistant', content: 'Fin.' }];
  assert.equal(spoken.messagesFor(req), null);
});

test('Family keeps short exchanges together and defers oversized dialogue to the full turn', () => {
  const exchanges = Array.from({ length: 8 }, (_, index) => [
    { role: 'user', content: 'Question ' + index }, { role: 'assistant', content: 'Réponse ' + index }
  ]).flat();
  const req = { ...request(), history: exchanges };
  assert.deepEqual(spoken.messagesFor(req).slice(1, -1), exchanges);
  assert.deepEqual(spoken.messagesFor({ ...req, session: personal }).slice(1, -1), exchanges.slice(-4));
  req.history = exchanges.map(message => ({ ...message, content: message.content.padEnd(300, 'x') }));
  assert.equal(spoken.messagesFor(req), null);
});

test('private reads enforce the operation before invoking Core', async () => {
  let invoked = 0;
  const tools = personalReads(personal, {}, async (name, args) => {
    invoked++; assert.equal(name, 'personal_calendar'); assert.equal(args.action, 'list'); return { structuredContent: { events: [] } };
  });
  assert.equal(personalReads(family, {}), null);
  const filters = { timeMin: '2030-01-01T01:00:00Z', timeMax: '2030-01-02T01:00:00Z' };
  for (const [name, args] of [['personal_calendar', { ...filters, action: 'create' }],
    ['personal_calendar', JSON.stringify({ ...filters, action: 'create' })],
    ['list_personal_tasks', '{'], ['list_personal_tasks', 'null'], ['list_personal_tasks', ''], ['other', {}]]) {
    assert.equal((await tools.execute({ function: { name, arguments: args } })).receipt.status, 'refused');
  }
  for (const args of [filters, JSON.stringify(filters)]) {
    assert.equal((await tools.execute({ function: { name: 'personal_calendar', arguments: args } })).receipt.status, 'completed');
  }
  assert.equal(invoked, 2);
});

test('the spoken decision learns about available reads, the timer and the active player without an utterance filter', () => {
  const req = { ...request(), session: personal, pack: { ...pack, id: personal.packId, childSafe: false } };
  const prompt = () => spoken.messagesFor(req)[0].content;
  assert.doesNotMatch(prompt(), /agenda|minuterie|contrôler la vidéo/);
  req.spoken.personalReads = personalReads(personal, {});
  req.localTimer = { names: ['family_kitchen_timer'] };
  req.youtube = { names: ['youtube_search'] };
  assert.match(prompt(), /agenda.*tâches personnelles.*consulter/);
  assert.match(prompt(), /minuterie.*consulter/);
  assert.doesNotMatch(prompt(), /contrôler la vidéo/);
  req.youtube.names = ['control_presentation'];
  assert.match(prompt(), /contrôler la vidéo.*consulter/);
  assert.doesNotMatch(prompt(), /YouTube/);
  req.youtube.names = ['youtube_play'];
  assert.match(prompt(), /jouer une vidéo YouTube.*consulter/);
  assert.doesNotMatch(prompt(), /trouver ou montrer/);
});

test('only a pending consulted turn detaches and its original id owns the worker', async () => {
  const entry = { abort: new AbortController() }, active = new Map([['f', entry]]), started = [];
  await prepare({ entry, session: family, backend: 'agentx', conversationEnv: env, channel: 'voice', clientTurnId: 'turn-a',
    streaming: true, memberWork: { start: (...args) => started.push(args) }, activePersonaTurns: active, res: { end() {} },
    conversations: { acceptTurn: async () => ({ duplicate: false }) }, userText: 'Question' });
  assert.equal(entry.detach(), false); entry.consulting = true;
  entry.generated = 'Audible'; assert.equal(entry.detach(), false); entry.generated = '';
  assert.equal(entry.detach(), true); assert.equal(entry.detach(), false); assert.equal(active.size, 0);
  assert.deepEqual(started[0].slice(0, 2), ['f', 'turn-a']);
});

test('the foreground sees completed exchanges while an accepted lookup owns its unanswered question', async t => {
  t.mock.method(spoken, 'pinned', target);
  const rows = [{ clientTurnId: 'active', outcome: 'pending', inputText: 'lookup' },
    { clientTurnId: 'prior', outcome: 'completed', inputText: 'old', replyText: 'resolved' }];
  const memberWork = { active: () => [{ turnId: 'active' }] };
  const selected = spoken.followupHistory(rows, family, memberWork, 'agentx', 'voice', env);
  assert.deepEqual(selected, [rows[1]]);
  const req = request();
  req.history = require('../persona-records').sessionHistoryMessages(selected, { ...pack, historyTurns: 4 });
  const reply = await run(req, async body => {
    assert.equal(body.model, 'speaker'); assert.deepEqual(body.messages.slice(1,3).map(m => m.content), ['old','resolved']);
    return result('speaker', JSON.stringify({ mode: 'parler', texte: 'Pip.' }));
  });
  assert.equal(reply.tools.spokenDialogue, 'direct');
  assert.equal(spoken.followupHistory(rows, family, memberWork, 'agentx', 'text', env), rows);
});

test('the spoken screen context keeps complete scoped facts and defers large panels', () => {
  const compact = spoken.screenReference({ kind: 'text', status: 'visible', title: 'Panorama', text: 'Twelve' });
  assert.match(compact, /Twelve/);
  const large = spoken.screenReference({ kind: 'page', status: 'visible', title: 'Panorama', read: 'x'.repeat(2000),
    artx: { status: 'available', caption: 'Lune' } });
  assert.match(large, /Panorama/); assert.match(large, /consult the scoped source/); assert.match(large, /Lune/);
  assert.ok(!large.includes('x'.repeat(20))); assert.equal(spoken.screenReference({ status: 'none' }), '');
});

test('an unverified spoken principal outcome does not trigger another dispatch', async () => {
  let calls = 0;
  const inference = { execute: async () => { calls++; } };
  await assert.rejects(spoken.decide(request(), inference, {}, { ...env, HOUSEHOLD_SPOKEN_HOST: 'agentx-primary' },
    undefined, async () => undefined), /voice stream is unavailable/);
  assert.equal(calls, 0);
});

test('the principal handles scoped speech and the admitted guardian reply keeps its evidence', async () => {
  for (const session of [family, personal]) {
    const req = { ...request(), session, pack: { ...pack, childSafe: session === family } };
    for (const relay of [false, true]) {
      const calls = [];
      const inference = { execute: () => assert.fail('unexpected additional dispatch'), conversation: async (body, options) => {
        calls.push(body);
        assert.equal(body.model, 'agentx-primary'); assert.equal(body.think, false);
        assert.equal(options.requireOccupied, true); assert.equal(options.relayHostKey, 'guardian');
        assert.equal(options.directRelay, true);
        assert.equal(Boolean(options.familyInstructions), session === family);
        assert.deepEqual(body.format.properties.mode.enum, ['parler', 'consulter']);
        assert.equal(options.relayRequest.format, undefined);
        assert.ok(options.relayRequest.messages.every(m => m.role !== 'system'));
        if (!relay) return result('principal', '{"mode":"parler","texte":"Bonjour !"}');
        const reply = result('backup', 'À toi de deviner !');
        reply.metadata.conversationContinuity = { state: 'backup', hostKey: 'guardian', model: 'backup' };
        // Even a stale adapter's notice must stay out of the Household speech stream.
        reply.conversationNotice = 'Voici le gardien.';
        return reply;
      } };
      const deltas = [];
      req.onDelta = text => deltas.push(text);
      const reply = await runLocalConversation({ request: req, prepared: [], inference, consumerContract: 'test',
        env: { ...env, HOUSEHOLD_SPOKEN_HOST: 'agentx-primary', HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', HOUSEHOLD_SPOKEN_RELAY_HOST: 'guardian' } });
      assert.equal(calls.length, 1);
      assert.equal(reply.text, relay ? 'À toi de deviner !' : 'Bonjour !');
      assert.equal(deltas.join(''), reply.text);
      if (relay) assert.equal(reply.tools.conversationRelay.completed, true);
      else assert.equal(reply.tools.spokenDialogue, 'direct');
    }
  }
});

test('personal voice can consult for a freely phrased video choice without replacing scoped reads', async t => {
  t.mock.method(spoken, 'pinned', target);
  const req = { ...request(), session: personal, pack: { ...pack, id: personal.packId, childSafe: false },
    text: 'Je prendrais celle avec le planeur, fais partir ça en grand.' };
  const entry = { abort: new AbortController(), attachments: [] };
  const events = [];
  const row = { contract: 'agentx.presentation/v1', id: 'list', revision: 'r', kind: 'video',
    status: 'external', observation: 'metadata_only', titles: ['Acrobatie', 'Planeur'] };
  req.youtube = require('../video-tools').bind({ ownerScreen: true, session: personal, backend: 'agentx', entry,
    body: { stream: true, screen: [row] }, env: { SEARXNG_URL: 'https://search.invalid' }, event: (...e) => events.push(e) });
  req.spoken.personalReads = personalReads(personal, { personalTasks: { list() {} } });
  const reply = await run(req, async body => {
    if (body.model === 'speaker') {
      assert.match(body.messages[0].content, /YouTube.*consulter/);
      return result('speaker', '{"mode":"consulter","texte":""}');
    }
    if (body.messages.at(-1).role === 'tool') return result('worker', 'Le planeur.');
    const names = body.tools.map(d => d.function.name);
    assert.ok(names.includes('youtube_play') && names.includes('youtube_search') && names.includes('list_personal_tasks'));
    return result('worker', '', { message: { tool_calls: [{ function: { name: 'youtube_play', arguments: { number: 2, fullscreen: true } } }] } });
  });
  req.youtube.complete(reply, []);
  assert.deepEqual(events, [['youtube-play', { id: 'list', revision: 'r', number: 2, fullscreen: true }]]);
});
