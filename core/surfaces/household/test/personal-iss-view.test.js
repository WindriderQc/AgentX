'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCatalog } = require('../../../public/js/screen-pages');
const { harness } = require('./fixtures/persona-journey.cjs');
const navigation = require('../family-display-tool');
const { withPersonalNavigation } = require('../family-tools');
const { personalReads } = require('../spoken-personal-reads');

const station = { id: 'iss', label: 'ISS', href: 'https://scene.invalid/station#fixture-observer', mode: 'frame' };
const catalog = createCatalog([station, { id: 'earth', label: 'Earth', href: '/earth', mode: 'frame' }]);
const bind = (pages, signal) => navigation.bind({ personal: true, browser: true, catalog: pages, signal });
const call = (args, name = navigation.NAME) => ({ function: { name, arguments: args } });

test('personal display offers only the configured ISS frame and preserves scoped thinker reads', async () => {
  const controller = new AbortController();
  assert.equal(bind(createCatalog([]), controller.signal), null);
  assert.equal(bind(createCatalog([{ ...station, mode: 'link' }]), controller.signal), null);
  const view = bind(catalog, controller.signal);
  const reads = personalReads({ packId: 'personal_operator', scopeId: 'personal' }, {}, async () => ({ structuredContent: { events: [] } }));
  const tools = withPersonalNavigation(view, reads);
  assert.deepEqual(tools.names, [navigation.NAME, ...reads.names]);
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
