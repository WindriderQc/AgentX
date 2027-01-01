'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { readPlan } = require('../public/content-layouts');
const { rank } = require('../../../tests/browser/fixtures/contentStudy.cjs');

const plan = { version: 1, list: 'columns', image: 'gallery', table: 'comparison', page: 'reader', mixed: 'overview' };
const load = (content, createElement) => {
  const document = { querySelector: () => ({ content }), createElement };
  const window = { document };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/content-layouts'), 'utf8'), { window, document });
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
  let lead;
  const region = { dataset: {}, querySelector: () => lead };
  const pair = (...names) => {
    ui.arrange(region, names.map((openui, index) => ({
      dataset: { openui }, index, classList: {
        add() { lead = { index, classList: this }; },
        remove() { lead = undefined; }
      }
    })));
    return region.dataset.pair;
  };
  assert.equal(pair('columns', 'gallery', 'comparison', 'reader'), 'reference');
  assert.equal(pair('reader', 'comparison'), 'reference');
  assert.equal(pair('comparison', 'columns'), 'reference');
  assert.equal(pair('columns', 'comparison'), 'reference');
  assert.equal(pair('columns', 'comparison', 'gallery'), undefined);
  assert.equal(pair('comparison', 'gallery'), undefined);
  assert.equal(pair('comparison', 'reader', 'gallery', 'columns'), 'reference');
  assert.equal(pair('gallery', 'comparison', 'reader'), 'reference');
  assert.equal(lead.index, 0);
  assert.equal(pair('columns', 'gallery', 'columns', 'reader', 'comparison', 'gallery'), 'reference');
  assert.equal(lead.index, 2);
  assert.equal(pair('reader', 'gallery', 'comparison'), undefined);
  assert.equal(lead, undefined);
  assert.equal(pair('comparison', 'reader', 'reader'), undefined);
  assert.equal(pair('comparison', 'reader', undefined), undefined);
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

function paragraphCard(body, { text = body, children = 0, block = {} } = {}) {
  const ui = load(JSON.stringify(plan), tag => ({
    tag, children: [], classList: new Set(), append(child) { this.children.push(child); },
    querySelector: () => null, setAttribute() {}, addEventListener() {}
  }));
  const actions = [], header = [];
  const paragraph = { textContent: text, childElementCount: children, replaceWith(list) { this.replacement = list; } };
  const card = {
    dataset: {}, _displayBlock: Object.freeze({ kind: 'list', body, ...block }),
    querySelector: selector => ({
      '.display-block-markdown > p:only-child': paragraph,
      '.display-block-header .display-block-kind': { replaceChildren: (...args) => header.push(...args) },
      '.display-block-actions': { append: button => actions.push(button) }
    })[selector]
  };
  ui.enhance(card);
  return { card, items: paragraph.replacement, actions, header };
}

test('an explicit plain list preserves entries, duplicates and copy source while gaining columns', () => {
  const lines = ['Café', 'Thé & miel', 'Pain', 'Jus', 'Poires', 'Noix', 'Poires', 'Lait', 'Œufs'];
  const body = lines.join('\r\n') + '\r\n';
  const { card, items, actions, header } = paragraphCard(body, { text: lines.join('\n') });
  assert.equal(card.dataset.openui, 'columns');
  assert.equal(card._displayBlock.body, body);
  assert.equal(items.tag, 'ul');
  assert.deepEqual(items.children.map(li => li.textContent), lines);
  assert.ok(items.children.every(li => li.tag === 'li'));
  assert.ok(items.classList.has('flow-list'));
  assert.equal(header[1].textContent, '9 éléments');
  assert.equal(actions[0].textContent, 'Une colonne');
  const short = paragraphCard('Thé\nCafé');
  assert.equal(short.items.children.length, 2);
  assert.equal(short.actions.length, 0);
});

test('ordinary prose, markup, mixed structures and incomplete replies retain their paragraph', () => {
  const body = 'Thé\nCafé';
  for (const args of [
    [body, { block: { kind: 'text' } }], [body, { block: { partial: true } }],
    [body, { block: { from: 'companion' } }], ['Une ligne'], ['Thé\n\nCafé'], ['Thé\n  \nCafé'],
    ['Thé\n- Café'], ['Thé\n2. Café'], ['Thé\n<img src=x>'], ['Thé\n**Café**', { children: 1 }],
    ['Thé\n[Café](https://example.org)', { text: body }], [body, { children: 1 }]
  ]) {
    const { items, card, actions, header } = paragraphCard(...args);
    assert.equal(items, undefined);
    assert.equal(card.dataset.openui, undefined);
    assert.deepEqual(actions, []);
    assert.deepEqual(header, []);
  }
});
