'use strict';
// Browser-only lettering acceptance. The only POST ends at the synthetic response below.
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs'), path = require('node:path');
const express = require('express');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const core = path.resolve(__dirname, '../..');
const title = 'Été à Québec — 14 h 30', finalText = title + '\nEntrée libre';
const width = 1024, height = 576;
const image = PNG.sync.write({ width, height, data: Buffer.alloc(width * height * 4, 255) });
const id = randomUUID(), profile = { id: 'quick', label: 'Synthetic', steps: 4, maxPixels: 1048576 };
const operation = { id, profile: profile.id, createdAt: '2026-01-01', updatedAt: '2026-01-01', state: 'completed', runtimeRestored: true,
  artifact: { width, height, sha256: createHash('sha256').update(image).digest('hex'), url: '/api/images/operations/' + id + '/image' } };
const submissions = [];
async function download(page, extension) {
  const pending = page.waitForEvent('download');
  await page.locator('#image-text-' + extension).click();
  const file = await pending;
  return fs.readFileSync(await file.path());
}

async function run() {
  const app = express();
  app.set('view engine', 'ejs'); app.set('views', path.join(core, 'views'));
  app.locals.buildProductNavigation = require('../../../shared/productNavigation').buildProductNavigation;
  require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, path.join(core, 'node_modules'));
  app.use(express.static(path.join(core, 'public')));
  app.use(express.json());
  app.use('/api/images', (req, res) => {
    if (req.method === 'POST') {
      submissions.push(req.body);
      assert.equal(req.path, '/operations');
      return res.status(202).json({ ok: true, operation });
    }
    if (req.path === '/status') return res.json({ ok: true, configured: true, defaultProfile: profile.id, profiles: [profile] });
    if (req.path === '/workshop') return res.json({ ok: true, profiles: [profile] });
    if (req.path === '/operations') return res.json({ ok: true, operations: [] });
    if (req.path === '/operations/' + id + '/image') return res.type('png').send(image);
    if (req.path === '/operations/' + id + '/details') return res.json({ ok: true, details: { recipe: profile, request: submissions[0] } });
    return res.json({ ok: true, available: false, sessions: [], resources: [] });
  });
  require('../../routes/local-images').mount(app);
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    browser = await chromium.launch();
    const page = await browser.newPage({ locale: 'fr-CA', viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto('http://127.0.0.1:' + server.address().port + '/images');
    await page.locator('.image-starters > summary').click();
    await page.locator('#image-size').selectOption('1024,576');
    await page.locator('#image-starter').selectOption('french-invitation');
    assert.equal(await page.locator('#image-text-enabled').isChecked(), false);
    await page.locator('#image-starter-apply').click();
    const label = page.locator('#image-text-policy-labels textarea').first();
    assert.equal(await page.locator('#image-text-strategy').inputValue(), 'two-pass');
    assert.equal(await label.inputValue(), title);
    await label.fill(finalText);
    await page.locator('#image-text-enabled').uncheck();
    await page.locator('#image-starter-apply').click();
    assert.equal(await label.inputValue(), finalText, 'even disabled lettering survives applying the starter');
    assert.equal(await page.locator('#image-size').inputValue(), '1024,576');
    const visual = await page.locator('#image-render-prompt').textContent();
    assert.match(visual, /bande horizontale/);
    assert.doesNotMatch(visual, /14 h 30|Entrée libre|Au centre de la bande/);
    assert.equal(submissions.length, 0);
    await page.locator('#image-create').click();
    await page.locator('#image-text-next').waitFor();
    await page.locator('#image-text-editor > summary').click();
    await page.locator('#image-text-reject').click();
    assert.equal(await page.locator('#image-text-planned').isVisible(), false);
    await page.locator('#image-text-reject').click();
    await page.locator('#image-text-planned').click();
    await page.locator('#image-text-content').waitFor();
    assert.equal(await page.locator('#image-text-content').inputValue(), finalText);
    assert.equal(await page.locator('#image-text-proof').isVisible(), true);
    await page.locator('#image-text-x').fill('96');
    assert.match(await page.locator('#image-text-warnings').textContent(), /clipped/);
    await page.locator('#image-text-x').fill('50');
    assert.doesNotMatch(await page.locator('#image-text-warnings').textContent(), /clipped/);
    const json = await download(page, 'json');
    const saved = JSON.parse(json);
    assert.equal(saved.labels[0].text, finalText);
    await page.locator('#image-text-file').setInputFiles({ name: 'invitation.json', mimeType: 'application/json', buffer: json });
    await page.waitForFunction(() => document.querySelector('#image-text-status').textContent.includes('Reopened project'));
    assert.deepEqual(JSON.parse(await download(page, 'json')), saved);
    const svg = (await download(page, 'svg')).toString('utf8');
    const png = await download(page, 'png');
    const lines = [...svg.matchAll(/<tspan x="([^"]+)" y="([^"]+)">([^<]+)<\/tspan>/g)];
    assert.deepEqual(lines.map(match => match[3]), finalText.split('\n'));
    assert.ok(lines.every(match => Number(match[1]) === width / 2));
    // Compare the bounds of the actual dark lettering after both exported files are decoded.
    const bounds = await page.evaluate(async urls => Promise.all(urls.map(async url => {
      const image = new Image(); image.src = url; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0);
      const data = ctx.getImageData(0, 0, image.width, image.height).data;
      const box = [image.width, image.height, 0, 0];
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] > 80 || data[i + 3] < 250) continue;
        const x = i / 4 % image.width, y = Math.floor(i / 4 / image.width);
        box[0] = Math.min(x, box[0]); box[1] = Math.min(y, box[1]);
        box[2] = Math.max(x, box[2]); box[3] = Math.max(y, box[3]);
      }
      return box;
    })), ['data:image/png;base64,' + png.toString('base64'), 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg)]);
    const [left, top, right, bottom] = bounds[0];
    assert.ok(right - left > 300 && Math.abs((left + right) / 2 - width / 2) < 10);
    assert.ok(top < Number(lines[0][2]) && bottom >= Number(lines[1][2]) - 5);
    assert.ok(bounds[0].every((coordinate, i) => Math.abs(bounds[1][i] - coordinate) <= 3));
    assert.equal(submissions.length, 1);
    assert.deepEqual(errors, []);
    for (const w of [320, 390, 1440]) {
      await page.setViewportSize({ width: w, height: 844 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'overflow at ' + w);
    }
    console.log('French invitation passed. PNG/SVG lettering bounds', JSON.stringify(bounds), 'one synthetic submission.');
  } finally {
    await browser?.close();
    server.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
