'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { review, kiosk, reviewLayout, kioskLayout } = require('./layouts');
const { createParser } = require('@openuidev/lang-core');

test('the pinned local parser projects only the approved components in order', () => {
  assert.deepEqual(reviewLayout(review.overview), ['scores', 'cas', 'verdict']);
  assert.deepEqual(reviewLayout(review.evidence), ['cas', 'verdict', 'scores']);
  for (const heightVh of [62, 64, 66]) assert.deepEqual(kioskLayout(kiosk[heightVh]), { heightVh });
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
  }
  assert.equal(kioskLayout(kiosk[62], tamper((_, nodes) => { nodes[1].props.size = '64vh'; })), null);
  assert.equal(reviewLayout(review.overview, () => { throw Error('missing'); }), null);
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
});
