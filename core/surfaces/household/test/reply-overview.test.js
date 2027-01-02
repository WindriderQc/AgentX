'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolve } = require('../public/reply-overview');

function reply() {
  const list = { kind: 'list', body: '- First', id: 'b1' }, image = { kind: 'image', body: 'Moon', id: 'b2' };
  const turn = {
    traceId: 'turn', display: [{ ...image }, { ...list }],
    written: { version: 1, status: 'complete', sourceTurnId: 'turn', revision: 2,
      segments: [{ kind: 'text', text: 'Intro' }, { kind: 'display', blockId: 'b1' }, { kind: 'display', blockId: 'b2' }] }
  };
  const shown = new Set([image, list]);
  const cards = [image, list, { ...list }].map(block => ({ _displayBlock: block }));
  return { turn, shown, cards, layout: () => resolve(turn, shown, cards) };
}

test('a complete answer follows its written references, irrespective of load order', () => {
  const { layout, cards } = reply();
  const ordered = layout();
  assert.equal(ordered.length, 2);
  assert.equal(ordered[0], cards[1]);
  assert.equal(ordered[1], cards[0]);
});

test('an identical card from an older reply cannot replace an evicted card', () => {
  const { cards, layout } = reply();
  cards.splice(1, 1);
  assert.equal(layout(), null);
});

test('only an unambiguous complete group can rearrange retained cards', () => {
  for (const change of [
    ({ turn }) => { delete turn.written; },
    ({ turn }) => { turn.written.status = 'partial'; },
    ({ turn }) => { turn.written.revision = 0; },
    ({ turn }) => { turn.written.sourceTurnId = 'other'; },
    ({ turn }) => { turn.display[0].partial = true; },
    ({ turn }) => { turn.display[0].body = 'different'; },
    ({ turn }) => { turn.display[0].id = 'b1'; },
    ({ turn }) => { turn.written.segments[1].blockId = 'b2'; },
    ({ turn }) => { turn.written.segments.pop(); },
    ({ turn }) => { turn.written.segments.push({ kind: 'display', blockId: 'b9' }); },
    ({ cards }) => { cards[0]._displayBlock.from = 'companion'; },
    ({ cards }) => { cards[0]._historicalPage = {}; },
    ({ cards, turn }) => { cards[0]._displayBlock.kind = turn.display[0].kind = 'secret'; },
    ({ cards, turn }) => { cards[0]._displayBlock.kind = turn.display[0].kind = 'video'; }
  ]) {
    const sample = reply();
    change(sample);
    assert.equal(sample.layout(), null, change.toString());
  }
});

test('staged cards wait for the terminal source and reject a conflicting prefix as a group', () => {
  const { stage } = require('../public/reply-overview');
  for (const change of ['valid', 'missing', 'conflict', 'failed', 'partial', 'gap', 'interrupted']) {
    const published = [], queue = stage(true, block => published.push(block.id));
    const { turn } = reply();
    turn.display[0].kind = 'text';
    for (const block of turn.display) assert.equal(queue.hold({ ...block }), true);
    assert.deepEqual(published, []);
    if (change === 'missing') turn.display.pop();
    if (change === 'conflict') turn.display[0].body = 'changed';
    if (change === 'failed') turn.outcome = 'failed';
    if (change === 'partial') turn.display[1].partial = true;
    if (change === 'gap') turn.written.gap = true;
    if (change === 'interrupted') turn.interrupted = true;
    assert.equal(queue.publish(turn), change === 'valid');
    assert.deepEqual(published, change === 'valid' ? ['b1', 'b2'] : []);
    assert.equal(queue.hold({ kind: 'page', id: 'page' }), false);
    assert.equal(stage(false).hold(turn.display[0]), false);
  }
});

test('offline fidelity separates a delivered answer from a correct decision in both splits', async () => {
  const report = await require('../../../scripts/evaluate-voice-delivery.cjs').fidelity();
  for (const split of ['search', 'holdout']) assert.deepEqual(report[split], {
    completed: 6, accepted: 1, rejected: ['decision', 'duration', 'removal', 'order', 'omission'],
    divergentReceipts: 1
  });
});
