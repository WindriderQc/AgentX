'use strict';

// Real personal turn handler and presentation board. No model, private session,
// external navigation or domain data. The dedicated 3D journeys exercise the
// contents of the two GraphysX frames separately.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { createScreenServices } = require('../../surfaces/household/screen-services');
const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://hermes.invalid',
  HOUSEHOLD_HERMES_TOKEN: 'synthetic' };
const screenPages = createScreenServices({ env: {}, services: [
  { id: 'iss', label: 'Station spatiale', href: 'https://scene.invalid/iss#observer', mode: 'frame' }
] });
const cases = [
  ['Fais-moi visiter l’écosystème.', 'ecosystem', 'overview,services,network,memory,summary'],
  ['Peux-tu me faire visiter DiskX ?', 'diskx', 'overview,duplicates,pairs,summary'],
  ['Fais-moi visiter ISS Tracker.', 'iss'],
  ['Fais-moi visiter la page Analytics.', 'analytics'],
  ['Présente-moi l’écosystème sans écran.', null]
];
const scripts = ['public/js/screen-pages.js', 'surfaces/household/public/presentation-observation.js',
  'surfaces/household/public/page-presentation.js', 'public/js/markdown-links.js', 'surfaces/household/public/display-board.js'];

(async () => {
  const browser = await chromium.launch({ headless: true, ...(process.env.AGENTX_BROWSER_EXECUTABLE
    && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
  const checks = [], errors = [];
  try {
    for (const [text, target, play] of cases) {
      const page = await browser.newPage({ viewport: { width: 1190, height: 920 } });
      page.on('pageerror', error => errors.push(error.message));
      await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: route.request().isNavigationRequest()
        && route.request().frame() === page.mainFrame()
        ? '<main id="app"><div class="conversation-layout"><section id="text"></section><section id="visual"></section></div></main>'
        : '<title>Fixture</title>' }));
      await page.goto('https://core.invalid/');
      for (const file of scripts) await page.addScriptTag({ path: path.resolve(__dirname, '../..', file) });
      await page.evaluate(entries => {
        AgentXScreenPages.configure(entries);
        window.board = DisplayBoard.createScreen({ text: document.getElementById('text'), visual: document.getElementById('visual') },
          { space: 'personal', secrets: false });
      }, screenPages.entries);
      const trace = [], shown = [];
      const h = harness({ packId: 'personal_operator', backend: 'hermes', screenPages, conversationEnv: env,
        hermesClient: async request => {
          assert.notEqual(target, 'ecosystem');
          assert.equal(request.text, text);
          await new Promise(resolve => setImmediate(resolve));
          await Promise.all(shown);
          const frames = page.locator('iframe');
          assert.equal(await frames.count(), target ? 1 : 0);
          if (target) {
            const url = new URL(await frames.first().getAttribute('src'), page.url());
            assert.equal(url.pathname, new URL(screenPages.PAGES[target].href, page.url()).pathname);
            if (play) assert.equal(url.searchParams.get('play'), play);
            if (target === 'iss') assert.equal(url.href, screenPages.PAGES.iss.href);
          }
          const answer = 'On commence ici. <show kind="page">pipeline</show>';
          request.onDelta(answer);
          return { text: answer, metadata: {}, tools: { status: 'observed', receipts: [] } };
        } });
      const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
        write(line) {
          const event = JSON.parse(line);
          trace.push(event.type);
          if (event.type === 'show') shown.push(page.evaluate(block => { board.add(block); }, event.block));
        }, end() { this.writableEnded = true; } };
      await h.handle({ params: { sessionId: h.session.sessionId }, body: { text, channel: 'voice', stream: true } }, res, 'private');
      await Promise.all(shown);
      assert.equal(res.failure, undefined);
      if (target === 'ecosystem') {
        assert.deepEqual(trace, ['show', 'done']);
        assert.equal(h.turns[0].inputText, text);
        const frame = page.locator('iframe');
        assert.equal(await frame.count(), 1);
        const url = new URL(await frame.getAttribute('src'), page.url());
        assert.equal(url.pathname, new URL(screenPages.PAGES[target].href, page.url()).pathname);
        assert.equal(url.searchParams.get('app'), target);
        assert.equal(url.searchParams.get('play'), play);
      } else {
        assert.ok(trace.includes('done') && trace.includes('delta'), trace.join(','));
        assert.equal(shown.length, target ? 1 : 0);
        if (target) assert.ok(trace.indexOf('show') < trace.indexOf('delta'));
        assert.equal(h.turns[0].replyText, 'On commence ici.');
      }
      checks.push(target || 'voice only');
      await page.close();
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, browser: browser.version(), checks, nativeModelCalls: 0, simulatedFrames: true }));
  } finally { await browser.close(); }
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
