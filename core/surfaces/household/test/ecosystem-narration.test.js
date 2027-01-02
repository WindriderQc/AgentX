'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { householdUserText } = require('../../../src/services/conversations/protectedSources');
const { createScreenServices } = require('../screen-services');
const { narrate, compose } = require('../ecosystem-narration');

const env = { HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture',
  HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
const text = 'Montre-moi l’écosystème et explique les chiffres du réseau et du Pipeline.';
const output = 'Bienvenue. Le réseau compte 四十-huit appareils. Le Pipeline affiche mille deux cents tâches terminées. On poursuit ?';
const owner = () => ({ sessionId: 'test', scopeId: 'personal', packId: 'personal_operator' });
const at = '2026-01-03T18:02:01.000Z';
const screenPages = createScreenServices({ env: {} });

function fixture(alter = () => {}) {
  const run_id = 'run_fixture', session_id = 'native_fixture';
  const data = {
    network_devices: { counts: { total: 43, online: 17 }, lastScanAt: at, stale: false,
      coverage: { status: 'complete' }, devices: ['PRIVATE-ROW'] },
    ecosystem_snapshot: { mode: 'pipeline', readOnly: true, authority: 'aio-ops-runtime-bridges', schemaVersion: 5,
      generatedAt: at, pipelineSource: { status: 'ok', authority: 'mongodb-pipeline-api' },
      pipeline: { countScope: 'all-pipeline-statuses', countsComplete: false,
        counts: { queued: 9, in_progress: 2, blocked: 3, review: 5, done: 612 } } }
  };
  const names = Object.keys(data).map(key => 'mcp__agentx_core__' + key);
  const events = names.map((tool, i) => ({ event: 'tool.completed', run_id, tool, tool_call_id: 'call' + i }));
  const calls = names.map((name, i) => ({ id: 'call' + i, function: { name: 'tool_call',
    arguments: JSON.stringify({ calls: [{ name, arguments: {} }] }) } }));
  const user = { role: 'user', content: text, timestamp: 101 };
  alter({ data, calls, events, user });
  const results = Object.values(data).map((value, i) => ({ role: 'tool', tool_call_id: 'call' + i, tool_name: names[i],
    content: '<untrusted_tool_result source="' + names[i] + '">\nExternal data.\n\n'
      + JSON.stringify({ result: JSON.stringify(value) }) + '\n</untrusted_tool_result>' }));
  const rows = [user, { role: 'assistant', tool_calls: calls }, ...results.reverse(), { role: 'assistant', content: output }];
  const posts = [], saves = [], reads = [];
  const client = createHermesTransport({ env, persist: async (_, state) => saves.push(state), archive: async () => {},
    fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/runs')) { posts.push(JSON.parse(init.body)); return Response.json({ run_id }); }
      if (url.endsWith('/events')) {
        const chunks = output.match(/.{1,5}/gu).map(delta => ({ run_id, event: 'message.delta', delta }));
        return new Response([...events, ...chunks, { run_id, event: 'run.completed' }]
          .map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''));
      }
      if (url.includes('/api/sessions/')) {
        reads.push(url);
        return Response.json({ session_id, data: rows.map(row => ({ ...row, session_id })) });
      }
      assert.ok(url.endsWith('/v1/runs/' + run_id));
      return Response.json({ run_id, session_id, completed: true, status: 'completed', output, created_at: 100, completed_at: 110 });
    } });
  return { client, posts, saves, reads };
}

test('the same scoped readings reach speech, display transcript and replay from a single native request', async () => {
  const { client, posts, saves, reads } = fixture();
  const run = harness({ packId: 'personal_operator', backend: 'hermes', screenPages, conversationEnv: env, hermesClient: client });
  const result = await run.turn(text, 'voice');
  assert.deepEqual(posts.map(p => p.input), [[{ role: 'user', content: text }]]);
  assert.equal(reads.length, 1);
  assert.equal(result.display.filter(b => b.kind === 'page').length, 1);
  const answer = result.reply.text;
  assert.match(answer, /Bienvenue.*17 en ligne sur 43 appareils.*partiel.*612 terminées.*On poursuit/s);
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(run.turns), /PRIVATE-ROW|四十|mille deux/);
  assert.equal(run.turns[0].replyText, answer);
  assert.match(JSON.stringify(run.turns[0].written), /612 terminées/);
  const journal = saves.at(-1);
  assert.equal(journal.receipt.output, output);
  assert.doesNotMatch(JSON.stringify(journal), /PRIVATE-ROW|call0/);
  assert.equal(journal.ecosystemCounts.network_devices.at, at);
  let spoken = '';
  const replay = await narrate({ session: { ...owner(), sessionId: run.session.sessionId, hermesRuntime: journal },
    turnId: journal.turnId, text, [householdUserText]: text, channel: 'voice', onDelta: d => { spoken += d; } }, client);
  assert.equal(replay.text, answer);
  assert.equal(spoken, answer);
  assert.equal(posts.length, 1);
  assert.equal(reads.length, 1);
});

test('missing or inconsistent run, call, user or source evidence never authorizes totals', async () => {
  for (const alter of [
    ({ events }) => { delete events[0].run_id; },
    ({ events }) => { events[0].tool_call_id = 'foreign'; },
    ({ events }) => { events[0].error = true; },
    ({ events }) => { events[0].is_error = true; },
    ({ events }) => { events.pop(); },
    ({ user }) => { user.content = 'Prior question'; },
    ({ calls }) => { calls[0].function.arguments = 'malformed'; },
    ({ data }) => { data.network_devices.counts.online = 500; data.ecosystem_snapshot.pipelineSource.status = 'offline'; }
  ]) {
    const { client } = fixture(alter);
    let spoken = '';
    const result = await narrate({ session: owner(), text, [householdUserText]: text, channel: 'voice',
      onDelta: delta => { spoken += delta; } }, client);
    assert.equal(result.text, spoken);
    assert.match(spoken, /ne peux pas confirmer.*appareils.*ne peux pas confirmer.*Pipeline/);
    assert.doesNotMatch(spoken, /\d|quatre|mille|四十/);
  }
});

test('long tours keep the opening conversational and withhold unsupported later numbers, including split tokens', async () => {
  const session = { ...owner(), hermesRuntime: { ecosystemNarration: 'fr', ecosystemCounts: { network_devices: { total: 899 } } } };
  let speech = '';
  const question = 'Continue, et les appareils ?';
  const result = await narrate({ session, text: question, onDelta: d => { speech += d; }, onActivity() {} }, async request => {
    request.onDelta('Allons-y.');
    request.onActivity({ kind: 'interim' });
    assert.equal(speech, 'Allons-y.');
    request.onDelta('\nLe réseau compte vingt-');
    request.onDelta('neuf appareils. Voici la carte.');
    assert.doesNotMatch(speech, /vingt|899/);
    return Object.freeze({ text: 'Le réseau compte vingt-neuf appareils. Voici la carte.' });
  });
  assert.match(speech, /Allons-y.*ne peux pas confirmer.*Voici la carte/s);
  assert.doesNotMatch(result.text, /899|vingt/);
  assert.match(compose('There are 42 devices.', { network_devices: { stale: true, partial: true, online: 0, total: 1 } }, 'en'),
    /outdated.*partial.*0 online out of 1/);
  assert.equal(compose('Voici la vue. <show kind="page">iss</show>', null, 'fr'), 'Voici la vue. <show kind="page">iss</show>');
  for (const request of [{ text: 'Traduis ce texte sur les appareils.' }, { text, attachments: [{}] },
    { text, session: { scopeId: 'family' } }, { text: 'Lis le bilan de l’écosystème.' }]) {
    const input = { session, ...request };
    await narrate(input, async original => assert.equal(original, input));
  }
});

test('a first sentence reaches the audio boundary during the run, and cancellation drops any pending counts', async () => {
  const stop = new AbortController();
  const deltas = [];
  await narrate({ text, session: owner(), signal: stop.signal, onDelta: d => deltas.push(d) }, async request => {
    request.onDelta('On commence.');
    request.onDelta(' Le réseau mentionne 321 appareils.');
    assert.deepEqual(deltas, ['On commence. ']);
    stop.abort();
    return { text: 'On commence. Le réseau mentionne 321 appareils.' };
  });
  assert.deepEqual(deltas, ['On commence. ']);
});

test('the complete aggregate stays separate from a short result list and keeps zero values', async () => {
  const { client } = fixture(({ data }) => {
    data.ecosystem_snapshot.pipeline.countsComplete = true;
    data.ecosystem_snapshot.pipeline.truncated = true;
    data.ecosystem_snapshot.pipeline.counts.blocked = 0;
  });
  const result = await narrate({ session: owner(), text, [householdUserText]: text, channel: 'voice' }, client);
  assert.match(result.text, /global du Pipeline.*0 bloquées.*612 terminées/);
  assert.doesNotMatch(result.text, /partiel/);
});

test('a numeric task selector or non-prose body is never rewritten as a count', () => {
  const command = '<show kind="page">pipeline task=1234</show><show kind="code">42 devices</show>';
  const output = compose(command + ' Le réseau compte 234 appareils.', null, 'fr');
  assert.ok(output.startsWith(command));
  assert.doesNotMatch(output, /234 appareils/);
});

test('a guide can ask the listener to select a device without asserting a count', () => {
  const guidance = 'Sélectionne un appareil. Clique sur une tâche du Pipeline.';
  assert.equal(compose(guidance, null, 'fr'), guidance);
  assert.match(compose('Il y a un appareil.', null, 'fr'), /ne peux pas confirmer/);
  assert.match(compose('Il y a un seul appareil.', null, 'fr'), /ne peux pas confirmer/);
});
