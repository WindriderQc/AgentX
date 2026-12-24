'use strict';

// Exercise the personal reply through the real parser, terminal snapshot,
// browser stream, keyboard controls and board. No external requests.
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createReplyChannels } = require('../../../surfaces/household/reply-channels');
const { captureWritten } = require('../../../src/services/conversations/writtenPresentation');
const pages = require('../../../public/js/screen-pages').createCatalog([
  { id: 'dad-day', label: 'Ma journée', href: '/dad/day', mode: 'frame' }
]);

module.exports = async function replyOverview({ context, origin, output }) {
  const page = await context.newPage();
  const errors = [], calls = [], images = [];
  let loads = 0;
  page.on('pageerror', error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const [pkg, file] of [['marked', 'marked.umd.js'], ['dompurify', 'purify.min.js']]) {
    await page.route('**/vendor/' + pkg + '/**', route => route.fulfill({
      path: path.join(path.dirname(require.resolve(pkg)), file), contentType: 'text/javascript'
    }));
  }
  await page.route('**/dad/day*', route => {
    loads++;
    return route.fulfill({ contentType: 'text/html', body: `<title>Ma journée</title>
      <style>body{background:#142930;color:#e0eeee;padding:16px 24px;font:18px system-ui}p{padding:12px 0;border-top:1px solid #36535a}
      input{background:#142930;color:#e0eeee;border:1px solid #69939d;padding:8px;border-radius:5px;font:inherit}</style>
      <h2>Samedi</h2><p>18 h 45 &nbsp; Préparation du matériel</p><p>19 h 30 &nbsp; Soirée d’astronomie</p>
      <label>Préparation <input value="Sortie"></label>` });
  });
  await page.route('**/api/voice-personas/private/visuals/file?*', route => {
    images.push(route.request().url());
    if (route.request().url().endsWith('missing')) return route.fulfill({ status: 404 });
    const saturn = route.request().url().endsWith('saturn');
    const stars = Array.from({ length: 65 }, (_, i) => `<circle cx="${(31*i*i+41*i)%420}" cy="${(63*i+2*i*i)%220}" r=".8" fill="#dbe9ef"/>`).join('');
    const planet = saturn
      ? '<g transform="rotate(-18 210 110)"><ellipse cx="210" cy="110" rx="146" ry="29" stroke="#b79a72" stroke-width="12" fill="none"/><circle cx="210" cy="110" r="64" fill="url(#body)"/><path d="M64 110a146 29 0 0 0 292 0" stroke="#ecd3a5" stroke-width="12" fill="none"/></g>'
      : '<circle cx="210" cy="110" r="75" fill="url(#body)"/><g fill="#687787" opacity=".32"><circle cx="180" cy="90" r="20"/><circle cx="236" cy="134" r="14"/><circle cx="223" cy="65" r="10"/></g>';
    return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 420 220">
      <radialGradient id="body" cx=".29" cy=".27" r=".75"><stop stop-color="#fff7e7"/><stop offset=".65" stop-color="${saturn ? '#d8aa70' : '#bccad4'}"/><stop offset="1" stop-color="#344254"/></radialGradient>
      <rect width="420" height="220" fill="#102139"/>${stars}${planet}</svg>` });
  });
  await page.route('**/turns/text', async route => {
    const { text, screen } = route.request().postDataJSON();
    calls.push({ text, screen });
    const traceId = randomUUID(), sessionId = route.request().url().split('/').at(-3);
    const channels = createReplyChannels({ allowPages: true, pageCatalog: pages });
    channels.push(text.startsWith('Préparer la sortie')
      ? ['Voici la sortie.', '<show kind="list" title="À emporter">- Jumelles\n- Lampe rouge\n- Thermos</show>',
        '<show kind="image" title="La Lune" source="web">moon</show>',
        text.endsWith('bis') ? '<show kind="image" title="Indisponible" source="web">missing</show>'
          : '<show kind="image" title="Saturne" source="web">saturn</show>',
        '<show kind="page">dad-day</show>'].join(' ')
      : '<show kind="text" title="Autre réponse">Note unique.</show>');
    const { say, display, written } = channels.end();
    for (const block of display) if (block.kind === 'image') {
      Object.assign(block, { status: 'found', image: { url: '/api/voice-personas/private/visuals/file?name=' + block.body, sourceLabel: 'Illustration' } });
    }
    // Resolve pictures out of order. Reuse b1 on the next turn.
    const events = (display.length === 4 ? [display[0], display[3], display[2], display[1]] : display)
      .map(block => ({ type: 'show', block }));
    events.push({ type: 'done', data: { traceId, display, session: { sessionId, backend: 'agentx' },
      reply: { text: say, language: 'fr' }, ...captureWritten({ draft: written, traceId }) } });
    await route.fulfill({ contentType: 'application/x-ndjson', body: events.map(row => JSON.stringify(row)).join('\n') + '\n' });
  });
  await page.goto(origin + '/fixture');
  await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
  assert.equal(await page.evaluate(() => window.fixtureError), undefined);
  const type = async value => {
    await page.locator('#conversationMessage').fill(value);
    await page.locator('#conversationText button[type=submit]').click();
  };
  const zone = page.locator('.page-presentation');
  const selected = zone.locator('[data-selected=true]');
  const picker = zone.locator('select');
  const button = name => zone.locator('[data-action="' + name + '"]');
  await type('Préparer la sortie');
  await zone.locator('.reply-member[data-kind=list]').waitFor();
  assert.deepEqual(await picker.locator('option').allTextContents(), ['À emporter', 'La Lune', 'Saturne', 'Ma journée']);
  const list = zone.locator('[data-kind=list]'), photo = zone.locator('[data-kind=image]').filter({ hasText: 'La Lune' });
  await zone.locator('[data-kind=image] img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  assert.equal(await selected.getAttribute('data-kind'), 'list');
  await page.waitForFunction(() => {
    const controls = document.querySelector('.page-presentation-toolbar').getBoundingClientRect();
    return controls.top >= document.querySelector('.conversation-live').getBoundingClientRect().bottom
      && controls.bottom < innerHeight;
  });
  const frame = zone.frameLocator('iframe').getByRole('textbox');
  await frame.fill('Conserver');
  await list.locator('.checklist-toggle').click();
  await list.getByRole('checkbox').first().check();
  const [a, b] = await Promise.all([list.boundingBox(), photo.boundingBox()]);
  assert.ok(Math.abs(a.y - b.y) < 1 && a.x + a.width <= b.x, 'text and image share the first row');
  await zone.evaluate(el => el.scrollIntoView({ block: 'start' }));
  const live = await page.locator('.conversation-live').boundingBox();
  assert.ok(live.y + live.height <= (await picker.boundingBox()).y, 'the voice bar leaves the picker visible');
  await page.screenshot({ path: path.join(output, 'reply-overview.png') });

  // The same reply must survive viewport, dock and presentation changes.
  const text = page.locator('#conversationTranscript'), composer = page.locator('#conversationText');
  const readingWidth = (await text.boundingBox()).width;
  await page.setViewportSize({ width: 3840, height: 1600 });
  await zone.evaluate(el => el.scrollIntoView({ block: 'start' }));
  await page.screenshot({ path: path.join(output, 'reply-overview-wide.png') });
  const wide = await zone.boundingBox(), image = await photo.locator('img').boundingBox();
  assert.ok(wide.width > 0.75 * 3840, 'the overview uses most of the wide display');
  const viewport = await page.evaluate(() => document.documentElement.clientWidth);
  assert.ok(Math.abs(wide.x * 2 + wide.width - viewport) < 2, 'the overview is centred');
  assert.ok(image.width > b.width * 2 && image.height > b.height, 'the image grows with its card');
  assert.equal((await text.boundingBox()).width, readingWidth);
  assert.equal((await composer.boundingBox()).width, readingWidth);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  // Use the dock layout alone. The fixture has no camera or face renderer.
  for (const mode of ['moitie', 'scene']) {
    await page.evaluate(mode => {
      const dock = document.createElement('div');
      dock.className = 'avatar-dock';
      document.body.classList.add('avatar-docked');
      dock.dataset.mode = document.body.dataset.avatarMode = mode;
      if (mode === 'scene') dock.dataset.view = document.body.dataset.avatarView = 'menu';
      document.body.append(dock);
    }, mode);
    const avatar = await page.locator('.avatar-dock').boundingBox(), panel = await zone.boundingBox();
    assert.ok(panel.x >= 0 && panel.x + panel.width < avatar.x, 'the dock retains its own space');
    await page.evaluate(() => {
      document.querySelector('.avatar-dock').remove();
      document.body.classList.remove('avatar-docked');
      delete document.body.dataset.avatarMode;
      delete document.body.dataset.avatarView;
    });
  }
  assert.equal((await zone.boundingBox()).width, wide.width);
  await button('overview').click();
  assert.equal((await zone.boundingBox()).width, readingWidth);
  await button('overview').click();
  assert.equal((await zone.boundingBox()).width, wide.width);
  await button('toggle').click();
  assert.equal((await zone.boundingBox()).width, readingWidth);
  await button('toggle').click();
  assert.equal((await zone.boundingBox()).width, wide.width);
  await page.setViewportSize({ width: 1440, height: 900 });
  assert.equal((await list.boundingBox()).width, a.width);
  await photo.locator('img').click();
  assert.equal(await zone.locator('.display-block:visible').count(), 1);
  await button('expand').click();
  await picker.selectOption({ label: 'À emporter' });
  await type('suivant');
  assert.equal(await selected.locator('.display-block-title').textContent(), 'La Lune');
  await button('expand').click();
  assert.equal(await zone.locator('.display-block:visible').count(), 1);
  await button('expand').press('Escape');
  await button('overview').click();
  assert.equal(await zone.locator('.reply-member').count(), 0);
  await button('overview').click();
  await picker.selectOption({ label: 'Ma journée' });
  assert.equal(await frame.inputValue(), 'Conserver');
  assert.equal(loads, 1, 'no frame reload');
  assert.equal(images.length, 2, 'no duplicate image fetch on regrouping');
  assert.equal(await list.getByRole('checkbox').first().isChecked(), true);
  assert.equal(calls.length, 1, 'local navigation and check marks did not send another turn');
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok((await photo.boundingBox()).y > (await list.boundingBox()).y);
  await type('Une note');
  await zone.getByText('Note unique.', { exact: true }).waitFor();
  assert.equal(await button('overview').isVisible(), false);
  assert.deepEqual(calls[1].screen.map(item => item.kind), ['page']);
  assert.ok(!JSON.stringify(calls[1].screen).includes('Conserver'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await button('pin').click();
  await type('Préparer la sortie bis');
  await button('overview').waitFor();
  assert.equal(await button('overview').getAttribute('aria-pressed'), 'false', 'pin prevents automatic regrouping');
  assert.equal(await selected.getAttribute('data-kind'), 'text', 'the retained pinned card remains selected');
  await button('overview').click();
  await zone.locator('.reply-member[data-kind=image] .display-block-note').waitFor();
  assert.equal(await zone.locator('.reply-member').count(), 4, 'no interleaved answers');
  assert.equal(await zone.locator('.reply-member[data-kind=image] img').count(), 1, 'one failed image leaves its sibling usable');
  assert.equal(await zone.locator('.reply-member input[type=checkbox]').count(), 0, 'check marks stay with their original card');
  assert.deepEqual(errors, []);
  await page.close();
};
