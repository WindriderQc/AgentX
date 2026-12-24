'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { harness } = require('./fixtures/persona-journey.cjs');
const { videoRequest } = require('../personal-video');
const tools = require('../video-tools');
const service = require('../../../src/services/youtubeTools');
const { handleOwnerMcp } = require('../../../src/services/mcpOwnerTools');
const { presentationEvidence } = require('../screen-context');

const packId = 'personal_operator';
const conversationEnv = { SEARXNG_URL: 'https://search.invalid' };
const query = 'pliage avion papier';
const text = 'Sur YouTube, ça me tenterait de voir comment on plie du papier pour faire un avion.';
const row = { contract: 'agentx.presentation/v1', id: 'list', revision: 'rev1', kind: 'video',
  status: 'external', observation: 'metadata_only', titles: ['Planeur', 'Avion supersonique'] };
const mockSearch = t => t.mock.method(global, 'fetch', async url => {
  assert.equal(new URL(url).origin, conversationEnv.SEARXNG_URL);
  assert.equal(new URL(url).searchParams.get('q'), query);
  return Response.json({ results: ['Ab123-X_yZ9', 'Cd123-X_yZ9', 'Ef123-X_yZ9'].map((id, i) =>
    ({ title: query + ' ' + (i + 1), url: 'https://youtu.be/' + id })) });
});
const call = (name, args) => ({ function: { name, arguments: args } });
const answer = (...tool_calls) => body => body.messages.at(-1).role === 'tool'
  ? 'Voilà.' : { message: { content: '', tool_calls } };

async function stream(run, text, screen) {
  const events = [];
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  const body = { text, stream: true, channel: 'voice', language: 'fr', screen };
  await run.handle({ params: { sessionId: run.session.sessionId }, body }, res, 'private');
  assert.equal(res.failure, undefined);
  assert.ok(events.some(e => e.type === 'done'), JSON.stringify(events.at(-1)));
  return events;
}

test('a spoken request outside the shortcut grammar can search through the personal model', async t => {
  const searched = mockSearch(t);
  assert.equal(videoRequest(text), null);
  const run = harness({ packId, backend: 'agentx', conversationEnv,
    response: answer(call('youtube_search', JSON.stringify({ query })), call('youtube_play', { number: 1 })) });
  const events = await stream(run, text, []);
  assert.equal(searched.mock.callCount(), 1);
  const offered = run.sent[0].tools.map(item => item.function.name);
  assert.ok(offered.includes('youtube_search'));
  assert.ok(!offered.includes('youtube_play'));
  assert.equal(events.filter(e => e.type === 'youtube-play').length, 0);
  const block = events.find(e => e.type === 'show').block;
  assert.equal(block.kind, 'video');
  assert.equal(block.choices.length, 3);
  assert.deepEqual(run.turns[0].display, [block]);
  assert.equal(events.find(e => e.type === 'done').data.tools.receipts[0].status, 'completed');
  const result = JSON.parse(run.sent[1].messages.find(m => m.role === 'tool').content);
  assert.deepEqual(result.choices[0], { number: 1, title: query + ' 1' });
  assert.equal(result.youtubeTicket, undefined);
});

test('spoken video search allows a clarification before searching for an unclear subject', async t => {
  const searched = mockSearch(t);
  const run = harness({ packId, backend: 'agentx', conversationEnv, response: () => 'Peux-tu préciser le nom ?' });
  const events = await stream(run, 'Je voudrais voir des vidéos pour apprendre à fabriquer des lampes en…', []);
  assert.match(run.sent[0].request, /erreur de dictée/);
  assert.ok(run.sent[0].tools.some(item => item.function.name === 'youtube_search'));
  assert.equal(searched.mock.callCount(), 0);
  assert.ok(!events.some(e => e.type === 'youtube-play' || e.type === 'show'));
});

test('the model can match a title on a live list, without replaying the action from history', async t => {
  const search = mockSearch(t);
  const run = harness({ packId, backend: 'agentx', conversationEnv,
    response: answer(call('youtube_play', { number: 2, fullscreen: true })) });
  const events = await stream(run, 'Ça va être le supersonique, fais partir ça en grand.', [row]);
  assert.match(run.sent[0].request, /Avion supersonique/);
  assert.deepEqual(events.filter(e => e.type === 'youtube-play'),
    [{ type: 'youtube-play', id: row.id, revision: row.revision, number: 2, fullscreen: true }]);
  assert.equal(search.mock.callCount(), 0);
  assert.doesNotMatch(JSON.stringify(run.turns), /youtube-play|autoplay/);
  assert.deepEqual(presentationEvidence([row], {}).choices[1], { number: 2, title: row.titles[1] });
  for (const bad of [{ partial: true }, { titles: [] }, { titles: [''] }, { revision: '' }, { status: 'unavailable' }]) {
    assert.equal(tools.picker({ ...row, ...bad }), null);
  }
});

test('invalid model arguments, unoffered choices and interrupted actions never reach the browser', async t => {
  const fetch = mockSearch(t);
  for (const args of [{ query: 'https://youtu.be/Ab123-X_yZ9' }, { query, url: 'x' }, { query, fullscreen: 'true' }, { query: '  ' }]) {
    assert.equal((await service.perform('youtube_search', args, { env: conversationEnv })).data.status, 'refused');
  }
  assert.equal(fetch.mock.callCount(), 0);
  for (const args of [{ number: 0 }, { number: 3 }, { number: '2' }, { number: 1, url: 'x' }]) {
    assert.equal((await service.perform('youtube_play', args, { count: 2 })).data.status, 'refused');
  }
  const entry = { attachments: [], abort: new AbortController() };
  const options = { entry, session: {}, ownerScreen: true, backend: 'agentx', env: conversationEnv, event: assert.fail,
    body: { stream: true, screen: [row] } };
  for (const other of [{ blocked: true }, { ownerScreen: false }, { session: { llmx: true } }, { entry: { attachments: ['x'] } }]) {
    assert.equal(tools.bind({ ...options, ...other }), null);
  }
  const list = tools.bind(options);
  const { receipt } = await list.execute(call('youtube_play', { number: 2 }));
  entry.abort.abort();
  list.complete({ tools: { status: 'observed', authority: 'agentx/core', receipts: [receipt] } }, []);
  const forged = tools.bind({ ...options, entry: { ...entry, abort: new AbortController() } });
  forged.complete({ tools: { status: 'observed', authority: 'agentx/core', receipts: [receipt] } }, []);
});

test('native input-only delivery consumes one fresh owner MCP receipt and forwards no screen data', async t => {
  const callOwner = (name, args) => handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  const old = process.env.SEARXNG_URL;
  process.env.SEARXNG_URL = conversationEnv.SEARXNG_URL;
  t.after(() => { if (old === undefined) delete process.env.SEARXNG_URL; else process.env.SEARXNG_URL = old; });
  mockSearch(t);
  let ticket;
  const run = harness({ packId, backend: 'hermes', conversationEnv: { ...conversationEnv, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture' },
    hermesClient: async request => {
      assert.equal(request.youtubeEnabled, true);
      assert.equal(request.currentContent, text);
      assert.equal(request.youtube, undefined);
      assert.equal(request.turnContext, undefined);
      const result = await callOwner('youtube_search', { query });
      ticket = result.result.structuredContent.youtubeTicket;
      assert.ok(ticket);
      return { text: 'Fais ton choix.', metadata: { model: 'synthetic' }, tools: { status: 'observed', receipts: [] }, youtubeTicket: ticket };
    } });
  const result = await run.turn(text, 'text', { screen: [row] });
  assert.equal(result.display[0].choices.length, 3);
  assert.ok(!JSON.stringify(result).includes(ticket));
  assert.equal(service.take(ticket, 0), null);
  assert.equal((await callOwner('youtube_play', { number: 1, url: 'x' })).result.isError, true);
});

test('browser only requests autoplay on the same still open picker', t => {
  const prior = global.window;
  t.after(() => { global.window = prior; });
  global.window = {};
  require('../public/youtube-player');
  const event = { id: row.id, revision: row.revision, number: 2, fullscreen: true };
  const { playChoice } = window.NestorYoutubePlayer;
  for (const current of [null, { ...row, titles: undefined }, { ...row, id: 'new' }, { ...row, revision: 'rev2' }]) {
    playChoice({ context: () => [current], command: assert.fail }, event);
  }
  const board = { context: () => [row], command: (...args) => args };
  assert.deepEqual(playChoice(board, event), ['videoChoice', { number: 2, autoplay: true, fullscreen: true }]);
  assert.equal(playChoice(board, { ...event, number: 3 }), undefined);
});

test('repeated native searches retain order with independent single-use tickets and controls', async t => {
  const old = process.env.SEARXNG_URL;
  process.env.SEARXNG_URL = conversationEnv.SEARXNG_URL;
  t.after(() => { if (old === undefined) delete process.env.SEARXNG_URL; else process.env.SEARXNG_URL = old; });
  const fetch = mockSearch(t);
  const first = await service.handlers.youtube_search({ query, fullscreen: true });
  const second = await service.handlers.youtube_search({ query, recentChannel: false, language: 'fr' });
  assert.equal(fetch.mock.callCount(), 1);
  assert.notEqual(first.youtubeTicket, second.youtubeTicket);
  assert.deepEqual(first.choices, second.choices);
  const current = service.take(second.youtubeTicket, 0).block;
  const original = service.take(first.youtubeTicket, 0).block;
  assert.deepEqual(current.choices, original.choices);
  assert.equal(current.fullscreen, undefined);
  assert.equal(original.fullscreen, true);
  assert.equal(service.take(first.youtubeTicket, 0), null);
  await service.handlers.youtube_search({ query, language: 'en' });
  await service.handlers.youtube_search({ query, language: 'fr' });
  assert.equal(fetch.mock.callCount(), 3);
});

test('a model-written companion and the real picker have distinct presentation ids', async t => {
  mockSearch(t);
  const run = harness({ packId, backend: 'agentx', conversationEnv, response: body =>
    body.messages.at(-1).role === 'tool' ? 'Voici. <show kind="text" title="Papier">Une feuille suffit.</show>'
      : { message: { tool_calls: [call('youtube_search', { query })] } } });
  const events = await stream(run, text, []);
  const cards = events.filter(e => e.type === 'show').map(e => e.block);
  assert.deepEqual(cards.map(c => c.kind), ['text', 'video']);
  assert.notEqual(cards[0].id, cards[1].id);
});

test('an empty literal voice search lets the model repair a public topic once without playing an old list', async t => {
  const topic = 'pliage avion papyé';
  const utterance = 'Montre-moi une vidéo sur ' + topic;
  const seen = [];
  t.mock.method(global, 'fetch', async url => {
    const q = new URL(url).searchParams.get('q');
    seen.push(q);
    return Response.json({ results: q !== query ? [] : ['Ab123-X_yZ9', 'Cd123-X_yZ9', 'Ef123-X_yZ9'].map(id =>
      ({ title: query, url: 'https://youtu.be/' + id })) });
  });
  const run = harness({ packId, backend: 'agentx', conversationEnv, response: answer(call('youtube_search', { query })) });
  const events = await stream(run, utterance, [row]);
  assert.deepEqual(seen, [topic, 'site:youtube.com ' + topic, query]);
  assert.ok(JSON.stringify(run.sent[0].messages).includes(utterance));
  assert.ok(JSON.stringify(run.sent[0].messages).includes('correction phonétique'));
  assert.deepEqual(run.sent[0].tools.map(t => t.function.name), ['youtube_search']);
  assert.equal(events.find(e => e.type === 'show').block.body, query);
  seen.length = 0;
  const repeated = harness({ packId, backend: 'agentx', conversationEnv,
    response: answer(call('youtube_search', { query: topic.toUpperCase() })) });
  await stream(repeated, utterance);
  assert.deepEqual(seen, [topic, 'site:youtube.com ' + topic]);
});

test('voice search transport failures stay local', async t => {
  t.mock.method(global, 'fetch', async () => new Response(null, { status: 503 }));
  const run = harness({ packId, backend: 'agentx', conversationEnv });
  await stream(run, 'Montre-moi une vidéo sur les avions');
  assert.equal(run.sent.length, 0);
});

test('a video provider timeout in a successful search response stays local', async t => {
  t.mock.method(global, 'fetch', async () => Response.json({ results: [], unresponsive_engines: [['youtube', 'timeout']] }));
  const run = harness({ packId, backend: 'agentx', conversationEnv });
  await stream(run, 'Montre-moi une vidéo sur les avions');
  assert.equal(run.sent.length, 0);
});
