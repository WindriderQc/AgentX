'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const pages = require('../../../public/js/screen-pages');
const display = require('../family-display-tool');
const { familyToolset } = require('../family-tools');

const family = pages.createCatalog([
  { id: 'math-lab', label: 'Math Lab', href: 'https://workshop.example/math-lab.html?level=numbers', mode: 'frame' },
  { id: 'earth', label: 'Earth 3D', href: 'https://workshop.example/earth', mode: 'frame' },
  { id: 'ecosystem', label: 'Ecosystem', href: '/ecosystem', mode: 'frame' },
]);
const fixture = opts => harness({ packId: 'kidx_nestor', backend: 'agentx',
  screenPages: { ...family, family }, ...opts });
const call = (view, extra) => ({ function: { name: display.NAME, arguments: { view, ...extra } } });
const selects = (id, answer = 'Voici la vue demandee.') => body =>
  body.messages.at(-1).role === 'tool' ? answer : { message: { tool_calls: [call(id)] } };

for (const [phrase, id, channel] of [
  ["Hey, on n'a pas un atelier 3D de math\u00e9matiques?", 'math-lab', 'voice'],
  ["J'aimerais faire des maths en 3D.", 'math-lab', 'text'],
  ["Peux-tu ouvrir le Math Lab?", 'math-lab', 'voice'],
  ["Je veux voir la Terre en 3D.", 'earth', 'voice'],
  ["Ouvre la Terre en 3D.", 'earth', 'voice'],
  ["Je veux voir l'\u00e9cosyst\u00e8me.", 'ecosystem', 'text'],
  ["Est-ce que tu me ferais une visite guid\u00e9e de l'\u00e9cosyst\u00e8me?", 'ecosystem', 'voice'],
]) test('model chooses the registered view: ' + phrase, async () => {
  const h = fixture({ response: selects(id) });
  const actual = await h.turn(phrase, channel);
  assert.equal(h.sent.length, 2);
  assert.ok(h.sent[0].tools.some(t => t.function.name === display.NAME));
  assert.doesNotMatch(h.sent[0].prefix, /<show kind="page"/);
  assert.deepEqual(actual.display.map(({ kind, body }) => [kind, body]), [['page', id]]);
  assert.deepEqual(actual.tools.receipts.map(({tool, status, browserApplied}) => [tool, status, browserApplied]),
    [[display.NAME, 'completed', false]]);
});

for (const packId of ['kidx_nestor', 'personal_operator']) {
  test(packId + ' opens the registered Math Lab only after a tool selection', async () => {
    const open = "Ouvre l'atelier de maths.";
    const h = fixture({ packId, response: body => {
      if (body.messages.at(-1).role === 'tool') return 'Voici. <show kind="page">math-lab</show>';
      const selector = body.tools.filter(tool => tool.function.name === display.NAME);
      assert.equal(selector.length, 1);
      assert.ok(selector[0].function.parameters.properties.view.enum.includes('math-lab'));
      if (body.messages.at(-1).content.endsWith(open)) return { message: { tool_calls: [call('math-lab')] } };
      return 'Je laisse cet écran. <show kind="page">math-lab</show>';
    } });
    const opened = await h.turn(open, 'text');
    assert.deepEqual(opened.display.map(b => [b.kind, b.body]), [['page', 'math-lab']]);
    assert.deepEqual(opened.tools.receipts.map(r => [r.tool, r.view, r.source]), [[display.NAME, 'math-lab', 'model']]);
    for (const text of ["N'ouvre pas l'atelier de maths.", 'Combien font 84 divisés par 7 ?']) {
      const result = await h.turn(text, 'text');
      assert.equal(result.display?.length || 0, 0);
      assert.deepEqual(result.tools?.receipts || [], []);
    }
  });
}

test('no tool selection means no page, even if assistant text asks for one', async () => {
  const h = fixture({ response: 'I have not opened it. <show kind="page">earth</show>' });
  for (const text of ["N'ouvre pas la Terre en 3D.", 'Raconte une histoire qui parle du Math Lab.', 'Je veux voir la Terre en 3D.']) {
    assert.equal((await h.turn(text, 'voice')).display, undefined);
  }
  assert.equal(h.sent.length, 3);
});

test('Core does not bind the display tool after a real child boundary', async () => {
  const h = fixture({ response: selects('math-lab') });
  assert.equal((await h.turn('Ouvre le Math Lab et ouvre le garage', 'voice')).display, undefined);
  assert.equal((await h.turn('Ouvre le Math Lab avec mon mot de passe', 'voice')).display, undefined);
  assert.equal(h.sent.length, 0);
});

test('only enabled IDs, no model URL, no second selection, and no late result', async () => {
  const controller = new AbortController();
  const nav = display.bind({ catalog: family, browser: false, signal: controller.signal });
  const options = familyToolset({}, { navigation: nav });
  for (const args of [call('forge-3d'), call('not-configured'), call('earth', { url: 'https://example.invalid' })]) {
    assert.equal((await options.execute(args)).receipt.error, 'VIEW_UNAVAILABLE');
  }
  assert.equal((await options.execute(call('earth'))).receipt.status, 'completed');
  assert.equal((await options.execute(call('math-lab'))).receipt.error, 'VIEW_ALREADY_SELECTED');
  assert.equal(nav.selected.id, 'earth');
  controller.abort();
  assert.equal(nav.selected, null);
  assert.equal((await options.execute(call('earth'))).receipt.error, 'TURN_CANCELLED');
  assert.equal(display.bind({ catalog: pages.createCatalog([]), browser: false, signal: controller.signal }), null);
});

async function browserTurn(h, text, channel) {
  const chunks = [];
  const res = { on() {}, removeListener() {}, set() {}, status() { return this; }, write(line) { chunks.push(line); }, end() {}, writableEnded: false };
  const body = { text, turnId: 'fixture', channel, stream: true };
  await h.handle({ params: { sessionId: h.session.sessionId }, body }, res, 'child',
    { packId: h.session.packId, modeId: h.session.modeId, scopeId: h.session.scopeId, browser: true });
  assert.equal(res.failure, undefined, JSON.stringify(res.failure));
  const done = chunks.flatMap(line => line.trim().split('\n')).filter(Boolean).map(JSON.parse).find(row => row.type === 'done');
  return done.data;
}

test('a model cannot offer itself Forge for a drawing or for discussion of the editor', async () => {
  for (const text of ['Dessine une patinoire sur un lac.', 'Dessine une forge 3D.', 'Explique la Forge 3D.',
    'Montre une image de la Forge 3D.', 'N’ouvre pas la Forge 3D.', 'Do not open Forge 3D.',
    'Lis ceci, « ouvre la Forge 3D »', 'Ouvre la Terre en 3D et parle-moi de Forge.']) {
    const h = fixture({ validClientTurnId: () => true, response: selects('forge-3d') });
    const data = await browserTurn(h, text, 'text');
    assert.equal(data.handoff, undefined, text);
    const tool = h.sent[0].tools.find(t => t.function.name === display.NAME);
    assert.ok(!tool.function.parameters.properties.view.enum.includes('forge-3d'), text);
    assert.equal(data.tools.receipts[0].error, 'VIEW_UNAVAILABLE', text);
  }
});

test('a drawing takes precedence over a concurrent Forge selection even without familyDrawing', () => {
  const navigation = { selected: { id: display.HANDOFF } }, evidence = { status: 'observed' };
  const card = { kind: 'image', source: 'local', operation: { id: 'drawing' } };
  assert.equal(display.handoff(navigation, evidence, [card], false), null);
  assert.equal(display.handoff(navigation, evidence, [], true), null);
  assert.equal(display.handoff(navigation, undefined, [], false), null);
  assert.equal(display.handoff(navigation, evidence, [], false), display.HANDOFF);
});

test('direct requests to open Forge in either language can still hand off', async () => {
  for (const text of ['Peux-tu ouvrir la Forge 3D ?', 'Open Forge 3D, please.']) {
    const h = fixture({ validClientTurnId: () => true, response: selects('forge-3d') });
    assert.equal((await browserTurn(h, text, 'text')).handoff, 'forge-3d');
  }
});

test('Forge hands off only on a completed browser turn and preserves the second request in the answer', async () => {
  const h = fixture({ validClientTurnId: () => true, response: selects('forge-3d',
    'Pour construire la patinoire, redis-moi cette demande dans la Forge.') });
  const data = await browserTurn(h, 'Ouvre la Forge 3D et construis-moi une patinoire.', 'voice');
  assert.equal(data.handoff, 'forge-3d');
  assert.match(data.reply.text, /patinoire/);
  assert.equal(data.display, undefined);
  assert.ok(h.sent[1].messages.some(m => m.role === 'user' && m.content.includes('patinoire')));
  const ordinary = await h.turn('Open Forge 3D.', 'voice');
  assert.equal(ordinary.handoff, undefined);
});

test('the narrow math and drawing features stay separate from the workshop', async () => {
  const h = fixture();
  const actual = await h.turn('Combien font huit plus cinq?', 'voice');
  assert.match(actual.reply.text, /13/);
  assert.equal(h.sent.length, 0);
  const { explicitCreation } = require('../family-picture-intent');
  const options = { session:{packId:'kidx_nestor',scopeId:'family'},backend:'agentx',channel:'voice',available:true,turnId:'fixture',safety:{flagIds:[]} };
  assert.equal(explicitCreation({...options,text:'Dessine-moi un dinosaure'}),true);
  assert.equal(explicitCreation({...options,text:'Est ce que tu pourrais créer un dessin de chat ?'}),true);
  assert.equal(explicitCreation({...options,text:'Est-ce que tu pourrais me montrer une image de chat ?'}),false);
  assert.equal(explicitCreation({...options,text:'Est-ce que tu pourrais me dessiner un chat et expliquer son anatomie ?'}),false);
  assert.equal(explicitCreation({...options,text:'On fait des maths en 3D?'}),false);
});
