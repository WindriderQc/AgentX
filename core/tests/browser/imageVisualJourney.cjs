'use strict';
// Exercises the real private library, project editor and downloads on loopback.
// The creation endpoints are synthetic, with no worker, model or external service.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs'), path = require('node:path');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const express = require('express'), mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const core = path.resolve(__dirname, '../..');
const out = process.env.ATELIER_REPORT_DIR;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function png(width, height, pixel) {
  const data = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    data.set(pixel(x, y), (y * width + x) * 4);
  }
  return PNG.sync.write({ width, height, data });
}
const file = (name, buffer, mimeType = 'image/png') => ({ name, buffer, mimeType });
const background = png(320, 240, (x, y) => [x % 255, y, 78, 255]);
const mark = png(51, 29, (x, y) => [255, 255, 255, (x - 25) ** 2 + (y - 14) ** 2 < 120 ? 255 : 0]);
const blue = png(31, 27, () => [20, 60, 200, 160]);
const operation = { id: randomUUID(), state: 'completed', runtimeRestored: true, createdAt: '2026-01-01',
  updatedAt: '2026-01-01', profile: 'demo', artifact: { width: 320, height: 240, sha256: sha(background) } };
const prefix = '/api/images/operations/' + operation.id;
operation.artifact.url = prefix + '/image';

async function download(page, extension) {
  const pending = page.waitForEvent('download');
  await page.click('#image-text-' + extension);
  return fs.readFileSync(await (await pending).path());
}
async function fit(page) {
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Horizontal overflow');
}
async function exercise(page, url, width) {
  const errors = [], requests = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('request', r => requests.push([r.method(), new URL(r.url()).pathname]));
  page.setDefaultTimeout(6000);
  const click = key => page.click('#image-' + key);
  const set = (key, value) => page.setInputFiles('#image-' + key, value);
  const visible = key => page.locator('#image-' + key).waitFor({ state: 'visible' });
  const saved = async version => page.locator('#image-visual-status').filter({ hasText: 'v' + version + '.' }).waitFor();
  const save = async () => JSON.parse(await download(page, 'json'));
  const open = async () => {
    await page.goto(url + '/images');
    await page.waitForSelector('#image-new:enabled');
  };
  await open();
  assert.equal(requests.filter(([, p]) => p.includes('/visuals')).length, 0);
  await page.locator('a[href="#image-visual-library"]').first().click();
  const cards = page.locator('#image-visual-list button[data-id]');
  const title = 'Écusson ' + width;
  const localMark = width === 390 ? blue : mark;
  await set('visual-file', file('first.png', localMark));
  await visible('visual-draft');
  await page.fill('#image-visual-name', title);
  await page.fill('#image-visual-aliases', 'Étang ' + width + ', club');
  await page.selectOption('#image-visual-category', 'logo');
  await click('visual-save'); await saved(1);
  await cards.first().waitFor(); await fit(page);
  await page.fill('#image-visual-search', 'etang ' + width);
  await page.waitForFunction(name => {
    const cards = document.querySelectorAll('#image-visual-list button[data-id]');
    return cards.length === 1 && cards[0].textContent.includes(name);
  }, title);
  await cards.first().click();
  await click('visual-background'); await visible('text-workspace');
  const single = await save();
  assert.equal(single.source.sha256, sha(localMark));
  // The local photo is a new base, and never goes to the library.
  await set('layer-source', file('base.png', background));
  await page.waitForFunction(() => document.getElementById('image-text-canvas').width === 320);
  await click('visual-layer'); await visible('layer-options');
  await page.click('[data-anchor="4"]'); await click('layer-native');
  const project = await save();
  assert.equal(project.source.sha256, sha(background));
  assert.equal(project.layers[0].source.sha256, sha(localMark));
  assert.equal(project.layers[0].name, title);
  const flattened = PNG.sync.read(await download(page, 'png'));
  const raw = PNG.sync.read(background), icon = PNG.sync.read(localMark);
  const x0 = Math.round(project.layers[0].x * raw.width - icon.width / 2);
  const y0 = Math.round(project.layers[0].y * raw.height - icon.height / 2);
  for (let y = 0; y < raw.height; y++) for (let x = 0; x < raw.width; x++) {
    const i = 4 * (y * raw.width + x);
    const inside = x >= x0 && y >= y0 && x < x0 + icon.width && y < y0 + icon.height;
    const j = 4 * ((y - y0) * icon.width + (x - x0));
    const alpha = inside ? icon.data[j + 3] / 255 : 0;
    for (let k = 0; k < 3; k++) {
      const expected = alpha ? Math.round(icon.data[j + k] * alpha + raw.data[i + k] * (1 - alpha)) : raw.data[i + k];
      if (Math.abs(flattened.data[i + k] - expected) > (alpha > 0 && alpha < 1 ? 2 : 0))
        assert.fail('Unexpected pixel at ' + [x, y, k, expected, flattened.data[i + k]].join(','));
    }
  }
  const b = await page.locator('#image-text-canvas').boundingBox();
  await page.locator('#image-text-canvas').scrollIntoViewIfNeeded();
  const pos = await page.locator('#image-text-canvas').boundingBox();
  await page.mouse.move(pos.x + b.width / 2, pos.y + b.height / 2);
  await page.mouse.down(); await page.mouse.move(pos.x + b.width * .7, pos.y + b.height * .3, { steps: 5 }); await page.mouse.up();
  assert.ok((await save()).layers[0].x > .65);
  await click('layer-undo'); assert.deepEqual((await save()).layers, project.layers);
  await click('layer-redo'); assert.ok((await save()).layers[0].x > .65);
  await click('layer-lock');
  assert.ok(await page.isDisabled('#image-layer-remove'));
  await click('layer-lock');
  await set('layer-files', [file('second.png', mark), file('third.png', blue)]);
  await page.locator('#image-layer-count').filter({ hasText: '3 /' }).waitFor();
  await click('layer-back');
  await page.locator('#image-layer-angle').press('ArrowRight');
  await click('layer-show');
  const layered = await save();
  assert.equal(layered.layers[1].name, 'third.png');
  assert.equal(layered.layers[1].visible, false);
  assert.equal(layered.layers[1].rotation, 1);
  const svg = (await download(page, 'svg')).toString();
  assert.equal((svg.match(/<image\b/g) || []).length, 3, 'Only the base and two visible layers in SVG');
  await click('layer-plain'); assert.ok(await page.isDisabled('#image-text-png')); await click('layer-plain');
  await fit(page);
  if (out) await page.locator('#image-text-editor').screenshot({ path: path.join(out, 'layers-' + width + '.png') });
  await click('text-add'); await page.fill('#image-text-content', 'Été à Québec');
  const finished = await save();
  assert.equal(finished.labels[0].text, 'Été à Québec'); assert.equal(finished.layers.length, 3);
  const finalPng = await download(page, 'png');
  await page.selectOption('#image-layer-select', finished.layers[0].id);
  await page.selectOption('#image-layer-select', '');
  assert.equal(await page.inputValue('#image-text-content'), 'Été à Québec');
  await set('layer-files', [file('even.png', png(64, 16, () => [7, 0, 20, 255]))]);
  await page.locator('#image-layer-count').filter({ hasText: '4 /' }).waitFor();
  await set('layer-replace', file('odd.png', png(64, 15, () => [7, 0, 20, 255])));
  await page.locator('#image-layer-dimensions').filter({ hasText: '64 × 15' }).waitFor();
  const replaced = (await save()).layers.at(-1);
  assert.equal(replaced.name, 'odd.png');
  const edge = replaced.y * 240 - 15 / 2;
  assert.ok(Math.abs(Math.round(edge) - edge) < 1e-8, 'Native-size image lands on integer pixel edges');
  await click('layer-undo'); await click('layer-undo');
  assert.deepEqual(await save(), finished);
  await set('layer-files', Array.from({ length: 6 }, (_, i) => file('over-' + i + '.png', mark)));
  await visible('text-error');
  assert.deepEqual(await save(), finished, 'An oversized selection must not partially replace the project');
  await click('visual-replace');
  await page.fill('#image-visual-name', 'Updated ' + width);
  const replacement = png(70, 45, () => [width % 256, 133, 4, 255]);
  await set('visual-file', file('replacement.png', replacement));
  await page.waitForFunction(() => document.querySelector('#image-visual-info').textContent.includes('70'));
  await click('visual-save'); await saved(2);
  if (out) await page.locator('#image-visual-library').screenshot({ path: path.join(out, 'library-' + width + '.png') });
  page.once('dialog', d => d.accept());
  await click('visual-archive'); await saved(3);
  await page.check('#image-visual-archived'); await cards.first().waitFor();
  await cards.first().click();
  page.once('dialog', d => d.accept()); await click('visual-archive'); await saved(4);
  assert.deepEqual(await save(), finished);
  await open(); await click('text-open');
  const before = requests.length;
  const reopen = data => set('text-file', file('project.json', Buffer.from(JSON.stringify(data)), 'application/json'));
  await reopen(finished); await visible('layer-options');
  assert.ok((await download(page, 'png')).equals(finalPng));
  const tampered = structuredClone(finished); tampered.layers[1].source.sha256 = '0'.repeat(64);
  await reopen(tampered); await visible('text-error');
  assert.deepEqual(await save(), finished);
  assert.ok(!requests.slice(before).some(([, p]) => p.includes('/visuals')), 'Offline import must not fetch the library');
  await open();
  await page.locator('#image-gallery button').first().click();
  await page.locator('a[href="#image-visual-library"]').first().click();
  await cards.filter({ hasText: 'Updated ' + width }).click();
  await click('visual-layer'); await visible('layer-options');
  const onArchive = await save();
  assert.equal(onArchive.source.operationId, operation.id);
  assert.equal(onArchive.layers[0].source.sha256, sha(replacement));
  // Exercise a much smaller rotated placement after first drawing at native
  // size. Reopening starts directly at the final scale with a cold decoder.
  await open(); await click('text-open');
  await set('layer-source', file('paper.png', png(1024, 1024, () => [65, 95, 110, 255])));
  await visible('text-workspace');
  const large = png(625, 612, (x, y) => [180, 225, 82, (x + y * 2) % 37 < 18 ? 255 : 0]);
  await set('layer-files', file('stripes.png', large));
  await visible('layer-options');
  await click('layer-native'); await page.click('[data-anchor="8"]');
  await download(page, 'png');
  await page.fill('#image-layer-scale', '10');
  await page.fill('#image-layer-angle', '-12');
  const canvas = page.locator('#image-text-canvas');
  const rect = await canvas.boundingBox();
  await canvas.click({ position: { x: rect.width * .77, y: rect.height * .66 } });
  const scaled = await save();
  assert.equal(scaled.layers[0].rotation, -12);
  assert.equal(scaled.layers[0].width, .1);
  const firstExport = PNG.sync.read(await download(page, 'png'));
  const reference = await page.evaluate(async layer => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1024;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = 'rgb(65,95,110)';
    ctx.fillRect(0, 0, 1024, 1024);
    const image = new Image();
    image.src = layer.source.dataUrl;
    await image.decode();
    const original = await createImageBitmap(image);
    ctx.translate(layer.x * 1024, layer.y * 1024);
    ctx.rotate(layer.rotation * Math.PI / 180);
    const w = layer.width * 1024, h = w * original.height / original.width;
    ctx.drawImage(original, -w / 2, -h / 2, w, h);
    original.close();
    return canvas.toDataURL().split(',')[1];
  }, scaled.layers[0]);
  assert(firstExport.data.equals(PNG.sync.read(Buffer.from(reference, 'base64')).data), 'Export uses full resolution');
  await open(); await click('text-open');
  await reopen(scaled); await visible('layer-options');
  const nextExport = PNG.sync.read(await download(page, 'png'));
  assert(firstExport.data.equals(nextExport.data), 'Rotated downscaled pixels must survive reopening');
  assert.ok(requests.every(([method, p]) => method === 'GET' || p.startsWith('/api/images/visuals')), 'No generation or inspection');
  assert.deepEqual(errors, []);
  console.log(width + 'px: original, search, composition, transparency, placement, exports, archive, restore and reopen passed.');
}

async function run() {
  if (out) fs.mkdirSync(out, { recursive: true });
  const mongo = await MongoMemoryServer.create({ instance: { ip: '127.0.0.1', dbName: 'atelierImages' } });
  let server, browser;
  try {
    await mongoose.connect(mongo.getUri());
    const app = express();
    app.set('view engine', 'ejs'); app.set('views', path.join(core, 'views'));
    app.locals.buildProductNavigation = require('../../../shared/productNavigation').buildProductNavigation;
    require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, path.join(core, 'node_modules'));
    app.use(express.static(path.join(core, 'public')));
    require('../../src/middleware/productRequestParsers')(app, express);
    app.use('/api/images', (req, res, next) => {
      if (req.path === '/visuals' || req.path.startsWith('/visuals/')) return next();
      if (req.method !== 'GET') return res.sendStatus(405);
      const profile = { id: operation.profile, label: 'Synthetic', steps: 4, maxPixels: 1048576 };
      if (req.path === '/status') return res.json({ ok: true, configured: true, defaultProfile: profile.id, profiles: [profile] });
      if (req.path === '/workshop') return res.json({ ok: true, profiles: [profile] });
      if (req.path === '/operations') return res.json({ ok: true, operations: [operation] });
      if (req.path === '/operations/' + operation.id + '/image') return res.type('png').send(background);
      if (req.path === '/operations/' + operation.id + '/details') return res.json({ ok: true, details: { recipe: profile, request: {} } });
      if (req.path === '/operations/' + operation.id) return res.json({ ok: true, operation });
      return res.json({ ok: true, available: false, sessions: [], resources: [] });
    });
    require('../../routes/local-images').mount(app);
    server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
    browser = await chromium.launch({ args: ['--disable-gpu'] });
    for (const width of [1440, 390]) {
      const page = await browser.newPage({ viewport: { width, height: 960 } });
      try { await exercise(page, 'http://127.0.0.1:' + server.address().port, width); }
      catch (err) {
        if (out) await page.screenshot({ path: path.join(out, 'failure-' + width + '.png') });
        throw err;
      } finally { await page.close(); }
    }
  } finally {
    await browser?.close(); server?.close();
    await mongoose.disconnect(); await mongo.stop();
  }
}
run().catch(err => { console.error(err); process.exitCode = 1; });
