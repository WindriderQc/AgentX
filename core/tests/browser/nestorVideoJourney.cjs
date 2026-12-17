'use strict';

// Real /dad page, frame policy and voice controls. The personal turn, microphone,
// recognizer and cross-origin player are fixtures. No live network or inference.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const { screenPolicy } = require('../../surfaces/household/screen-services');
const core = path.resolve(__dirname, '../..'), assets = path.join(core, 'surfaces/household/public');
const block = { id: 'b1', kind: 'video', title: 'Synthetic lesson', body: 'https://www.youtube.com/watch?v=abc_DEF-123' };
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const submissions = [], errors = [];
let server, browser, heard;

function fixture() {
  const app = express();
  const html = readFileSync(path.join(assets, 'index.html'), 'utf8')
    .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>');
  app.use('/vendor/marked/:version', express.static(path.join(core, 'node_modules/marked/lib')));
  app.use('/vendor/dompurify/:version', express.static(path.join(core, 'node_modules/dompurify/dist')));
  app.get('/dad', (_req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'"); next();
  }, screenPolicy({ entries: [] }), (_req, res) => res.send(html));
  app.use('/assets/household', express.static(assets));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/api/household/avatar/llmx-face.js', (_req, res) => res.type('js').send(
    "customElements.define('llmx-face', class extends HTMLElement {connectedCallback(){this.dispatchEvent(new Event('llmx-face-ready'));}});"));
  app.post('/api/voix/transcribe', (_req, res) => res.json({ data: { text: heard } }));
  app.use(express.json());
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas, runtime: { defaultBackend: 'agentx' } } }));
  const sessions = '/api/voice-personas/private/sessions';
  app.post(sessions, (req, res) => res.json({ data: { session: { ...req.body, sessionId: randomUUID(), status: 'active', turnCount: 0 } } }));
  app.post(sessions + '/:id/turns/text', (req, res) => {
    submissions.push(req.body.text);
    res.type('application/x-ndjson').write(JSON.stringify({ type: 'show', block }) + '\n');
    res.end(JSON.stringify({ type: 'done', data: { traceId: randomUUID(), reply: { text: 'Voici.' }, display: [block] } }) + '\n');
  });
  app.use('/api', (_req, res) => res.json({ data: { agents: [], destinations: [], sessions: [], works: [], notes: [], enabled: false } }));
  return app;
}

async function check(origin, viewport, scene) {
  const mobile = viewport.width < 600, turns = submissions.length, embeds = [];
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin !== 'https://www.youtube-nocookie.com') return route.abort();
    embeds.push({ path: url.pathname, referer: route.request().headers().referer });
    return route.fulfill({ contentType: 'text/html', body: '<p>Player fixture</p>' });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('household.space.personal.microphoneWanted', 'off'));
  await page.goto(origin + '/dad');
  await page.waitForFunction(() => window.AvatarDock?.current);
  await page.evaluate(scene => {
    if (!scene) AvatarDock.current.setMode('cache');
    NestorConversation.openAudio = async () => ({
      canInterrupt: false, listen(callback) { window.say = () => callback(new Blob(['speech']), {}); },
      quiet() {}, close() {}, holdPlayback() {}, resumePlayback() {}, async play() {}, async settle() {}
    });
  }, scene);
  assert.equal(await page.evaluate(block => {
    const family = DisplayBoard.render(block, { space: 'family' });
    const foreign = DisplayBoard.render({ ...block, body: 'https://example.test/watch?v=abc_DEF-123' }, { space: 'personal' });
    const historical = DisplayBoard.render(block, { space: 'personal', history: {} });
    return [family, foreign, historical].some(entry => entry?.querySelector('iframe'));
  }, block), false, 'No external frame for Family, a foreign URL or a history reference');
  const input = page.locator(scene ? '#avatarSceneMessage' : '#conversationMessage');
  await input.fill('Montre-moi une vidéo sur les volcans');
  await input.press('Enter');
  const card = page.locator('.page-presentation article[data-kind=video]');
  const frame = card.locator('iframe');
  await frame.contentFrame().getByText('Player fixture').waitFor();
  await page.waitForFunction(() => {
    const bounds = document.querySelector('.page-presentation article[data-kind=video] iframe')?.getBoundingClientRect();
    return bounds?.top >= 0 && bounds.bottom <= innerHeight + 1;
  });
  assert.equal(await frame.evaluate(el => el.allowFullscreen), true);
  assert.equal(await card.getByRole('link', { name: /ouvrir sur YouTube/i }).getAttribute('href'), block.body);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const expand = card.getByRole('button', { name: 'Plein écran', exact: true });
  const fullSize = async () => {
    const box = await frame.boundingBox();
    assert.ok(box.width >= viewport.width * .95 && box.height >= viewport.height * .8
      && box.y >= 0 && box.y + box.height <= viewport.height + 1, JSON.stringify({ viewport, box }));
  };
  await expand.click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await fullSize();
  await page.evaluate(() => document.exitFullscreen());
  await expand.waitFor();

  // A voice command has no activation. The player must fill the window and
  // stay dismissible even when the browser rejects the native request.
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = async () => { throw new DOMException('No user activation', 'NotAllowedError'); };
    document.getElementById('conversationStart').click();
  });
  const say = async text => {
    await page.waitForFunction(() => window.say && document.querySelector('#conversationPresence').dataset.state === 'listening');
    heard = text;
    await page.evaluate(() => window.say());
  };
  await say('Nestor, mets la vidéo en plein écran');
  const exit = page.getByRole('button', { name: /quitter le plein écran/i });
  await exit.click({ trial: true });
  await fullSize();
  await say('Quitte le plein écran');
  await exit.waitFor({ state: 'hidden' });
  await input.fill('Plein écran');
  await input.press('Enter');
  await exit.click();
  await expand.waitFor();
  assert.deepEqual(embeds, [{ path: '/embed/abc_DEF-123', referer: origin + '/' }],
    'Only the origin reaches the player, and resizing preserves the loaded video');
  assert.equal(submissions.length, turns + 1, 'Screen commands stay local');
  await page.getByRole('button', { name: scene ? 'Close display' : 'Fermer le contenu', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-kind=video] iframe[src*="youtube-nocookie.com"]'));
  await context.close();
}

(async () => {
  server = fixture().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  browser = await chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    for (const scene of [true, false]) await check('http://127.0.0.1:' + server.address().port, viewport, scene);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, viewports: 2, layouts: 2, turns: submissions.length, modelCalls: 0 }));
})().catch(error => { console.error(error, errors); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});
