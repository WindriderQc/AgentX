'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');

// The local ISS scene cannot reproduce a wrapped third-party notice. Give a
// fresh Family tab a simulated catalogue and intercept the only external URL.
module.exports = async function kioskReader({ context, origin, output, errors }) {
  const host = 'passages-de-la-station-spatiale.observations-du-ciel.cartes-interactives.example.invalid';
  const href = 'https://' + host + '/passages';
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  let loads = 0;
  await page.route(origin + '/api/voice-personas/family/screen-pages', route => route.fulfill({
    json: { data: { destinations: [{ id: 'iss', label: 'Passages de la station', href, mode: 'frame' }] } }
  }));
  await page.route(href, route => {
    loads++;
    return route.fulfill({ path: path.join(__dirname, 'kioskReading.html'), contentType: 'text/html' });
  });
  const card = page.locator('#conversationVisual .display-block[data-kind="page"]');
  const frame = card.locator('iframe');
  const check = frame.contentFrame().getByLabel('Prendre une veste');
  async function open() {
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(origin + '/panel?avatar=1');
    await page.waitForFunction(() => window.fixtureReady && AvatarDock.current?.mode === 'scene');
    const orb = page.locator('.avatar-dock-stage');
    await orb.click();
    await page.waitForFunction(() => typeof window.say === 'function');
    await orb.click();
    await page.waitForFunction(() => document.body.dataset.avatarView === 'menu');
    await page.locator('#conversationMessage').fill('iss');
    await page.locator('#conversationText').getByRole('button', { name: 'Send', exact: true }).click();
    await check.waitFor();
  }
  await open();
  await check.press('Space');
  assert.ok(await check.isChecked());
  assert.equal(await card.getAttribute('data-openui'), 'reader');
  assert.equal(await frame.getAttribute('src'), href);
  assert.equal(await frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts allow-same-origin allow-forms allow-popups');
  const note = card.locator('.display-page-holder[data-state="external"] [role="status"]');
  assert.ok((await note.innerText()).includes(host));
  const dimensions = [];
  for (const [width, height] of [[1200, 1080], [1280, 1080], [1920, 1080], [2560, 1080], [3840, 2160]]) {
    await page.setViewportSize({ width, height });
    const result = await card.evaluate(async el => {
      window.scrollTo(0, 0);
      await document.fonts.ready;
      const avatar = document.querySelector('.avatar-dock');
      await Promise.all(avatar.getAnimations().map(animation => animation.finished));
      const board = el.parentElement.getBoundingClientRect();
      const dock = avatar.getBoundingClientRect();
      const notice = el.querySelector('.display-page-holder [role="status"]');
      const note = notice.getBoundingClientRect();
      const scene = el.querySelector('iframe').getBoundingClientRect();
      const badge = document.querySelector('.superdad-badge')?.getBoundingClientRect();
      const fits = rect => rect.left >= 0 && rect.right < dock.left && rect.top >= Math.max(board.top, 0)
        && rect.bottom <= Math.min(board.bottom, innerHeight) + 0.5 && rect.height > 0 && rect.width > 0;
      const actions = Array.from(el.querySelectorAll('.display-block-action'), node => node.getBoundingClientRect());
      return {
        width: scene.width, height: scene.height, lines: Math.round(note.height / parseFloat(getComputedStyle(notice).lineHeight)),
        overflow: document.documentElement.scrollWidth - innerWidth,
        noticeVisible: fits(note) && note.bottom <= scene.top && notice.scrollWidth <= notice.clientWidth && notice.scrollHeight <= notice.clientHeight,
        controlsVisible: actions.length === 3 && actions.every(rect => fits(rect) && rect.height >= 44 && rect.bottom <= note.top),
        frameVisible: fits(scene) && (!badge || badge.left >= scene.right || badge.top >= scene.bottom)
      };
    });
    dimensions.push({ width, height, frame: result });
    const summary = JSON.stringify(dimensions.at(-1));
    assert.ok(result.frameVisible && result.noticeVisible && result.controlsVisible && result.overflow === 0, summary);
    if (width === 1200) {
      assert.ok(result.lines >= 2 && result.height >= height * 0.55, summary);
      await page.screenshot({ path: path.join(output, 'family-external-page.png') });
    }
    if (width >= 1920) assert.ok(result.width >= width * 0.75 && result.height >= height * 0.6, summary);
    const fixtureFits = await check.evaluate(box => {
      const doc = box.ownerDocument.documentElement;
      return doc.scrollWidth <= doc.clientWidth && doc.scrollHeight <= doc.clientHeight;
    });
    assert.ok(fixtureFits, 'reading content fits the external scene at ' + width);
  }
  await card.getByRole('button', { name: 'Agrandir', exact: true }).click();
  assert.ok((await frame.boundingBox()).height > 2160 * 0.8, 'the compact reader must release the expanded frame');
  await card.getByRole('button', { name: 'Réduire', exact: true }).click();
  assert.ok(await check.isChecked());
  assert.equal(loads, 1, 'resizing and expansion preserve the external frame');
  await card.getByRole('button', { name: 'Fermer la page', exact: true }).click();
  assert.equal(await frame.count(), 0);
  // Losing the optional layout script leaves the native frame and its scope.
  await page.route('**/assets/household/content-layouts.js*', route => route.abort());
  await open();
  assert.equal(await card.getAttribute('data-openui'), null);
  assert.equal(await frame.getAttribute('src'), href);
  assert.ok((await note.innerText()).includes(host));
  await card.getByRole('button', { name: 'Fermer la page', exact: true }).click();
  assert.equal(await frame.count(), 0);
  await page.close();
  console.log(JSON.stringify({ externalReader: dimensions }));
};
