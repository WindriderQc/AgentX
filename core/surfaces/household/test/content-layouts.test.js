'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { readPlan } = require('../public/content-layouts');
const { rank } = require('../../../tests/browser/fixtures/contentStudy.cjs');

const plan = { version: 1, list: 'columns', image: 'gallery', table: 'comparison', page: 'reader', mixed: 'overview' };
const load = content => {
  const window = { document: { querySelector: () => ({ content }) } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/content-layouts'), 'utf8'), { window });
  return window.NestorContentLayouts;
};
test('only the complete local layout contract enables enhancements', () => {
  const decoded = readPlan(JSON.stringify(plan));
  assert.deepEqual(decoded, plan);
  assert.ok(Object.isFrozen(decoded));
  for (const raw of [undefined, 'null', '', '[]', '{', ' '.repeat(260) + JSON.stringify(plan),
    ...[{ ...plan, version: 2 }, { ...plan, list: 'url' }, { ...plan, page: undefined },
      { ...plan, href: '/elsewhere' }].map(value => JSON.stringify(value))]) {
    assert.equal(readPlan(raw), null);
    const card = { _displayBlock: { kind: 'page' }, _screenFrame: {}, dataset: {} };
    load(raw).enhance(card);
    assert.deepEqual(card.dataset, {});
  }
});
test('partial blocks, companion replies and links without frames stay native', () => {
  const ui = load(JSON.stringify(plan));
  for (const change of [{ partial: true }, { from: 'companion' }, { kind: 'link' }]) {
    const card = { _displayBlock: { kind: 'page', ...change }, _screenFrame: {}, dataset: {} };
    ui.enhance(card);
    assert.deepEqual(card.dataset, {});
  }
  const card = { _displayBlock: { kind: 'page' }, dataset: {} };
  ui.enhance(card);
  assert.deepEqual(card.dataset, {});
  card._screenFrame = {};
  ui.enhance(card);
  assert.equal(card.dataset.openui, 'reader');
});
test('only pair adjacent comparisons and readers on complete rows, clear pairing on exit', () => {
  const ui = load(JSON.stringify(plan));
  const region = { dataset: {} };
  const pair = (...names) => {
    ui.arrange(region, names.map(openui => ({ dataset: { openui } })));
    return region.dataset.pair;
  };
  assert.equal(pair('columns', 'gallery', 'comparison', 'reader'), 'reference');
  assert.equal(pair('reader', 'comparison'), 'reference');
  assert.equal(pair('gallery', 'comparison', 'reader'), undefined);
  assert.equal(pair('reader', 'gallery'), undefined);
  assert.equal(pair('gallery', 'gallery'), 'gallery');
  pair();
  assert.deepEqual(region.dataset, {});
});
test('study rejects regressions and vetoes before ranking, breaking ties with fewer columns', () => {
  const safe = { columns: 3, vetoes: [], minSaved: 2, totalSaved: 5 };
  const rejected = [{ ...safe, minSaved: 0 }, { ...safe, minSaved: 8, vetoes: ['touch'] }];
  assert.equal(rank(rejected), undefined);
  assert.equal(rank([...rejected, { ...safe, columns: 4 }, { ...safe, minSaved: 1, totalSaved: 50 }, safe]), safe);
});
