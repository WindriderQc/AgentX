'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createSoundLibrary } = require('../sound-library');
const shortcuts = require('../personal-shortcuts');
const screen = require('../public/screen-commands');
const { handleOwnerMcp } = require('../../../src/services/mcpOwnerTools');
const { handleMcpMessage } = require('../../../src/services/mcpSkillBus');
const control = require('../../../src/services/presentationControl');
const pages = require('../../../public/js/screen-pages').createCatalog([
  { id: 'iss', label: 'Station spatiale', href: '/example/iss', mode: 'frame' },
  { id: 'math-lab', label: 'Math Lab', href: '/example/math', mode: 'frame' }
]);
const inventory = fs.readFileSync(require.resolve('../../../../docs/NESTOR_CAPABILITIES.md'), 'utf8');
const disabled = Object.fromEntries(Object.keys(shortcuts).map(name => [name, () => null]));
const base = { packId: 'personal_operator', backend: 'agentx', shortcuts: disabled, screenPages: pages,
  conversationEnv: { SEARXNG_URL: 'https://search.invalid', PERSONAL_CONVERSATION_WORK_MODE: 'observe' },
  sounds: createSoundLibrary(), ambient: { weather: async () => null, preparedWeather: async () => null },
  kitchenTimer: { perform: assert.fail }, validClientTurnId: Boolean };
const list = { contract: 'agentx.presentation/v1', status: 'external', observation: 'metadata_only',
  id: 'list', revision: 'A', kind: 'video', titles: ['Premier', 'Autre'] };
const player = { ...list, titles: undefined, player: 1, hasChoices: true };
function check(path, names) {
  const reviewed = inventory.split('\n').filter(line => line.startsWith('| ' + path + ' |'))
    .flatMap(line => line.split('|')[3].trim().split(/\s+/));
  assert.ok(reviewed.length);
  assert.deepEqual([...names].sort(), reviewed.sort(), 'Review the ' + path + ' capability inventory and its model path');
  assert.equal(new Set(names).size, names.length, path + ' duplicate');
}
test('review the composed public, private and restricted repertoires independently', async () => {
  const rpc = { id: 1, jsonrpc: '2.0', method: 'tools/list' };
  const general = require('../../graphysx/center').appendTool(
    require('../../../integrations/runtime-bridges/ecosystem-snapshot-mcp').mergeTools(
      require('../secretary-mcp').mergeTools(await handleMcpMessage(rpc))));
  const owner = await handleOwnerMcp(rpc);
  for (const [path, catalog] of [['General', general], ['Owner', owner]]) {
    const tools = catalog.result.tools;
    check(path, tools.map(t => t.name));
    for (const t of tools) {
      assert.ok(t.description?.trim() && t.inputSchema?.type === 'object', t.name);
      if (path === 'Owner') assert.equal(typeof require('../../../src/services/mcpOwnerTools').HANDLERS[t.name], 'function', t.name);
    }
  }
  check('Family', [...require('../family-tools').FAMILY_ELIGIBLE_TOOLS, require('../family-display-tool').NAME, require('../family-screen-read').NAME]);
  check('Guardian', require('../guardian-read-tools').CATALOGUE.map(t => t.name));
  check('Consultation', require('../spoken-personal-reads').personalReads({ packId: base.packId, scopeId: 'personal' }).names);
  check('Shortcut', Object.keys(shortcuts));
  check('Screen', screen.actions);
  const actions = new Set(control.definition().inputSchema.properties.action.enum);
  assert.deepEqual(new Set([...screen.actions.filter(a => !['openTab', 'show'].includes(a)),
    ...screen.playerActions, 'seek', 'videoList']), actions);
  for (const action of screen.actions) assert.equal(actions.has(action), !['openTab', 'show'].includes(action), action);
});

test('personal follow-ups compose the answer in one inference per turn with shortcuts disabled', async () => {
  const table = '<show kind="table">| A | B |\n|---|---|\n| 10 | 25 |</show>';
  const gear = '<show kind="list">- Lampe\n- Gants</show>';
  const replies = ['D’accord. ' + table + gear, 'Bien sûr. ' + gear + table, 'Deux articles.'];
  const h = harness({ ...base, response: () => replies.shift() });
  const cases = [
    ['Compare mes deux sites et liste mon matériel.', ['table', 'list']],
    ['Inverse les deux pour que je commence par mon sac.', ['list', 'table']],
    ['Dis-moi seulement combien il y a d’articles à voix haute.', []]
  ];
  for (const [i, [text, kinds]] of cases.entries()) {
    const result = await h.turn(text, i ? 'voice' : 'text');
    assert.equal(h.sent.length, i + 1);
    assert.match(h.sent[i].prefix, /fewest useful <show> blocks in this same reply/);
    const blocks = result.display || [];
    assert.deepEqual(blocks.map(b => b.kind), kinds);
    assert.deepEqual(result.written.segments.filter(s => s.kind === 'display').map(s => s.blockId), blocks.map(b => b.id));
    assert.doesNotMatch(result.reply.text, /Lampe|Gants|<show/);
  }
  const history = h.sent[1].messages.find(m => m.role === 'assistant');
  assert.match(history.content, /kind="table"[\s\S]+kind="list"/);
});

async function probe(text, selected, channel = 'voice', overrides = {}) {
  const h = harness({ ...base, ...overrides });
  const events = [];
  const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; } };
  const body = { text, channel, screen: selected ? [selected] : [], soundPlayback: true, stream: true, turnId: 'synthetic' };
  await h.handle({ params: { sessionId: h.session.sessionId }, body }, res, 'private');
  assert.equal(res.failure, undefined);
  assert.ok(events.some(e => e.type === 'done'));
  assert.ok(h.sent[0]?.request.includes(text), 'model lost the request: ' + text);
  return { offered: h.sent[0].tools.map(t => t.function.name).sort(), events, h };
}

test('direct, indirect, ASR-like and withdrawn requests have the same eligible offer with every personal shortcut disabled', async () => {
  const cases = ['Montre-moi une vidéo sur les baleines', 'Fais-moi le bruit du loup', 'Mets une minuterie de deux minutes',
    'Montre-moi la station spatiale', 'Joue la deuxième en plein écran', 'Pause', 'Reviens 30 secondes en arrière',
    'Me semble que ça serait le fun de voir les baleines de près.', 'Chu curieux, comment y font ça au juste ?',
    'Ne lance rien, je lis juste la liste.'];
  const all = new Set();
  for (const selected of [null, list, player]) {
    const baseline = (await probe('Bonjour', selected)).offered;
    assert.equal(baseline.includes('youtube_play'), selected === list);
    assert.equal(baseline.includes('control_presentation'), selected === player);
    for (const name of baseline) all.add(name);
    for (const [i, text] of cases.entries()) {
      const { offered, events } = await probe(text, selected, i % 2 ? 'text' : 'voice');
      assert.deepEqual(offered, baseline, text);
      assert.equal(events.some(e => ['youtube-play', 'presentation-control', 'timer', 'show'].includes(e.type)), false, text);
    }
  }
  check('Personal', [...all]);
});

test('a personal owner can capture and resume the same engineering proposal without a local shortcut', async () => {
  const name = 'pipeline_brief';
  const capture = { action: 'capture', requestId: 'd9074a51-1498-4d7d-bd57-225da5779cda',
    title: 'Sort archives', objective: 'Sort archives by date and verify ordering.' };
  const read = { action: 'read', pipelineId: '1234' };
  const seen = [];
  const handlers = { [name]: async input => {
    seen.push(input);
    return { pipelineId: '1234', stage: 'proposal', title: capture.title };
  } };
  const call = args => ({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name, arguments: args } });
  for (const [text, args, channel] of [
    ['Ça serait utile de trier les archives par date. Tu me ferais une carte de développement ?', capture, 'voice'],
    ['La proposition 1234 que je t’ai donnée dans Telegram, elle est rendue où ?', read, 'text'],
  ]) {
    // The reduced local turn has no engineering write grant. The owner
    // runtime can independently select the same MCP tool on either channel.
    const local = await probe(text, null, channel);
    assert.ok(!local.offered.includes(name));
    const reply = await handleOwnerMcp(call(args), handlers);
    assert.equal(reply.result.structuredContent.pipelineId, '1234');
    assert.equal(reply.result.structuredContent.stage, 'proposal');
  }
  const withdrawn = await probe('Go… oublie ça, ne lance rien.', null, 'voice');
  assert.ok(!withdrawn.offered.includes(name));
  const incomplete = await handleOwnerMcp(call({ ...read, action: 'go', confirm: true }), handlers);
  assert.equal(incomplete.result.isError, true);
  await assert.rejects(handleMcpMessage(call(capture)), { code: 'UNKNOWN_TOOL' });
  assert.ok(!require('../family-tools').FAMILY_ELIGIBLE_TOOLS.includes(name));
  assert.deepEqual(seen, [capture, read]);
});

test('an optional page hint cannot hide other tools and a real turn can complete without a shortcut', async () => {
  const text = 'Un tutoriel vidéo pour configurer Home Assistant, ça existe ?';
  const pageHint = { ...pages, automaticPage: () => ({ page: 'home-assistant-panel', force: false }) };
  const { offered } = await probe(text, null, 'voice', { screenPages: pageHint, shortcuts });
  assert.deepEqual(offered, (await probe(text)).offered);
  for (const [question, selected, name, args, expected] of [
    ['Joue la deuxième en plein écran', list, 'youtube_play', { number: 2, fullscreen: true }, 'youtube-play'],
    ['Pause', player, 'control_presentation', { action: 'pause' }, 'presentation-control']
  ]) {
    const { events } = await probe(question, selected, 'voice', {
      response: body => body.messages.at(-1).role === 'tool' ? 'Demandé.' : { message: { tool_calls: [{ function: { name, arguments: args } }] } }
    });
    assert.equal(events.filter(e => e.type === expected).length, 1, question);
  }
});

test('the model retains navigation when a safety flag excludes other actions', async () => {
  const { offered } = await probe('Ouvre la station spatiale');
  assert.ok(offered.includes('family_open_view'));
  assert.ok(!offered.includes('family_kitchen_timer'));
  for (const [text, card, name] of [
    ['Ouvre celle juste après la première en grand', list, 'youtube_play'],
    ['Éteins le son du lecteur', player, 'control_presentation'],
    ['Un tutoriel vidéo pour isoler ma porte de garage, ça existe ?', null, 'youtube_search']
  ]) {
    const result = await probe(text, card, 'voice', { shortcuts });
    assert.ok(result.offered.includes(name), text);
    assert.ok(!result.offered.includes('family_kitchen_timer'));
    assert.ok(!result.offered.includes('home_assistant'));
  }
  const other = await probe('Ouvre la porte du garage');
  assert.ok(!other.offered.includes('family_kitchen_timer'));
});

test('a paused player informs the model without selecting an action or changing its grants', async () => {
  const paused = { ...player, paused: true };
  const cue = /la vidéo sélectionnée est en pause/;
  const baseline = await probe('Une question', player);
  for (const [i, text] of ['Continuez.', 'On peut repartir de là ?', 'Non, laisse ça comme ça.'].entries()) {
    const { h, offered, events } = await probe(text, paused, i === 1 ? 'text' : 'voice');
    assert.match(h.sent[0].request, cue);
    assert.deepEqual(offered, baseline.offered);
    assert.ok(!events.some(e => e.type === 'presentation-control'));
  }
  for (const row of [player, { ...player, paused: 'true' }, { ...list, paused: true },
    { ...paused, partial: true }, { ...paused, historical: true }, { ...paused, player: 0 }]) {
    const { h } = await probe('Continuez.', row);
    assert.doesNotMatch(h.sent[0].request, cue);
  }
});

test('discovery guidance follows the available search tool, independently of wording', async () => {
  const cue = /appelle youtube_search une seule fois avant de répondre/;
  for (const [text, channel] of [
    ['Je regarderais bien un tutoriel vidéo sur le tissage.', 'text'],
    ['Ça se trouve en vidéo, le tissage ?', 'voice'],
    ['Explique-moi juste le tissage, sans vidéo.', 'text']
  ]) {
    const { h, offered, events } = await probe(text, null, channel);
    assert.ok(offered.includes('youtube_search'));
    assert.match(h.sent[0].request, cue);
    assert.equal(events.some(e => e.type === 'show'), false);
  }
  for (const selected of [list, player]) {
    const { h, offered } = await probe('Et la suite ?', selected);
    assert.ok(offered.includes('youtube_search'));
    assert.doesNotMatch(h.sent[0].request, cue);
  }
  const unavailable = await probe('Un tutoriel vidéo ?', null, 'text', { conversationEnv: {} });
  assert.ok(!unavailable.offered.includes('youtube_search'));
  assert.doesNotMatch(unavailable.h.sent[0].request, cue);
});
