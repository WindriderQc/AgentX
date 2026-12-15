'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog } = require('../../../public/js/screen-pages');
const { harness } = require('./fixtures/persona-journey.cjs');
const navigation = require('../family-display-tool');
const { withNavigation } = require('../family-tools');
const { personalReads } = require('../spoken-personal-reads');

const station = { id: 'iss', label: 'ISS', href: 'https://scene.invalid/station#fixture-observer', mode: 'frame' };
const catalog = createCatalog([station, { id: 'earth', label: 'Earth', href: '/earth', mode: 'frame' }]);
const bind = (pages, signal) => navigation.forSession({ access: 'private', session: { packId: 'personal_operator', scopeId: 'personal' }, browser: true, catalog: pages, signal });
const call = (args, name = navigation.NAME) => ({ function: { name, arguments: args } });

test('personal display offers only the configured ISS frame and preserves scoped thinker reads', async () => {
  const controller = new AbortController();
  assert.equal(bind(createCatalog([]), controller.signal), null);
  assert.equal(bind(createCatalog([{ ...station, mode: 'link' }]), controller.signal), null);
  const view = bind(catalog, controller.signal);
  const reads = personalReads({ packId: 'personal_operator', scopeId: 'personal' }, {}, async () => ({ structuredContent: { events: [] } }));
  const tools = withNavigation(view, reads);
  assert.deepEqual(tools.names, [...reads.names, navigation.NAME]);
  assert.deepEqual(view.definition.function.parameters.properties.view.enum, ['iss']);
  assert.equal((await tools.execute(call({}, 'list_personal_tasks'))).receipt.status, 'completed');
  for (const args of [{ view: 'earth' }, { view: 'iss', lat: 0 }, { view: station.href }, { view: 'forge-3d' }]) {
    assert.equal((await tools.execute(call(args))).receipt.status, 'refused');
  }
  const selected = await tools.execute(call('{"view":"iss"}'));
  assert.equal(selected.receipt.browserApplied, false);
  assert.equal(selected.receipt.view, 'iss');
  assert.doesNotMatch(JSON.stringify([tools.definitions, selected]), /fixture-observer|scene\.invalid/);
  assert.equal((await tools.execute(call({ view: 'iss' }))).receipt.error, 'VIEW_ALREADY_SELECTED');
  controller.abort();
  assert.equal(view.selected, null);
});

test('a pass-time or sky question without a view selection leaves the personal screen alone', async () => {
  const run = harness({ packId: 'personal_operator', backend: 'agentx', screenPages: catalog, response: body => {
    assert.deepEqual(body.tools.map(t => t.function.name), [navigation.NAME]);
    assert.doesNotMatch(JSON.stringify(body), /fixture-observer|scene\.invalid/);
    return 'Je ne dispose pas de cette observation.';
  } });
  for (const question of ['Quand passera la station ?', 'Quelle planète est visible au sud ?']) {
    const answer = await run.turn(question, 'voice');
    assert.equal(answer.display, undefined);
    assert.deepEqual(answer.tools.receipts, []);
  }
});

test('a negative request keeps the screen even when the reply contains an unselected ISS page', async () => {
  for (const packId of ['personal_operator', 'kidx_nestor']) {
    const run = harness({ packId, backend: 'agentx', screenPages: { ...catalog, family: catalog },
      response: 'Je garde cet écran. <show kind="page">iss</show>' });
    const answer = await run.turn('Ne montre pas la station spatiale.', 'text');
    assert.equal(answer.display, undefined);
    assert.deepEqual(answer.tools.receipts, []);
  }
});

test('Core refuses a model-selected ISS view when the speaker explicitly declines it', async () => {
  for (const packId of ['personal_operator', 'kidx_nestor']) {
    const run = harness({ packId, backend: 'agentx', screenPages: { ...catalog, family: catalog },
      response: body => body.messages.at(-1).role === 'tool' ? 'Je laisse cet écran.' :
        { message: { tool_calls: [call({ view: 'iss' })] } } });
    const answer = await run.turn('Ne montre pas la station spatiale.', 'text');
    assert.equal(answer.display, undefined);
    assert.deepEqual(answer.tools.receipts.map(r => [r.status, r.error]), [['refused', 'VIEW_DECLINED']]);
  }
});

test('an ordinary local turn renders one selected ISS page, including when the answer repeats the proposal', async () => {
  for (const packId of ['personal_operator', 'kidx_nestor']) {
    const run = harness({ packId, backend: 'agentx', screenPages: { ...catalog, family: catalog },
      response: body => {
        assert.doesNotMatch(JSON.stringify(body), /fixture-observer|scene\.invalid/);
        if (body.messages.at(-1).role === 'tool') return 'Voici la vue. <show kind="page">iss</show>';
        assert.ok(body.tools.some(t => t.function.name === navigation.NAME));
        return { message: { tool_calls: [call({ view: 'iss' })] } };
      } });
    const answer = await run.turn('Fais-moi visiter le laboratoire en orbite.', 'text');
    assert.deepEqual(answer.display.map(b => b.body), ['iss']);
    assert.deepEqual(answer.tools.receipts.map(r => [r.tool, r.view, r.source, r.browserApplied]),
      [[navigation.NAME, 'iss', 'model', false]]);
  }
});

test('all session grants resolve the same winning ISS registry entry and selection receipt', async () => {
  const { createScreenServices } = require('../screen-services');
  const duplicate = { ...station, href: 'https://ignored.invalid/other', family: true };
  for (const href of ['https://first.invalid/scene', 'https://relocated.invalid/elsewhere']) {
    const pages = createScreenServices({ env: {}, services: [{ ...station, href, family: true }, duplicate] });
    for (const [packId, selected] of [['kidx_nestor', pages.family], ['personal_operator', pages]]) {
      assert.equal(selected.url(selected.parse('iss')), href);
      const run = harness({ packId, backend: 'agentx', screenPages: pages, response: () => assert.fail('direct opening ran inference') });
      const reply = await run.turn('Montre la page ISS.', 'text');
      assert.deepEqual(reply.display.map(b => b.body), ['iss']);
      const [receipt] = reply.tools.receipts;
      assert.deepEqual([receipt.tool, receipt.view, receipt.browserApplied, receipt.source],
        [navigation.NAME, 'iss', false, 'surface_policy']);
    }
  }
  const privateFirst = createScreenServices({ env: {}, services: [station, duplicate] });
  assert.equal(privateFirst.family.parse('iss'), null);
  assert.equal(privateFirst.url(privateFirst.parse('iss')), station.href);
  const invalidFirst = createScreenServices({ env: {}, services: [{ ...duplicate, label: '' }, station] });
  assert.equal(invalidFirst.family.parse('iss'), null);
});
