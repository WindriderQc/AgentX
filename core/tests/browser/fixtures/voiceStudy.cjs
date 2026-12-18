'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');

const protocol = {
  training: [[1920, 1080], [3840, 2160]],
  validation: [2560, 1080],
  baseline: 'initial',
  candidates: ['1.5rem', '1.75rem', '2rem']
};

// Keep the first (smaller) proposal on a tie. A gain on one card or one
// display cannot offset a regression, occlusion or clipped row on another.
function rankVoice(rows) {
  let best;
  for (const row of rows) {
    if (!row.vetoes.length && Number.isFinite(row.minGainPx) && row.minGainPx > (best?.minGainPx ?? 0)) best = row;
  }
  return best;
}

// Executed inside the isolated browser. No text, session or card identifiers
// leave the page. Compare all proposed sizes on the same mounted elements.
async function measure(cards, { baseline, sizes }) {
  await document.fonts.ready;
  const dock = document.querySelector('.avatar-dock');
  if (document.body.dataset.avatarView !== 'montre' || !dock || !cards.length
    || cards.some(card => !card.matches('.display-block:is([data-openui=columns],[data-openui=comparison])')))
    throw Error('Expected voice cards and the presentation avatar');
  await Promise.all(dock.getAnimations().filter(a => a.effect.getComputedTiming().endTime < Infinity)
    .map(a => a.finished));
  const layouts = cards.map(card => {
    const layout = card.dataset.openui;
    const cells = [...card.querySelectorAll(layout === 'columns' ? 'li' : '.nestor-comparison td')];
    if (!cells.length) throw Error('No readable rows');
    return { card, layout, cells, style: card.getAttribute('style') };
  });
  const focused = document.activeElement;
  const controls = cards.flatMap(c => [...c.querySelectorAll('button,input,[data-highlighted]')]);
  const state = () => controls.map(node => [node.isConnected, node.checked, node.getAttribute('aria-pressed'), node.dataset.highlighted]);
  const original = JSON.stringify(state());

  function sample() {
    const avatar = dock.getBoundingClientRect();
    const vetoes = new Set();
    if (!dock.checkVisibility() || !avatar.width || !avatar.height) vetoes.add('avatar-hidden');
    if (document.documentElement.scrollWidth > innerWidth + 1) vetoes.add('horizontal');
    const boxes = layouts.map(({ card, layout, cells }) => {
      const box = card.getBoundingClientRect();
      if (!card.checkVisibility() || cells.some(cell => !card.contains(cell) || !cell.checkVisibility()))
        vetoes.add('hidden');
      if (box.left < -1 || box.right > innerWidth + 1) vetoes.add('horizontal');
      if (box.top < -1 || box.bottom > innerHeight + 1) vetoes.add('vertical');
      if (box.left < avatar.right && box.right > avatar.left && box.top < avatar.bottom && box.bottom > avatar.top)
        vetoes.add('avatar');
      for (let parent = card.parentElement; parent; parent = parent.parentElement) {
        const rect = parent.getBoundingClientRect(), css = getComputedStyle(parent);
        if (css.overflowX !== 'visible' && (box.left < rect.left - 1 || box.right > rect.right + 1)) vetoes.add('horizontal');
        if (css.overflowY !== 'visible' && (box.top < rect.top - 1 || box.bottom > rect.bottom + 1)) vetoes.add('vertical');
      }
      for (const node of [card, ...card.querySelectorAll('ul,ol,li,.display-block-text,.nestor-comparison,th,td,button')]) {
        if (node.scrollWidth > node.clientWidth + 1) vetoes.add('horizontal');
        if (node.scrollHeight > node.clientHeight + 1) vetoes.add('vertical');
      }
      const fontPx = Math.min(...cells.map(cell => parseFloat(getComputedStyle(cell).fontSize)));
      return { layout, fontPx, width: box.width, height: box.height, x: box.x, y: box.y };
    });
    if (document.activeElement !== focused || JSON.stringify(state()) !== original) vetoes.add('state');
    return { cards: boxes, vetoes: [...vetoes] };
  }

  const before = sample();
  const set = size => cards.forEach(card => {
    card.style.setProperty('--voice-reading-size', size);
    if (size === baseline) card.style.setProperty('--voice-cell-gap', 'initial');
    else card.style.removeProperty('--voice-cell-gap');
  });
  try {
    set(baseline);
    const reference = sample();
    return sizes.map(size => {
      set(size);
      const result = sample();
      const minGainPx = Math.min(...result.cards.map((card, i) => +(card.fontPx - reference.cards[i].fontPx).toFixed(3)));
      if (reference.vetoes.length) result.vetoes.push('invalid-reference');
      if (!(minGainPx > 0)) result.vetoes.push('no-gain');
      return { viewport: [innerWidth, innerHeight], size, reference, ...result, minGainPx };
    });
  } finally {
    for (const { card, style } of layouts) {
      // Read back the last inline edit before removal. Chromium may otherwise
      // materialize a stale empty attribute later during lazy serialization.
      if (card.getAttribute('style') === style) continue;
      if (style === null) card.removeAttribute('style');
      else card.setAttribute('style', style);
    }
    if (layouts.some(({ card, style }) => card.getAttribute('style') !== style)
      || JSON.stringify(sample()) !== JSON.stringify(before)) throw Error('Voice cards not restored');
  }
}

// The caller opts in on synthetic data. Only the training winner gets a
// validation run. The evaluator never updates the installed stylesheet.
async function studyVoice(page, cards) {
  const before = page.viewportSize();
  assert.ok(before, 'Use an isolated context with a fixed viewport');
  async function group(viewports, sizes) {
    const rows = sizes.map(size => ({ size, samples: [], minGainPx: Infinity, vetoes: [] }));
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      const samples = await cards.evaluateAll(measure, { baseline: protocol.baseline, sizes });
      samples.forEach((sample, index) => {
        const row = rows[index];
        assert.deepEqual(sample.viewport, [width, height]);
        row.samples.push(sample);
        row.minGainPx = Math.min(row.minGainPx, sample.minGainPx);
        row.vetoes.push(...sample.vetoes);
      });
    }
    return rows;
  }
  try {
    const training = await group(protocol.training, protocol.candidates);
    const winner = rankVoice(training);
    const validation = winner ? await group([protocol.validation], [winner.size]) : [];
    const accepted = rankVoice(validation);
    return {
      contract: 'agentx.voice-reading-study/v1', protocol,
      evaluatorSha256: createHash('sha256').update(readFileSync(__filename)).digest('hex'),
      training, validation, trials: training.length * protocol.training.length + validation.length,
      decision: accepted ? { action: 'review', size: accepted.size } : { action: 'retain', size: protocol.baseline }
    };
  } finally {
    await page.setViewportSize(before);
  }
}

module.exports = { studyVoice, rankVoice };
