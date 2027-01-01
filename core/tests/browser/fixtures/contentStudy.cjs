'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { nestorTrials, nestorTrialLayout } = require('../../../openui/layouts');

const protocol = {
  training: [[1920, 1080], [3840, 1600], [3840, 2160]],
  validation: [1200, 1080],
  baseline: 1,
  candidates: [2, 3, 4]
};
const sha = input => createHash('sha256').update(input).digest('hex');

function rank(rows) {
  return rows.filter(row => !row.vetoes.length && row.minSaved > 0)
    .sort((a, b) => b.minSaved - a.minSaved || b.totalSaved - a.totalSaved || a.columns - b.columns)[0];
}

// The same DOM and the same checked item must survive each proposal. Only a
// limit on column count can vary. The browser can use fewer to preserve width.
async function study(page, items) {
  const before = page.viewportSize();
  const measure = async ([width, height], columns) => {
    await page.setViewportSize({ width, height });
    return items.evaluate(async (list, limit) => {
      await document.fonts.ready;
      const prop = '--list-columns';
      const original = list.style.getPropertyValue(prop);
      const checked = list.querySelector('input:checked');
      const labels = Array.from(list.children, el => el.textContent);
      const initial = list.getBoundingClientRect();
      const problems = new Set();
      let measurement;
      try {
        list.style.setProperty(prop, String(limit));
        const box = list.getBoundingClientRect();
        const positions = new Set();
        let bottom = -Infinity, left = -Infinity;
        for (const child of list.children) {
          const cell = child.getBoundingClientRect();
          if (child.getClientRects().length !== 1 || cell.top < box.top - 1 || cell.bottom > box.bottom + 1
            || cell.left < box.left - 1 || cell.right > box.right + 1 || child.scrollWidth > child.clientWidth + 1)
            problems.add('clipping');
          if (cell.width < 310) problems.add('narrow');
          if (cell.height < 44) problems.add('touch');
          if (cell.left < left - 1 || (Math.abs(cell.left - left) < 1 && cell.top < bottom - 1)) problems.add('order');
          bottom = cell.bottom;
          left = cell.left;
          positions.add(Math.round(cell.left));
        }
        if (document.documentElement.scrollWidth > innerWidth || list.scrollWidth > list.clientWidth + 1) problems.add('overflow');
        if (!checked?.checked || !list.contains(checked)) problems.add('selection');
        measurement = { viewport: [innerWidth, innerHeight], used: positions.size, height: Math.ceil(box.height), vetoes: [...problems] };
      } finally {
        if (original) list.style.setProperty(prop, original);
        else list.style.removeProperty(prop);
      }
      if (Math.abs(initial.height - list.getBoundingClientRect().height) > 1
        || !checked?.checked || !list.contains(checked)
        || JSON.stringify(labels) !== JSON.stringify(Array.from(list.children, el => el.textContent))) throw Error('List not restored');
      return measurement;
    }, columns);
  };
  async function group(sizes, choices) {
    const results = choices.map(columns => ({ columns, samples: [], minSaved: Infinity, totalSaved: 0, vetoes: [] }));
    for (const size of sizes) {
      const baseline = await measure(size, protocol.baseline);
      assert.deepEqual(baseline.vetoes, [], 'Invalid reference at ' + size);
      for (const row of results) {
        const parsed = nestorTrialLayout(nestorTrials[row.columns]);
        assert.equal(parsed?.columns, row.columns);
        const sample = await measure(size, parsed.columns);
        const saved = baseline.height - sample.height;
        row.samples.push({ ...sample, reference: baseline.height, saved });
        row.vetoes.push(...sample.vetoes);
        row.minSaved = Math.min(row.minSaved, saved);
        row.totalSaved += saved;
      }
    }
    return results;
  }
  try {
    const training = await group(protocol.training, protocol.candidates);
    const winner = rank(training);
    const validation = winner ? await group([protocol.validation], [winner.columns]) : [];
    const accepted = rank(validation);
    return {
      contract: 'agentx.content-study/v1', synthetic: true, protocol,
      inputSha256: sha(await items.innerText()), evaluatorSha256: sha(readFileSync(__filename)),
      cssSha256: sha(readFileSync(require.resolve('../../../surfaces/household/public/content-layouts.css'))),
      layoutsSha256: sha(readFileSync(require.resolve('../../../openui/layouts'))),
      training, validation, trials: training.length * protocol.training.length + validation.length,
      decision: accepted ? { action: 'review', columns: accepted.columns } : { action: 'retain', columns: protocol.baseline }
    };
  } finally { await page.setViewportSize(before); }
}

// Ablate only the side-by-side placement, keeping all data and controls.
// Compare the current reply against the same cards with full-width rows.
async function compareOverview(page, board, validationSize = [2560, 1080]) {
  const before = page.viewportSize();
  const check = async ([width, height]) => {
    await page.setViewportSize({ width, height });
    return board.evaluate(async region => {
      await document.fonts.ready;
      const cards = [...region.querySelectorAll('.reply-member')];
      const frame = region.querySelector('.reply-member iframe');
      const input = frame?.contentDocument.querySelector('input');
      if (!frame && cards.length !== 2) throw Error('Missing overview reader');
      const selected = region.querySelector('.reply-member [type=checkbox]:checked');
      const pair = region.dataset.pair;
      const sample = () => {
        const boxes = cards.map(card => card.getBoundingClientRect());
        const vetoes = [];
        if (frame && (frame.getBoundingClientRect().height < 348 || frame.contentDocument !== input.ownerDocument
          || input.value !== 'Conserver')) vetoes.push('reader');
        if (!selected?.checked || !region.contains(selected)
          || region.querySelectorAll('.reply-member [data-highlighted=true]').length !== 5) vetoes.push('state');
        if (cards.some(card => [...card.querySelectorAll('li, .nestor-comparison')].some(el =>
          el.scrollWidth > el.clientWidth + 1 || (el.matches('li') && el.getBoundingClientRect().height < 44)))) vetoes.push('readability');
        if (document.documentElement.scrollWidth > innerWidth || cards.some(card =>
          card.scrollWidth > card.clientWidth + 1 || !card.clientWidth)) vetoes.push('overflow');
        const height = Math.ceil(Math.max(...boxes.map(b => b.bottom)) - Math.min(...boxes.map(b => b.top)));
        return { height, vetoes };
      };
      const initial = sample();
      let baseline;
      try {
        delete region.dataset.pair;
        baseline = sample();
      } finally { region.dataset.pair = pair; }
      const result = sample();
      if (pair !== 'reference' || baseline.vetoes.length || JSON.stringify(initial) !== JSON.stringify(result))
        throw Error('Invalid overview reference or restoration');
      return { viewport: [innerWidth, innerHeight], ...result, reference: baseline.height, saved: baseline.height - result.height };
    });
  };
  const passes = row => !row.vetoes.length && row.saved > 0;
  try {
    const training = [];
    for (const size of [[3840, 1600], [3840, 2160]]) training.push(await check(size));
    const validation = training.every(passes) ? await check(validationSize) : null;
    return { training, validation, decision: validation && passes(validation) ? 'review' : 'retain' };
  } finally { await page.setViewportSize(before); }
}
module.exports = { study, rank, compareOverview };
