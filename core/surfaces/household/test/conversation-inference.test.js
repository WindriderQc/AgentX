'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLocalConversation } = require('../conversation-inference');
const { createReplyChannels } = require('../reply-channels');

const opening = 'Je ne peux pas trouver de cartes de voyage à la montagne dans le coffre, mais je peux proposer une illustration si tu veux !';
const restated = 'Je ne peux pas trouver de vraies cartes de voyage dans le coffre, mais je peux proposer une illustration d’une montagne si tu veux !';

async function exchange(first, second, { name = 'artx_read', streaming = [true, true], channel = 'voice',
  packId = 'kidx_nestor', beforeTool, firstDelta, onSecondDelta, status = 'completed' } = {}) {
  const deltas = [], spoken = [], written = [], submitted = [];
  const channels = createReplyChannels({ onSay: s => spoken.push(s), onWritten: row => written.push(row.segment.text || '') });
  const tool = { function: { name, arguments: {} } };
  const familyTools = {
    names: [name, 'artx_present'], definitions: [], maxRounds: 1, maxCallsPerRound: 1,
    execute: async call => {
      assert.deepEqual(call, tool);
      beforeTool?.({ spoken, deltas });
      return { receipt: { tool: name, status }, message: { role: 'tool', content: 'Test result' } };
    }
  };
  const inference = { execute: async body => {
    const round = submitted.length;
    submitted.push(body.messages);
    const content = round ? second : first, calls = round || !name ? {} : { tool_calls: [tool] };
    if (!streaming[round]) return { ok: true, body: { message: { content, ...calls } } };
    return { ok: true, completion: Promise.resolve({ completed: true }), stream: (async function* () {
      for (const [index, delta] of (content.match(/[\s\S]{1,3}/g) || []).entries()) {
        yield JSON.stringify({ message: { content: delta } }) + '\n';
        if (!round && index === 3) firstDelta?.(deltas);
        if (round) onSecondDelta?.(deltas);
      }
      yield JSON.stringify({ message: calls, done: true }) + '\n';
    })() };
  } };
  const request = { backend: 'agentx', channel, session: { packId, scopeId: 'family' }, familyTools,
    pack: { childSafe: true }, streaming: streaming[0], agentxInstructions: 'Test', signal: new AbortController().signal,
    onDelta: s => { deltas.push(s); channels.push(s); } };
  const result = await runLocalConversation({ request, prepared: [{ role: 'user', content: 'Test' }], env: {}, inference });
  if (!channels.received) channels.push(result.text); // Same fallback as persona-turn.
  const projected = channels.end({ completed: true });
  return { result, submitted, deltas, spoken, written, projected };
}

function oneAnswer(turn, expected) {
  assert.equal(turn.result.text.trim(), expected);
  assert.ok(turn.result.text.startsWith(turn.deltas.join('')), 'Hermes requires the exact streamed prefix, including whitespace');
  assert.equal(turn.spoken.join('').trim(), expected);
  assert.equal(turn.written.join('').trim(), expected);
  assert.equal(turn.projected.say, expected);
  assert.equal(turn.projected.written.segments.map(row => row.text).join('').trim(), expected);
  if (turn.deltas.length) assert.equal(turn.deltas.join('').trim(), expected);
}

test('a Family scene selection projects the same announcement once with or without a held drawing preamble', async () => {
  const name = 'artx_present';
  for (const streaming of [[true, true], [false, false], [false, true], [true, false]]) {
    for (const announcement of ['Je prépare une illustration de deux ballons dans le ciel.',
      'Je vais afficher le ciel de ce soir.']) {
      const turn = await exchange(announcement, announcement, { name, streaming });
      oneAnswer(turn, announcement);
      assert.equal(turn.submitted[1].at(-2).content, announcement);
      assert.deepEqual(turn.result.tools.receipts, [{ tool: name, status: 'completed' }]);
    }
  }
});

test('a failed scene retains its explanation and a streaming failure still rejects the turn', async () => {
  const name = 'artx_present', status = 'failed';
  const intro = 'Je prépare une illustration du ciel.';
  const failure = 'Le tableau est indisponible.';
  for (const answer of [failure, intro + ' ' + failure]) {
    const turn = await exchange(intro, answer, { name, status });
    oneAnswer(turn, intro + ' ' + failure);
    assert.deepEqual(turn.result.tools.receipts, [{ tool: name, status }]);
  }
  await assert.rejects(exchange(intro, intro, { name, onSecondDelta() { throw new Error('stream failed'); } }), /stream failed/);
});

test('scene selection leaves early speech intact and streams a correction as soon as it differs', async () => {
  const first = 'Je vais afficher le ciel de ce soir.';
  const answer = 'Je vais afficher la météo de demain matin.';
  let early = false;
  const turn = await exchange(first, answer, {
    name: 'artx_present',
    firstDelta: deltas => assert.ok(deltas.length),
    beforeTool: ({ spoken }) => assert.equal(spoken.join('').trim(), first),
    onSecondDelta(deltas) {
      const stream = deltas.join('');
      if (stream.includes('météo') && !stream.includes('matin')) early = true;
    }
  });
  oneAnswer(turn, first + ' ' + answer);
  assert.ok(early);
});

test('Family voice publishes the opening before a read and omits a restated refusal from every projection', async () => {
  let started = false;
  const turn = await exchange(opening, restated, {
    firstDelta: deltas => { started = deltas.length > 0; },
    beforeTool: ({ spoken }) => assert.equal(spoken.join('').trim(), opening)
  });
  assert.equal(started, true, 'first words stream immediately');
  oneAnswer(turn, opening);
  assert.equal(turn.submitted.length, 2);
  assert.equal(turn.submitted[1].at(-2).content, opening, 'the raw assistant tool exchange remains intact');
  assert.equal(turn.result.metadata.toolRounds, 1);
  assert.deepEqual(turn.result.tools.receipts, [{ tool: 'artx_read', status: 'completed' }]);
});

test('a repeated tool introduction keeps only one copy across streamed and buffered responses', async () => {
  for (const streaming of [[true, true], [false, false], [false, true], [true, false]]) {
    oneAnswer(await exchange(opening, restated, { streaming }), streaming[0] ? opening : restated);
    oneAnswer(await exchange(opening, opening, { streaming, name: 'source_read' }), opening);
    oneAnswer(await exchange(opening, 'Un résultat distinct.', { streaming }), opening + ' Un résultat distinct.');
  }
});

test('preserve changes of facts, qualifications, polarity, and a useful new ending', async () => {
  for (const answer of [restated.replace('montagne', 'vallée'), restated.replace('ne peux pas', 'peux'),
    restated.replace('proposer', 'seulement proposer'), restated.replace('une illustration', '2 illustrations'),
    restated.replace('coffre', 'dossier'), opening + ' Un autre choix est possible.']) {
    oneAnswer(await exchange(opening, answer), opening + ' ' + answer);
  }
  const first = 'La température mesurée est de 4 degrés.';
  const next = first.replace('4', '8');
  const turn = await exchange(first + ' ', next);
  oneAnswer(turn, first + ' ' + next);
});

test('a distinct reply streams before its last chunk, and an explicit block keeps the surrounding words', async () => {
  const first = 'Je regarde le tableau de bord.';
  const second = 'Voici les détails du prochain passage de la station.';
  let deliveredEarly = false;
  oneAnswer(await exchange(first, second, { onSecondDelta(deltas) {
    const stream = deltas.join('');
    if (stream.includes('Voici') && !stream.includes('station')) deliveredEarly = true;
  } }), first + ' ' + second);
  assert.equal(deliveredEarly, true);
  const block = '<show kind="text">Exemple</show>';
  const turn = await exchange(first, first + ' ' + block + ' Voilà.');
  assert.equal(turn.result.text, first + ' ' + first + ' ' + block + ' Voilà.');
  assert.equal(turn.projected.display.length, 1);
  assert.match(turn.projected.say, /tableau de bord\. Je regarde le tableau de bord\./);
});

test('single passes, short emphasis, drawing, audio, typed and non-Family exchanges keep their own rules', async () => {
  oneAnswer(await exchange(opening + restated, '', { name: null }), opening + restated);
  oneAnswer(await exchange('Bravo ! ', 'Bravo !'), 'Bravo ! Bravo !');
  oneAnswer(await exchange(opening, opening, { name: 'get_sound' }), opening);
  for (const options of [{ name: 'artx_present' }, { channel: 'text' }, { packId: 'kidx_reader' }]) {
    oneAnswer(await exchange(opening + ' ', restated, options), opening + ' ' + restated);
  }
});
