'use strict';

// Isolated CPU checks. All conversation, image, page and voice data are fake.
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const path = require('node:path'), fs = require('node:fs'), assert = require('node:assert/strict');
const { example } = require('./fixtures/contentExample.cjs');
const { journey } = require('./fixtures/contentJourney.cjs');
const { study, compareOverview } = require('./fixtures/contentStudy.cjs');
const dir = path.resolve(__dirname, '../../surfaces/household/public');
const core = path.resolve(__dirname, '../..');
const out = process.env.CONTENT_VIEW_OUTPUT || fs.mkdtempSync('/tmp/nestor-content-');
fs.mkdirSync(out, { recursive: true });
const relative = path.relative(path.dirname(core), fs.realpathSync(out));
assert.ok(relative.startsWith('..' + path.sep), 'Keep browser evidence outside the checkout');
let server, browser;
(async () => {
  const app = express();
  app.locals.agentxProfile = 'full';
  require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, path.dirname(path.dirname(require.resolve('express/package.json'))));
  app.get(['/panel', '/dad'], require('../../src/ui/productShell').householdPage(app, path.join(dir, 'index.html')));
  app.use('/assets/household', express.static(dir));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  for (const [pkg, file] of [['marked', 'marked.umd.js'], ['dompurify', 'purify.min.js']])
    app.get('/vendor/' + pkg + '/:version/' + file, (_, res) => res.sendFile(path.join(path.dirname(require.resolve(pkg)), file)));
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true, ...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
  const report = { browser: browser.version(), synthetic: true, liveModelCalls: 0, cases: [] };
  for (const family of [false, true]) {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 3840, height: family ? 2160 : 1600 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const capture = (label, page) => page.screenshot({ path: path.join(out, label + '.png') });
    const voice = process.env.VOICE_LAYOUT_STUDY === '1' ? require('./fixtures/voiceStudy.cjs').studyVoice : null;
    const measure = process.env.CONTENT_LAYOUT_STUDY === '1' ? study : null;
    report.cases.push(await journey({ context, origin, family, sample: example(family, { plain: !!voice && !family, voice: !!voice }), capture, voice, measure, compare: measure && compareOverview }));
    await context.close();
  }
  const file = path.join(out, 'report.json');
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ file, browser: report.browser, cases: report.cases.length, decision: report.cases[0].study?.decision }));
})().catch(e => { console.error(e.stack); process.exitCode = 1; })
  .finally(async () => { await browser?.close(); if (server) server.close(); });
