'use strict';
// Run both browser surfaces against the same disposable Core collections.
// Synthetic PNGs and session receipts only. No voice service, model or LAN.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const path = require('node:path'), fs = require('node:fs');
const express = require('express'), mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { PNG } = require('pngjs');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public');
const root = '/api/voice-personas/family', api = root + '/visuals';
const out = process.env.ATELIER_REPORT_DIR;
function picture(width, height, color, circle = false) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const opaque = !circle || Math.hypot(x - width / 2, y - height / 2) < width * .44;
    png.data.set([...color, opaque ? 255 : 0], (y * width + x) * 4);
  }
  return PNG.sync.write(png);
}
const paper = picture(320, 240, [245, 209, 128]);
const red = picture(72, 72, [209, 44, 67], true);
const blue = picture(72, 72, [27, 98, 139], true);

function mount(app, family, images) {
  app.use(require('cookie-parser')());
  require('../../surfaces/household/family-device').register({ app, mongoose, standardJsonParser: express.json(),
    ownerUnlock: { activeUntil: async () => null },
    envelope: (res, data, code = 200) => res.status(code).json({ data }),
    fail: (res, code) => res.status(code).json({ ok: false }) });
  app.set('view engine', 'ejs'); app.set('views', path.join(core, 'views'));
  app.locals.buildProductNavigation = require('../../../shared/productNavigation').buildProductNavigation;
  require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, path.join(core, 'node_modules'));
  app.use(express.static(path.join(core, 'public')));
  app.use('/assets/household', express.static(publicDir));
  require('../../src/middleware/productRequestParsers')(app, express);
  app.use('/api/images', (req, res, next) => {
    if (req.path.startsWith('/visuals')) return next();
    if (req.method !== 'GET') return res.sendStatus(405);
    const profile = { id: 'fixture', label: 'Synthetic', steps: 4, maxPixels: 1048576 };
    res.json({ ok: true, configured: true, defaultProfile: profile.id, profiles: [profile], operations: [], sessions: [] });
  });
  require('../../routes/local-images').mount(app);
  app.use(api, require('../../routes/family-visuals').createRouter());
  if (images) {
    const router = express.Router();
    images.register(router);
    app.use('/api/voice-personas', router);
  }
  const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
  const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
    .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>')
    .replace(/  <script src="\/assets\/household\/app.js[^\n]+/, '')
    .replace('</body>', '<script>(' + function () {
      document.addEventListener('DOMContentLoaded', async () => {
        window.AvatarDock = undefined;
        const api = async (url, options = {}) => {
          const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
          if (!response.ok) throw Error('API unavailable');
          return (await response.json()).data;
        };
        await mountConversation({ app: document.getElementById('app'), api,
          esc: value => String(value ?? ''), space: 'family', autoStart: false });
        window.ready = true;
      });
    }.toString() + ')();</script></body>');
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/panel', (_req, res) => res.type('html').send(html));
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas,
    runtime: { defaultBackend: 'agentx', openclawConfigured: false } } }));
  app.post(root + '/sessions', express.json(), (req, res) => {
    Object.assign(family.session, req.body, { defaultLanguage: 'fr' });
    res.status(201).json({ data: { session: family.session } });
  });
  // Simulate a finished drawing already owned by the browser conversation.
  const id = randomUUID(), statusUrl = root + '/sessions/' + family.session.sessionId + '/images/' + id;
  const operation = { id, statusUrl, state: 'completed', runtimeRestored: true,
    artifact: { url: statusUrl + '/image', width: 320, height: 240, sha256: createHash('sha256').update(paper).digest('hex') } };
  app.get(statusUrl, (_req, res) => res.json({ ok: true, operation }));
  app.get(statusUrl + '/image', (_req, res) => res.type('png').send(paper));
  app.post(root + '/sessions/:sessionId/turns/text', express.json(), async (req, res) => {
    if (req.body.text === 'Show fixture') {
      res.type('application/x-ndjson');
      res.write(JSON.stringify({ type: 'show', block: { kind: 'image', source: 'local',
        title: 'Drawing', body: 'Local', operation } }) + '\n');
      return res.end(JSON.stringify({ type: 'done', data: { reply: { text: 'Ready', language: 'en' } } }) + '\n');
    }
    await family.handle(req, res, 'child', { packId: family.pack.id, modeId: family.pack.defaultMode,
      scopeId: 'family', browser: true });
    if (!res.writableEnded) res.status(res.failure?.status || 200).json(res.failure || { data: res.payload });
  });
  app.use('/api', (_req, res) => res.json({ data: { destinations: [], sessions: [], works: [], notes: [], review: null } }));
}
async function run() {
  let browser, server;
  const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbName: 'familyVisuals' } });
  const family = harness({ packId: 'kidx_nestor', backend: 'agentx', validClientTurnId: () => true });
  const errors = [], writes = [];
  if (out) fs.mkdirSync(out, { recursive: true });
  try {
    await mongoose.connect(mongo.getUri());
    const app = express();
    mount(app, family);
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ args: ['--disable-gpu'] });
    const owner = await browser.newPage({ viewport: { width: 1360, height: 1200 }, serviceWorkers: 'block' });
    const tablet = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, serviceWorkers: 'block' });
    for (const page of [owner, tablet]) {
      page.setDefaultTimeout(7000);
      page.on('pageerror', e => errors.push(e.message));
      page.on('dialog', d => d.accept());
      await page.route('**/*', route => {
        const r = route.request(), url = new URL(r.url());
        if (url.origin !== origin) return route.abort();
        if (r.method() !== 'GET') writes.push(url.pathname);
        if (page === tablet && url.pathname.startsWith('/api/images/')) errors.push('Family called private API');
        return route.continue();
      });
    }
    const pin = await tablet.request.post(origin + '/api/household/family-device/pin', { data: { label: 'Tablet' } });
    assert.equal(pin.status(), 201);
    assert.equal((await tablet.request.get(origin + '/api/images/visuals')).status(), 403);
    const list = async role => (await (await tablet.request.get(origin + api + '?use=' + role)).json()).items;
    await owner.goto(origin + '/images#image-visual-library');
    await owner.waitForSelector('#image-new:enabled');
    const status = text => owner.locator('#image-family-status').filter({ hasText: text }).waitFor();
    const click = id => owner.click('#image-family-' + id);
    async function publish(name, buffer, role, aliases) {
      await owner.setInputFiles('#image-visual-file', { name: 'private.png', mimeType: 'image/png', buffer });
      await owner.fill('#image-visual-name', 'Private ' + name);
      await owner.fill('#image-visual-aliases', 'never shared');
      await owner.click('#image-visual-save');
      await owner.locator('#image-visual-heading').filter({ hasText: 'Private ' + name }).waitFor();
      await status('Private'); await click('edit');
      assert.equal(await owner.inputValue('#image-family-name'), '');
      assert.equal(await owner.inputValue('#image-family-aliases'), '');
      await owner.fill('#image-family-name', name);
      await owner.fill('#image-family-aliases', aliases);
      await owner.check('#image-family-' + role);
      await click('preview');
      await owner.waitForSelector('#image-family-confirm:enabled');
      assert(!(await list(role)).some(row => row.name === name), 'Preview must not publish');
      await click('confirm'); await status('Shared');
    }
    await publish('Soleil', paper, 'background', 'Plage');
    await publish('Rive', blue, 'sticker', 'Logo du club');
    await publish('Boréal', red, 'sticker', 'Logo du club');
    const items = await list('sticker');
    assert.equal(items.length, 2);
    assert.equal((await list('background')).length, 1);
    assert(!/Private|never shared/.test(JSON.stringify(items)));
    await tablet.goto(origin + '/panel');
    await tablet.waitForFunction(() => window.ready);
    await tablet.locator('#conversationLanguage input[value="fr"]').evaluate(e => {
      e.checked = true; e.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const ask = async text => {
      const input = tablet.locator('#conversationMessage');
      await input.fill(text); await input.press('Enter');
      await tablet.waitForSelector('#family-composer[open] #fc-search:enabled');
    };
    const card = name => tablet.locator('#fc-items button').filter({ hasText: name });
    const count = n => tablet.waitForFunction(n => document.querySelector('#fc-layers').options.length === n &&
      !document.querySelector('#fc-save').disabled, n);
    await ask('Ajoute le logo du club sur mon dessin.');
    await card('Soleil').tap();
    await card('Boréal').waitFor();
    assert.equal(await tablet.locator('#fc-items button').count(), 2);
    assert.equal(await tablet.locator('#fc-layers option').count(), 0, 'Two aliases require a choice');
    await card('Boréal').tap(); await count(1);
    await card('Rive').tap(); await count(2);
    assert(await tablet.locator('#family-composer').evaluate(e => e.scrollWidth <= e.clientWidth + 1));
    if (out) await tablet.screenshot({ path: path.join(out, 'stickers.png') });
    const save = async () => {
      const next = tablet.waitForEvent('download');
      await tablet.tap('#fc-save');
      return PNG.sync.read(fs.readFileSync(await (await next).path()));
    };
    const finished = await save();
    const rgb = (x, y) => [...finished.data.subarray((y * finished.width + x) * 4, (y * finished.width + x) * 4 + 3)];
    assert.deepEqual(rgb(240, 60), [209,44,67]);
    assert.deepEqual(rgb(80, 60), [27,98,139]);
    assert.deepEqual(rgb(160, 60), [245,209,128]);
    const withdrawn = items.find(row => row.name === 'Boréal');
    await click('withdraw'); await click('confirm'); await status('Private');
    const old = origin + api + '/' + withdrawn.id + '/' + withdrawn.version + '/sticker/';
    for (const part of ['thumbnail','image']) assert.equal((await tablet.request.get(old + part)).status(), 404);
    const downloads = [];
    tablet.on('download', file => downloads.push(file));
    await tablet.tap('#fc-save');
    await count(1);
    assert.equal(downloads.length, 0, 'A stale layer blocks export');
    assert(!await card('Boréal').count());
    await tablet.tap('#fc-close');
    await ask('Mets la plage en fond.');
    await count(0);
    await card('Rive').tap(); await count(1);
    await tablet.tap('#fc-close');
    await tablet.fill('#conversationMessage', 'Show fixture');
    await tablet.press('#conversationMessage', 'Enter');
    await tablet.waitForSelector('.family-compose-open');
    await ask('Ajoute le logo du club.');
    await count(1);
    assert.match(await tablet.locator('#fc-layers').textContent(), /Rive/);
    await tablet.tap('#fc-close');
    await tablet.tap('.family-compose-open');
    await card('Rive').waitFor();
    await tablet.tap('#fc-close');
    assert.equal(family.sent.length, 0);
    assert.deepEqual(errors, []);
    assert(!writes.some(url => url.startsWith('/api/images/') && !url.startsWith('/api/images/visuals')));
    console.log('Private previews, three explicit shares, Family pin, typed commands, ambiguous stickers, PNG, withdrawal and revalidation passed.');
  } catch (err) {
    console.error('Page errors', errors.slice(0, 4));
    if (out && browser) for (const [i, c] of browser.contexts().entries()) {
      await c.pages()[0]?.screenshot({ path: path.join(out, 'failure-' + i + '.png') }).catch(() => {});
    }
    throw err;
  } finally {
    await browser?.close(); server?.close(); await mongoose.disconnect(); await mongo.stop();
  }
}
module.exports = { mount, picture };
if (require.main === module) run().catch(err => { console.error(err); process.exitCode = 1; });
