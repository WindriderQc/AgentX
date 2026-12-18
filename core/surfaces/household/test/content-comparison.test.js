'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { enhance } = require('../public/content-comparison');

// The native display board builds plain rows with a first row of <th> cells.
function fixture(labels = ['Trajet', 'Train', 'Vélo']) {
  function element(tagName, text) {
    const node = {
      tagName, textContent: text, childNodes: text ? [{ text }] : [],
      dataset: {}, attrs: {}, listeners: {}, rowSpan: 1, colSpan: 1,
      setAttribute(key, value) { this.attrs[key] = value; },
      addEventListener(event, handle) { this.listeners[event] = handle; },
      append(...children) { this.childNodes.push(...children); },
      querySelector() { return null; }
    };
    return node;
  }
  const rows = [labels, labels.map((_, i) => i ? '20 min' : 'Durée')].map((row, index) => ({
    cells: row.map(name => element(index ? 'TD' : 'TH', name))
  }));
  const table = { rows, style: { setProperty(key, value) { this[key] = value; } } };
  const classes = new Set();
  const wrapper = {
    classList: { add: key => classes.add(key), contains: key => classes.has(key) },
    querySelector: key => key === 'table' ? table : null
  };
  const card = {
    _displayBlock: Object.freeze({ kind: 'table', title: 'Trajets', body: '| **Train** | Vélo |' }),
    querySelector: key => key === '.display-block-table' ? wrapper : null,
    ownerDocument: { createElement: element }
  };
  return { card, rows, table, wrapper, classes, button: column => rows[0].cells[column].childNodes.at(-1) };
}

test('table headers highlight exactly one column of one card and retain the existing cells', () => {
  const { card, rows, classes, button } = fixture();
  const other = fixture();
  const label = rows[0].cells[1].childNodes[0];
  const original = card._displayBlock;
  assert.equal(enhance(card), true);
  assert.equal(enhance(other.card), true);
  assert.ok(classes.has('nestor-comparison') && classes.has('has-reference'));
  assert.equal(rows[0].cells[1].scope, 'col');
  assert.equal(rows[1].cells[0].attrs.role, 'rowheader');
  assert.equal(button(1).childNodes[0].childNodes[0], label);
  assert.equal(button(1).type, 'button');
  assert.equal(button(1).attrs['aria-pressed'], 'false');
  const first = button(1);
  first.listeners.click();
  assert.equal(enhance(card), true);
  assert.equal(button(1), first);
  assert.equal(first.attrs['aria-pressed'], 'true');
  assert.equal(other.button(1).attrs['aria-pressed'], 'false');
  assert.ok(rows.every(row => row.cells[1].dataset.highlighted === 'true'));
  button(2).listeners.click();
  assert.equal(first.attrs['aria-pressed'], 'false');
  assert.ok(rows.every(row => !row.cells[1].dataset.highlighted && row.cells[2].dataset.highlighted === 'true'));
  button(2).listeners.click();
  assert.ok(rows.every(row => row.cells.every(cell => !cell.dataset.highlighted)));
  assert.equal(original, card._displayBlock);
});

test('both options in a pair remain accessible and long headings can scroll away', () => {
  const { card, button, classes } = fixture(['A', 'Une option avec un nom très long']);
  assert.equal(enhance(card), true);
  assert.equal(classes.has('has-reference'), false);
  assert.equal(classes.has('compact-headings'), false);
  for (const index of [0, 1]) assert.equal(button(index).className, 'comparison-toggle');
});

test('focus keeps a scrolled column beside the sticky reference', () => {
  const { card, button, wrapper, table } = fixture(['Critère', 'A', 'B', 'C', 'D']);
  Object.assign(wrapper, { scrollLeft: 0, clientWidth: 450 });
  table.offsetWidth = 1000;
  enhance(card);
  button(4).listeners.focus();
  assert.equal(wrapper.scrollLeft, 550);
  button(2).listeners.focus();
  assert.equal(wrapper.scrollLeft, 200);
  assert.equal(button(2).attrs['aria-pressed'], 'false');
});

test('ambiguous tables and incomplete cards are left entirely native', () => {
  for (const change of [
    f => { f.card._displayBlock = { kind: 'table', partial: true }; },
    f => { f.card._displayBlock = { kind: 'list' }; },
    f => { f.card._displayBlock = { kind: 'table', from: 'companion' }; },
    f => { f.wrapper.querySelector = () => null; },
    f => { f.rows.pop(); },
    f => { f.rows[1].cells.pop(); },
    f => { f.rows[0].cells[2].textContent = ' TRAIN '; },
    f => { f.rows[0].cells[1].textContent = ' '; },
    f => { f.rows[1].cells[1].colSpan = 2; },
    f => { f.rows[0].cells[1].querySelector = () => ({ tagName: 'A' }); }
  ]) {
    const sample = fixture();
    change(sample);
    assert.equal(enhance(sample.card), false);
    assert.equal(sample.classes.size, 0);
    assert.equal(sample.button(1).className, undefined);
    assert.equal(sample.rows[0].cells[0].scope, undefined);
  }
});

function plain(body, changes = {}) {
  const { card, wrapper, table } = fixture();
  card._displayBlock = Object.freeze({ kind: 'table', body, ...changes });
  const element = card.ownerDocument.createElement;
  card.ownerDocument.createElement = tag => {
    const node = element(tag.toUpperCase());
    if (tag === 'div') {
      node.classList = wrapper.classList;
      node.querySelector = key => key === 'table' ? node.childNodes[0] : null;
    }
    if (tag === 'table') Object.assign(node, { rows: node.childNodes, style: table.style });
    if (tag === 'tr') node.cells = node.childNodes;
    return node;
  };
  const pre = { textContent: body, replaceWith(value) { card.content = value; } };
  card.content = pre;
  card.querySelector = key => key === 'pre.display-block-text' && card.content === pre ? pre
    : key === '.display-block-table' && card.content !== pre ? card.content : null;
  return { card, pre };
}

test('borderless rows in an explicit table keep source, order and column controls', () => {
  const body = 'Objet | Quantité | Poids\nPoire | 2 | 400 g\nOrange | 3 | 750 g';
  const { card } = plain(body);
  assert.equal(enhance(card), true);
  const wrapper = card.content;
  assert.equal(wrapper.className, 'display-block-table');
  assert.equal(wrapper.attrs.role, 'region');
  assert.equal(wrapper.tabIndex, 0);
  const rows = wrapper.childNodes[0].rows;
  assert.deepEqual(rows.map(row => row.cells.map(cell => cell.textContent)), [
    ['Objet', 'Quantité', 'Poids'], ['Poire', '2', '400 g'], ['Orange', '3', '750 g']
  ]);
  const control = rows[0].cells[2].childNodes.at(-1);
  control.listeners.click();
  assert.ok(rows.every(row => row.cells[2].dataset.highlighted === 'true'));
  assert.equal(enhance(card), true);
  assert.equal(card.content, wrapper);
  assert.equal(card._displayBlock.body, body);
});

test('an optional alignment line and trailing borders do not turn plain cells into HTML or links', () => {
  const { card } = plain('Nom|Lien|\r\n:---|---:|\r\n<img src=x>|[ici](https://example.org)|');
  assert.equal(enhance(card), true);
  const rows = card.content.childNodes[0].rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[1].cells.map(cell => cell.textContent), ['<img src=x>', '[ici](https://example.org)']);
});

test('ambiguous pipe rows, non-table and incomplete cards retain their entire pre', () => {
  for (const [body, changes] of [
    ['A | B'], ['A | B\n--- | ---'], ['A | B\n1'], ['A | B\n1 | 2 | 3'],
    ['A | B\n\n1 | 2'], ['A | B\n1 | 2\nNote'], ['A | B\n1 | 2 |'],
    ['A | a\n1 | 2'], ['A || B\n1 | 2 | 3'], ['A | B\nfoo\\|bar'],
    ['A | B\n1 | 2\n--- | ---'], ['A | B\n1 | 2', { partial: true }],
    ['A | B\n1 | 2', { kind: 'text' }], ['A | B\n1 | 2', { from: 'companion' }],
    ['A | B' + '\n1 | 2'.repeat(51)], ['A|B|C|D|E|F|G|H|I\n1|2|3|4|5|6|7|8|9']
  ]) {
    const { card, pre } = plain(body, changes);
    assert.equal(enhance(card), false, body);
    assert.equal(card.content, pre);
    assert.equal(pre.textContent, body);
  }
});
