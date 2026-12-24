'use strict';
// CPU only. Read from the opt-in private catalog, serve the actual template,
// block everything outside this fixture and exercise the page without JS.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const express = require('express');
const { registerExperimentReview } = require('../../surfaces/household/experiment-review');
const { registerScreenServices } = require('../../surfaces/household/screen-services');
const { controlResult, resultText } = require('../../../shared/experimentResult');

async function check(page, mode) {
  assert.equal(await page.locator('body').getAttribute('data-layout'), mode);
  assert.equal(await page.locator('h1').innerText(), 'Variante rejetée');
  assert.match(await page.locator('.lead strong').innerText(), /preuve critique du cas B/);
  assert.equal(await page.locator('nav [aria-current=page]').count(), 1);
  if (mode === 'text') {
    assert.equal(await page.locator('pre').textContent(), resultText(controlResult()));
  } else {
    const order = await page.locator('section').evaluateAll(nodes => nodes.map(n => n.className));
    assert.deepEqual(order, mode === 'evidence' ? ['cas', 'verdict', 'scores'] : ['scores', 'cas', 'verdict']);
    assert.equal(await page.locator('meter').count(), mode === 'table' ? 0 : 6);
    assert.equal(await page.locator('tr.loss').locator('td').last().textContent(), 'Perte critique');
  }
  const geometry = await page.locator('html').evaluate(root => ({
    width: innerWidth, overflow: root.scrollWidth - root.clientWidth,
    controls: Array.from(root.querySelectorAll('nav a')).every(link => link.getBoundingClientRect().height >= 44),
    lead: root.querySelector('.lead').getBoundingClientRect().bottom,
    loss: root.querySelector('tr.loss')?.getBoundingClientRect().bottom || 0,
    bottom: root.querySelector('main').getBoundingClientRect().bottom, height: innerHeight
  }));
  assert.equal(geometry.overflow, 0, JSON.stringify(geometry));
  assert.ok(geometry.controls && geometry.lead <= geometry.height, JSON.stringify(geometry));
  if (geometry.width >= 1241) {
    assert.ok(geometry.loss <= geometry.height, JSON.stringify(geometry));
    assert.ok(geometry.bottom <= geometry.height, JSON.stringify(geometry));
  }
  return geometry;
}

async function run() {
  const app = express();
  app.locals.agentxProfile = 'full';
  const output = fs.mkdtempSync(path.join(os.tmpdir(), 'agentx-review-'));
  app.use((_req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; script-src 'none'; frame-ancestors 'none'");
    res.set('X-Frame-Options', 'DENY');
    next();
  });
  const screenPages = registerScreenServices({ app, router: express.Router(), env: { AGENTX_EXPERIMENT_REVIEW: 'true' } });
  registerExperimentReview({ app, screenPages });
  app.use('/assets/household', express.static(path.resolve(__dirname, '../../surfaces/household/public')));
  const dest = screenPages.parse('experiment-review');
  const target = screenPages.url(dest);
  app.get('/frame', (_req, res) => res.type('html').send('<iframe width="1460" height="780" src="' + target + '"></iframe>'));
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({ javaScriptEnabled: false, serviceWorkers: 'block' });
    const unexpected = [], rows = [];
    await context.route('**/*', route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === origin && request.method() === 'GET' &&
        ['/frame', '/dad/experiments', '/assets/household/experiment-review.css'].includes(url.pathname)) return route.continue();
      unexpected.push(url.pathname);
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    for (const [width, height] of [[1920,1080], [2560,1080], [3840,1600], [1440,900], [1262,780], [390,844]]) {
      await page.setViewportSize({ width, height });
      await page.goto(origin + screenPages.url(dest, { screen: false }));
      for (const mode of ['table', 'overview', 'evidence', 'text']) {
        if (mode !== 'table') {
          const link = page.locator('nav a[href*="layout=' + mode + '"]');
          await link.focus();
          await link.press('Enter');
          await page.locator('body[data-layout="' + mode + '"]').waitFor();
        }
        rows.push({ mode, ...await check(page, mode) });
        if (width === 1920 || mode === 'overview') await page.screenshot({ path: path.join(output, mode + '-' + width + '.png'), fullPage: true });
      }
    }
    await page.setViewportSize({ width: 1920, height: 1080 });
    await page.goto(origin + '/frame');
    const frame = page.frameLocator('iframe');
    await check(frame, 'table');
    await frame.getByText('Cas en premier').click();
    await frame.locator('body[data-layout=evidence]').waitFor();
    rows.push({ mode: 'frame', ...await check(frame, 'evidence') });
    assert.equal(await frame.locator('a[href="/dad"]').count(), 0);
    assert.deepEqual(unexpected, []);
    fs.writeFileSync(path.join(output, 'measurements.json'), JSON.stringify(rows, null, 2));
    console.log({ output, passed: rows.length, unexpected });
  } finally {
    await browser?.close();
    server.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
