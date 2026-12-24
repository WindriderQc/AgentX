'use strict';

// A bounded AutoResearch pilot using the same Family ISS scene for every trial.
// The shipping CSS is the incumbent. The only change is a temporary height on
// that iframe. A win on both wide displays earns one independent check.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const protocol = {
  variable: 'iframe-height-vh', candidates: [62, 64, 66], viewportHeight: 1080,
  explorationWidths: [1920, 2560], validationWidth: 1280,
  objective: 'Maximize the minimum height gain in CSS pixels over the native scene. Keep the first tie.',
  guards: ['viewport', 'avatar', 'board', 'width', 'controls', 'reading', 'positive-height-gain', 'restored']
};

function violations(sample, width) {
  const { x, y, height, width: size, avatarLeft, listTop, listBottom, horizontalOverflow } = sample;
  assert.ok([x, y, height, size, avatarLeft, listTop, listBottom, horizontalOverflow].every(Number.isFinite)
    && size > 0 && height > 0, 'Missing geometry');
  const errors = [];
  if (x < 0 || y < 0 || x + size > width || y + height > protocol.viewportHeight || horizontalOverflow > 0) errors.push('viewport');
  if (x + size >= avatarLeft) errors.push('avatar');
  if (y < listTop || y + height > listBottom) errors.push('board');
  if (!sample.headingFits || !sample.toolbarFits || !sample.closeVisible || !sample.inputEditable) errors.push('controls');
  if (!sample.readingFits || !sample.listRetained) errors.push('reading');
  return errors;
}

async function compare(measure) {
  const budget = { limit: protocol.candidates.length * protocol.explorationWidths.length + 1, used: 0 };
  const baselineByWidth = {};
  async function trial(width, heightVh) {
    assert.ok(budget.used < budget.limit, 'Trial budget exhausted');
    budget.used++;
    const { baseline, candidate, restored } = await measure(width, heightVh);
    assert.deepEqual(restored, baseline, 'Did not restore the native geometry');
    assert.deepEqual(violations(baseline, width), [], 'Invalid incumbent');
    baselineByWidth[width] ??= baseline;
    assert.deepEqual(baseline, baselineByWidth[width], 'Incumbent drift between trials');
    const rejectedBy = violations(candidate, width);
    const gain = candidate.height - baseline.height;
    if (candidate.width < baseline.width) rejectedBy.push('width');
    if (gain <= 0) rejectedBy.push('positive-height-gain');
    return { viewportWidth: width, heightVh, candidate, gain, restored: true, rejectedBy };
  }

  const exploration = [];
  let best = null;
  for (const heightVh of protocol.candidates) {
    const samples = [];
    for (const width of protocol.explorationWidths) samples.push(await trial(width, heightVh));
    const row = { heightVh, samples, eligible: samples.every(s => !s.rejectedBy.length),
      minGain: Math.min(...samples.map(s => s.gain)) };
    exploration.push(row);
    if (row.eligible && (!best || row.minGain > best.minGain)) best = row;
  }
  const validation = best && await trial(protocol.validationWidth, best.heightVh);
  const decision = validation && !validation.rejectedBy.length ? { action: 'review', heightVh: best.heightVh }
    : { action: 'retain', reason: validation ? 'validation' : 'exploration' };
  return { protocol, budget, baselineByWidth, exploration, validation, decision };
}

async function study(page, frame) {
  const { kiosk, kioskLayout } = require('../../../openui/layouts');
  const layouts = protocol.candidates.map(height => {
    const program = kiosk[height];
    const parsed = kioskLayout(program);
    assert.equal(parsed?.heightVh, height, 'Need the approved kiosk layout and local OpenUI parser');
    return { program, heightVh: parsed.heightVh };
  });
  const report = await compare(async (width, heightVh) => {
    await page.setViewportSize({ width, height: protocol.viewportHeight });
    return frame.evaluate(async (el, vh) => {
      const dock = document.querySelector('.avatar-dock');
      await document.fonts.ready;
      await Promise.all(dock.getAnimations().map(a => a.finished));
      const scene = el.contentDocument;
      const parent = el.closest('.display-board-list');
      const heading = document.querySelector('.conversation-heading');
      const toolbar = document.querySelector('.conversation-toolbar');
      const input = document.querySelector('#conversationMessage');
      const close = Array.from(parent.querySelectorAll('button')).find(b => b.textContent === 'Fermer la page');
      const inView = node => {
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth
          && rect.top >= 0 && rect.bottom <= innerHeight;
      };
      function snapshot() {
        const { x, y, width, height } = el.getBoundingClientRect();
        const board = parent.getBoundingClientRect();
        const root = scene.documentElement;
        const image = scene.querySelector('[role=img]').getBoundingClientRect();
        const list = scene.querySelector('aside').getBoundingClientRect();
        const boxes = [...scene.querySelectorAll('input[type=checkbox]')];
        const readingFits = root.scrollHeight <= root.clientHeight && root.scrollWidth <= root.clientWidth
          && image.width >= 400 && image.height >= 240 && image.right <= list.left
          && boxes.every(box => box.closest('label').getBoundingClientRect().height >= 44);
        return { x, y, width, height, readingFits, listRetained: boxes.map(box => +box.checked).join('') === '100',
          avatarLeft: dock.getBoundingClientRect().left,
          listTop: board.top, listBottom: board.top + parent.clientHeight,
          horizontalOverflow: document.documentElement.scrollWidth - innerWidth,
          headingFits: heading.scrollWidth <= heading.clientWidth,
          toolbarFits: inView(toolbar) && toolbar.scrollWidth <= toolbar.clientWidth,
          closeVisible: inView(close) && !close.disabled,
          inputEditable: input.getClientRects().length > 0 && !input.disabled && !input.readOnly };
      }
      const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      await settle();
      const initial = el.getAttribute('style');
      const baseline = snapshot();
      let candidate;
      try {
        el.style.height = vh + 'vh';
        await settle();
        candidate = snapshot();
      } finally {
        if (initial === null) el.removeAttribute('style');
        else el.setAttribute('style', initial);
        await settle();
      }
      if (!scene || !el.isConnected || scene !== el.contentDocument) throw Error('Frame changed during trial');
      return { baseline, candidate, restored: snapshot() };
    }, layouts.find(layout => layout.heightVh === heightVh).heightVh);
  });
  const sha256 = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { contract: 'agentx.kiosk-layout-study/v1', fixture: 'family-iss-menu', synthetic: true,
    layouts, layoutsSha256: sha256(require.resolve('../../../openui/layouts')),
    parserLockSha256: sha256(require.resolve('../../../openui/package-lock.json')),
    chromium: page.context().browser().version(), evaluatorSha256: sha256(__filename),
    readingSha256: sha256(path.join(__dirname, 'kioskReading.html')),
    fixtureSha256: sha256(path.join(__dirname, '../nestorFamilyViewsJourney.cjs')), ...report };
}

module.exports = { compare, study };
