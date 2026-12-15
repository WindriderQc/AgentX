'use strict';

// Run with Node and Playwright on NODE_PATH. This exercises the mounted Lab router
// with disposable local archives, no database, live Core services or model calls.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { PNG } = require('pngjs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE_PATH || 'playwright');
const { createRouter } = require('../../routes/image-lab');

const base = '/images/labo/';
const media = base + 'lab-resources/';
const injection = '<img src=x onerror=alert(1)>';
const sample = { title: 'Ochre', src: media + 'warm.png', original: media + 'warm.png',
  seed: 0, seconds: 1.25, model: 'Synthetic', receipt: media + 'receipt.json', width: 320, height: 192,
  note: 'First trial', sha256: 'b'.repeat(64), graph: media + 'graph.json' };
const snapshot = { publishedAtUtc: '2024-01-01T12:00:00Z', groups: [
  { id: 'colour', title: 'Colour study', brief: 'Explore a muted palette.', defaultPair: [0, 2],
    items: [sample, { title: injection, src: 'https://example.invalid/external.png', original: media + '%2e%2e/bad.png',
      receipt: 'javascript:alert(1)' }, { title: 'Sage', src: media + 'missing.png', original: media + 'cool.png' }],
    reference: { ...sample, title: 'Borrowed title' } },
  { id: 'solo', title: 'Single trial', items: [{ title: 'Absent', src: media + 'missing.png' }], defaultPair: [0, 0] },
  { id: 'empty', title: injection, items: [null], evidence: base + '../unsafe.json' }
] };

async function run() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-lab-browser-'));
  const write = (filename, value) => {
    const file = path.join(dir, filename);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.isBuffer(value) ? value : JSON.stringify(value));
  };
  let server, browser;
  const unexpected = [];
  try {
    write('api/lab.json', snapshot);
    for (const [name, colour] of [['warm', 'd89354ff'], ['cool', '649c93ff']]) {
      const png = new PNG({ width: 320, height: 192 });
      png.data.fill(Buffer.from(colour, 'hex'));
      write('lab-resources/' + name + '.png', PNG.sync.write(png));
    }
    for (const id of ['scenes', 'edit', 'finish16']) {
      const trial = { id: 'trial', title: 'Synthetic recipe', steps: 10 };
      write('lab-resources/ready/recipes/' + id + '.json', { id, schemaVersion: 1,
        records: id === 'finish16' ? [] : [trial], maxRuns: id === 'finish16' ? [{ ...trial, role: 'native' }] : [] });
    }
    const app = express();
    app.use('/images/labo', createRouter({ data: () => dir, lots: () => null, sources: () => ({
      hosts: () => [{ name: 'Desk', url: 'local' }], gpus: async () => new Map(),
      listActive: async () => ({ maintenance: true, workloads: [], inferences: [] })
    }) }));
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
    for (const width of [1440, 360]) {
      const mobile = width === 360;
      const page = await browser.newPage({ locale: mobile ? 'fr-CA' : 'en-CA', colorScheme: mobile ? 'dark' : 'light',
        viewport: { width, height: 900 } });
      page.setDefaultTimeout(5000);
      page.on('pageerror', error => unexpected.push(error.message));
      page.on('dialog', dialog => { unexpected.push(dialog.message()); dialog.dismiss(); });
      await page.route('**/*', route => {
        const request = route.request();
        if (request.method() === 'GET' && request.url().startsWith(origin + '/images/labo')) return route.continue();
        unexpected.push(request.method() + ' ' + request.url());
        return route.abort();
      });
      const ready = () => page.waitForSelector('#reload:enabled');
      await page.goto(origin + '/images/labo');
      await ready();
      assert.equal(page.url(), origin + base);
      assert.match(await page.textContent('#summary'), /3 · .* 4$/);
      assert.match(await page.textContent('#snapshot'), /2024/);
      assert.match(await page.textContent('#occupancy'), mobile ? /occupé ou bloqué/ : /busy or blocked/);
      assert.deepEqual(await page.locator('#pair h3').allTextContents(), ['Ochre', 'Sage']);
      await page.waitForFunction(() => [...document.querySelectorAll('#pair img')].every(img => img.naturalWidth === 320));
      assert.equal(await page.locator('#pair img').count(), 2);
      assert.equal(await page.locator('#pair img').last().getAttribute('src'), media + 'cool.png');
      assert.equal(await page.locator('#catalogues li').count(), 3);
      assert.match(await page.locator('#catalogues li').first().textContent(), mobile ? /10 étapes/ : /10 steps/);
      const first = page.locator('#pair article').first();
      assert.match(await first.locator('.facts').textContent(), mobile ? /Graine 0/ : /Seed 0/);
      assert.deepEqual(await first.locator('.links a').evaluateAll(links => links.map(link => link.getAttribute('href'))),
        [media + 'warm.png', media + 'receipt.json', media + 'graph.json']);
      if (process.env.IMAGE_LAB_SCREENSHOTS) {
        await page.screenshot({ path: path.join(process.env.IMAGE_LAB_SCREENSHOTS, 'lab-' + width + '.png'), fullPage: true });
      }
      await first.locator('summary').click();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await first.locator('select').selectOption('2');
      assert.deepEqual(await page.locator('#pair h3').allTextContents(), ['Sage', 'Ochre']);
      await first.locator('select').selectOption('3');
      assert.equal(await first.locator('h3').textContent(), mobile ? 'Image de départ' : 'Starting image');
      assert.equal(await first.locator('.facts').textContent(), '');
      assert.equal(await first.locator('.note').textContent(), '');
      assert.equal(await first.locator('.links a').count(), 1);
      await first.locator('select').selectOption('1');
      assert.equal(await first.locator('h3').textContent(), injection);
      assert.equal(await first.locator('img, a').count(), 0);
      await page.click('#next');
      await page.waitForSelector('#pair .picture p');
      assert.equal(await page.locator('#pair article').count(), 1);
      assert.equal(await first.locator('select').isDisabled(), true);
      await page.click('#next');
      assert.equal(await page.textContent('#group-title'), injection);
      assert.equal(await page.locator('#pair article, #evidence a, #group-title img').count(), 0);
      assert.equal(await page.isDisabled('#next'), true);
      await page.click('#previous');
      await page.click('#reload');
      await ready();
      assert.equal(await page.textContent('#group-title'), 'Single trial');
      if (mobile) {
        fs.unlinkSync(path.join(dir, 'lab-resources/ready/recipes/edit.json'));
        write('api/lab.json', { groups: [] });
        await page.click('#reload');
        await ready();
        assert.match(await page.textContent('#summary'), /Aucun groupe/);
        assert.equal(await page.isVisible('#comparisons'), false);
        assert.match(await page.textContent('#catalogues'), /Retouches · Indisponible/);
        assert.equal(await page.locator('#catalogues li').count(), 2);
        fs.unlinkSync(path.join(dir, 'api/lab.json'));
        await page.click('#reload');
        await ready();
        assert.match(await page.textContent('#summary'), /Lecture des comparaisons impossible/);
        assert.match(await page.textContent('#occupancy'), /indisponible/);
        assert.equal(await page.locator('#catalogues li').count(), 2);
      }
      await page.close();
    }
    assert.deepEqual(unexpected, []);
    console.log('Image Lab passed in Chromium at 1440px and 360px, English and French, GET only.');
  } finally {
    await browser?.close();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
