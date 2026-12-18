'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { review, kiosk, reviewLayout, kioskLayout, nestor, nestorLayout, nestorTrials, nestorTrialLayout } = require('./layouts');
const { createParser } = require('@openuidev/lang-core');

test('the pinned local parser projects only the approved components in order', () => {
  assert.deepEqual(reviewLayout(review.overview), ['scores', 'cas', 'verdict']);
  assert.deepEqual(reviewLayout(review.evidence), ['cas', 'verdict', 'scores']);
  for (const heightVh of [62, 64, 66]) assert.deepEqual(kioskLayout(kiosk[heightVh]), { heightVh });
});

test('Nestor names only existing renderers, with list trials kept out of the published plan', () => {
  const plan = nestorLayout(nestor.default);
  assert.deepEqual(plan, {
    version: 1, list: 'columns', image: 'gallery', table: 'comparison', page: 'reader', mixed: 'overview'
  });
  assert.ok(Object.isFrozen(plan));
  for (const columns of [2, 3, 4]) {
    const trial = nestorTrialLayout(nestorTrials[columns]);
    assert.deepEqual(trial, { columns });
    assert.ok(Object.isFrozen(trial));
  }
});

test('cross-audience input, extra statements and incomplete programs never reach the parser', () => {
  let calls = 0;
  const spy = () => { calls++; };
  for (const program of [undefined, {}, review.overview.slice(0, -1), 'x'.repeat(129),
    review.overview + '\nq = Query("url")', review.evidence.replace('cas', '<img>'),
    review.overview.replace('Cas("cas")', 'Action("post")'), kiosk[64].replace('64vh', '99vh')]) {
    assert.equal(reviewLayout(program, spy), null);
    assert.equal(kioskLayout(program, spy), null);
  }
  assert.equal(reviewLayout(kiosk[62], spy), null);
  assert.equal(kioskLayout(review.evidence, spy), null);
  for (const program of [review.overview, kiosk[66], nestor.default + '\nq = Query("url")',
    nestor.default.replace('gallery', 'action'), nestorTrials[2].replace('2', '9')]) {
    assert.equal(nestorLayout(program, spy), null);
    assert.equal(nestorTrialLayout(program, spy), null);
  }
  for (const trial of Object.values(nestorTrials)) assert.equal(nestorLayout(trial, spy), null);
  assert.equal(nestorTrialLayout(nestor.default, spy), null);
  assert.equal(calls, 0);
});

function tamper(edit) {
  return (schema, root) => ({ parse(program) {
    const tree = createParser(schema, root).parse(program);
    edit(tree, tree.root.props.children);
    return tree;
  } });
}

test('parser errors, recovery, unapproved properties or a changed order cannot reach rendering', () => {
  for (const edit of [tree => { tree.meta.incomplete = true; }, tree => tree.meta.errors.push('failed'),
    tree => tree.queryStatements.push('read'), tree => tree.mutationStatements.push('write'),
    (_, children) => children.reverse(), (_, children) => { children[0].props.action = 'open'; },
    (_, children) => { children[1].partial = true; }, (_, children) => { children[0] = children[1]; }]) {
    assert.equal(reviewLayout(review.overview, tamper(edit)), null);
    assert.equal(kioskLayout(kiosk[62], tamper(edit)), null);
    assert.equal(nestorLayout(nestor.default, tamper(edit)), null);
  }
  assert.equal(kioskLayout(kiosk[62], tamper((_, nodes) => { nodes[1].props.size = '64vh'; })), null);
  assert.equal(reviewLayout(review.overview, () => { throw Error('missing'); }), null);
  assert.equal(nestorLayout(nestor.default, () => { throw Error('missing'); }), null);
  for (const value of ['<script>', 'reader', ['gallery']]) {
    assert.equal(nestorLayout(nestor.default, tamper((_, nodes) => { nodes[1].props.layout = value; })), null);
  }
  for (const value of ['3', 2, '2.0', ['2'], '5']) {
    assert.equal(nestorTrialLayout(nestorTrials[2], tamper((_, nodes) => { nodes[0].props.count = value; })), null);
  }
});

test('runtime telemetry opt-in disables parsing', t => {
  const original = process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
  t.after(() => {
    if (original === undefined) delete process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
    else process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED = original;
  });
  process.env.OPENUI_RUNTIME_TELEMETRY_ENABLED = '1';
  assert.equal(reviewLayout(review.overview), null);
  assert.equal(kioskLayout(kiosk[66]), null);
  assert.equal(nestorLayout(nestor.default), null);
  assert.equal(nestorTrialLayout(nestorTrials[4]), null);
});
