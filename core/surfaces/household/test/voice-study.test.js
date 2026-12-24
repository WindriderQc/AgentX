'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { studyVoice, rankVoice } = require('../../../tests/browser/fixtures/voiceStudy.cjs');

test('voice study maximizes the minimum positive gain and rejects clipping, lost state and avatar overlap', () => {
  const best = { size: '1.75rem', minGainPx: 4, vetoes: [] };
  const unsafe = ['avatar', 'horizontal', 'vertical', 'state', 'invalid-reference']
    .map(reason => ({ size: '2rem', minGainPx: 8, vetoes: [reason] }));
  assert.equal(rankVoice([...unsafe, { ...best, minGainPx: 0 }, { ...best, minGainPx: Infinity }]), undefined);
  assert.equal(rankVoice([...unsafe, { ...best, minGainPx: 1 }, best, { ...best, size: '2rem' }]), best);
});

test('only one finalist sees the held-out width and a failed validation retains the reference', async () => {
  const viewports = [];
  const page = { viewportSize: () => ({ width: 1500, height: 900 }), setViewportSize: view => viewports.push(view) };
  const cards = {
    evaluateAll(_, { sizes, baseline }) {
      assert.equal(baseline, 'initial');
      const { width, height } = viewports.at(-1);
      if (width === 2560) assert.deepEqual(sizes, ['1.75rem']);
      return sizes.map(size => ({
        viewport: [width, height], size, minGainPx: size === '1.5rem' ? 2 : 4,
        vetoes: width === 2560 || size === '2rem' ? ['vertical'] : []
      }));
    }
  };
  const result = await studyVoice(page, cards);
  assert.deepEqual(result.decision, { action: 'retain', size: 'initial' });
  assert.equal(result.trials, 7);
  assert.deepEqual(viewports.at(-1), page.viewportSize());
  await assert.rejects(studyVoice(page, { evaluateAll() { throw Error('not mounted'); } }), /not mounted/);
  assert.deepEqual(viewports.at(-1), page.viewportSize());
});
