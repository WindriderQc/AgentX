'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { create } = require('../public/reply-attribution');

const relay = { authority: 'core.conversation-continuity', role: 'relay', completed: true };
const fallback = { routing: { fallbackUsed: true } };
const result = { ...fallback, tools: { conversationRelay: relay } };
const element = () => ({
  ownerDocument: { createElement: element }, dataset: {}, children: [],
  append(child) { this.children.push(child); }
});

test('the Family cue belongs only to the completed Guardian turn and retires on the next turn', () => {
  const cue = create({ family: true });
  const other = element(), row = element();
  cue.receive('one', result, 'fr');
  cue.attach(other, 'unrelated');
  cue.attach(row, 'one');
  cue.attach(other, 'one');
  assert.equal(other.children.length, 0);
  assert.equal(row.dataset.degraded, undefined);
  const [label] = row.children;
  assert.equal(label.dataset.role, 'guardian');
  assert.equal(label.dataset.active, 'true');
  assert.equal(label.textContent, 'Gardien actif');
  assert.equal(label.children.length, 0);
  cue.receive('two', {}, 'fr');
  cue.attach(other, 'two');
  assert.equal(label.textContent, 'Réponse du Gardien');
  assert.equal(label.dataset.active, undefined);
  assert.equal(other.children.length, 0);
  cue.receive('three', result, 'fr');
  cue.clear();
  cue.attach(other, 'three');
  assert.equal(other.children.length, 0);
});

test('status, interrupted, partial and unverified replies cannot claim a Guardian handoff', () => {
  const cue = create({ family: true });
  const tools = result.tools;
  for (const value of [
    { tools, model: { model: 'agentx-status' } }, { tools, execution: { continuity: { state: 'status_only' } } },
    { tools, interrupted: true }, { tools, outcome: 'cancelled' }, { tools, outcome: 'failed' },
    { routing: { source: 'conversation_continuity' } },
    ...[{ completed: false }, { role: 'other' }, { authority: 'client' }].map(change =>
      ({ tools: { conversationRelay: { ...relay, ...change } } }))
  ]) {
    const row = element();
    cue.receive('turn', value, 'fr');
    cue.attach(row, 'turn');
    cue.history(row, { ...value, tools: undefined, toolEvidence: value.tools }, 'fr');
    assert.equal(row.children.length, 0);
  }
});

test('history only identifies the author, even when the saved reply mentions an image reservation', () => {
  const turn = { outcome: 'completed', speechLanguage: 'en',
    toolEvidence: { conversationRelay: { ...relay, handoffCategory: 'image_reserved' } } };
  const row = element();
  create({ family: true }).history(row, turn, 'fr');
  assert.equal(row.children[0].textContent, 'Guardian reply');
  assert.equal(row.children[0].dataset.active, undefined);
  assert.equal(row.children[0].children.length, 0);
  const personal = element();
  create({ family: false }).history(personal, turn, 'en');
  assert.equal(personal.children.length, 0);
});

test('other model fallbacks stay distinct and the personal conversation keeps its existing cue', () => {
  for (const family of [true, false]) {
    const row = element(), cue = create({ family });
    cue.receive('turn', family ? fallback : result, 'fr');
    cue.attach(row, 'turn');
    if (family) {
      assert.equal(row.children[0].textContent, 'Modèle de repli');
      assert.equal(row.children[0].dataset.role, 'fallback');
      assert.equal(row.dataset.degraded, undefined);
    } else {
      assert.equal(row.dataset.degraded, 'true');
      assert.equal(row.children.length, 0);
    }
  }
  const css = fs.readFileSync(path.join(__dirname, '../public/app.css'), 'utf8');
  const server = fs.readFileSync(path.join(__dirname, '../persona-turn.js'), 'utf8');
  assert.match(server, /if \(metadata\?\.routing\?\.degraded\) \{ fallbackUsed = true; fallbackReason = `task_fallback_\$\{metadata\.routing\.reason\}`; \}/);
  assert.match(css, /\.conversation-message\[data-degraded=true\]::after \{ content: 'mode dégradé';/);
});

test('a clipped active cue is brought into view after layout', () => {
  for (const [top, frameBottom, retired, expected] of [
    [90, 150, false, 1], [60, 70, false, 1], [0, 150, false, 1],
    [40, 90, false, 0], [90, 150, true, 0]
  ]) {
    let render;
    const row = element(), cue = create({ family: true }), moves = [];
    row.getBoundingClientRect = () => ({ top: 10, height: 110 });
    const win = { requestAnimationFrame(fn) { render = fn; }, visualViewport: { offsetTop: 5, height: 95 } };
    row.ownerDocument.createElement = () => ({
      ...element(), ownerDocument: { defaultView: win }, isConnected: true,
      getBoundingClientRect: () => ({ top, bottom: top + 20 }),
      closest: () => ({ getBoundingClientRect: () => ({ top: 0, bottom: frameBottom }) }),
      scrollIntoView(options) { moves.push(options.block); }
    });
    cue.receive('turn', result, 'fr');
    cue.attach(row, 'turn');
    if (retired) cue.clear();
    assert.deepEqual(moves, []);
    render();
    assert.deepEqual(moves, expected ? ['nearest'] : []);
  }
});

test('a visible Guardian cue also reveals a clipped short reply without moving a long or visible reply', () => {
  for (const [top, height, frameHeight, expected] of [
    [-60, 115, 130, true], [20, 35, 130, false], [-130, 185, 200, false], [-60, 115, 90, false]
  ]) {
    let render;
    const row = element(), cue = create({ family: true }), moves = [];
    const win = { requestAnimationFrame(fn) { render = fn; }, visualViewport: { offsetTop: 10, height: 160 } };
    row.getBoundingClientRect = () => ({ top, height });
    row.scrollIntoView = options => moves.push(options.block);
    row.ownerDocument.createElement = () => ({
      ...element(), ownerDocument: { defaultView: win }, isConnected: true,
      getBoundingClientRect: () => ({ top: 30, bottom: 50 }),
      closest: () => ({ getBoundingClientRect: () => ({ top: 60 - frameHeight, bottom: 60, height: frameHeight }) })
    });
    cue.receive('turn', result, 'fr');
    cue.attach(row, 'turn');
    render();
    assert.deepEqual(moves, expected ? ['nearest'] : []);
  }
});
