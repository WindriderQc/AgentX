'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const service = require('../../../src/services/presentationControl');
const { handleOwnerMcp } = require('../../../src/services/mcpOwnerTools');
const commands = require('../public/screen-commands');
const media = require('../video-tools');
const video = { contract: 'agentx.presentation/v1', id: 'selected', revision: 'A', kind: 'video',
  status: 'external', observation: 'metadata_only', player: 1, hasChoices: true };
const page = { ...video, status: 'visible', kind: 'text', player: undefined, text: 'synthetic' };
const seek = { action: 'seek', seconds: -30 };
const packId = 'personal_operator';

async function stream(h, row, text) {
  const events = [];
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  await h.handle({ params: { sessionId: h.session.sessionId },
    body: { text, stream: true, channel: 'voice', language: 'fr', screen: [row] } }, res, 'private');
  assert.equal(res.failure, undefined);
  assert.ok(events.some(e => e.type === 'done'));
  return events.filter(e => e.type === 'presentation-control');
}

test('an indirect playback request works without a search provider and only on the same live player', async () => {
  const text = 'J’ai raté son explication, peux-tu revenir une demi-minute en arrière dans ce que je regarde ?';
  assert.equal(commands.handler({ command: assert.fail })(text), null);
  const h = harness({ packId, backend: 'agentx', response: body => body.messages.at(-1).role === 'tool'
    ? 'Je demande un retour en arrière.' : { message: { tool_calls: [{ function: { name: service.name, arguments: seek } }] } } });
  const events = await stream(h, video, text);
  assert.deepEqual(events, [{ type: 'presentation-control', id: 'selected', revision: 'A', player: 1, ...seek }]);
  assert.equal(h.sent[0].tools.some(t => t.function.name === 'youtube_search'), false);
  assert.doesNotMatch(JSON.stringify(h.turns), /presentation-control|controlTicket/);
  const board = row => ({ context: () => [row], command: (...args) => args });
  assert.deepEqual(commands.applyEvent(board(video), events[0]), ['videoControl', { control: 'seek', seconds: -30 }]);
  for (const change of [{ revision: 'B' }, { id: 'other' }, { player: 2 }, { titles: ['one'] }, { partial: true }, { historical: {} }]) {
    assert.equal(commands.applyEvent(board({ ...video, ...change }), events[0]), undefined);
  }
  for (const action of ['__proto__', 'openTab', 'show', 'videoChoice', 'next']) {
    assert.equal(commands.applyEvent(board(video), { ...events[0], action }), undefined);
  }
});

test('native owner control needs fresh proof, no page transfer, no action on replay', async () => {
  let controlTicket;
  const h = harness({ packId, backend: 'hermes', conversationEnv: { HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1',
    HOUSEHOLD_HERMES_TOKEN: 'fixture', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' },
    hermesClient: async request => {
      assert.equal(request.turnContext, undefined);
      assert.equal(request.youtube, undefined);
      if (!controlTicket) {
        const reply = await handleOwnerMcp({ id: 1, jsonrpc: '2.0', method: 'tools/call',
          params: { name: service.name, arguments: { action: 'textBigger' } } });
        controlTicket = reply.result.structuredContent.controlTicket;
        assert.ok(controlTicket);
      }
      return { text: 'Je le demande.', metadata: { model: 'synthetic' }, tools: { status: 'observed', receipts: [] }, controlTicket };
    } });
  const events = await stream(h, page, 'Les caractères sont minuscules, tu pourrais les grossir un peu ?');
  assert.equal(events.length, 1);
  assert.equal(commands.applyEvent({ context: () => [page], command: action => action }, events[0]), 'textBigger');
  assert.deepEqual(await stream(h, page, 'Un peu plus gros, encore.'), []);
  assert.ok(!JSON.stringify(h.turns).includes(controlTicket));
});

test('control offers depend on the selected surface and grants, never a URL or a request to reveal hidden content', async () => {
  const opt = { ownerScreen: true, session: {}, backend: 'agentx', body: { stream: true, screen: [video] },
    entry: { attachments: [], abort: new AbortController() }, event: assert.fail };
  for (const delta of [{ blocked: true }, { ownerScreen: false }, { session: { llmx: true } },
    { body: { stream: false, screen: [video] } }, { entry: { attachments: ['file'] } }]) assert.equal(media.bind({ ...opt, ...delta }), null);
  for (const change of [{ player: undefined }, { titles: [] }, { status: 'unavailable' }, { historical: true }, { kind: 'secret' }])
    assert.equal(service.target({ ...video, ...change }), null);
  for (const args of [{ action: 'pause', seconds: 10 }, { ...seek, seconds: 0 }, { ...seek, seconds: '3' },
    { ...seek, seconds: 4000 }, { ...seek, url: 'x' }, { action: 'show' }, { action: 'openTab' }, { action: '__proto__' }])
    assert.equal(service.prepare(args).data.status, 'refused');
  assert.equal(service.prepare(seek, service.target(page).actions).data.status, 'refused');
  assert.equal(service.prepare({ action: 'videoList' }, service.target({ ...video, hasChoices: false }).actions).data.status, 'refused');
  const bound = media.bind(opt);
  const { receipt } = await bound.execute({ function: { name: service.name, arguments: seek } });
  assert.equal(receipt.status, 'completed');
  opt.entry.abort.abort();
  bound.complete({ tools: { status: 'observed', authority: 'agentx/core', receipts: [receipt] } }, []);
});
