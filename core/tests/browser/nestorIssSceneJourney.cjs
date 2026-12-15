'use strict';

// The production /dad and /panel pages submit real HTTP turns. The inference
// boundary and the station website are isolated fixtures, with no live sources.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const { createScreenServices } = require('../../surfaces/household/screen-services');
const display = require('../../surfaces/household/family-display-tool');

const core = path.resolve(__dirname, '../..');
const assets = path.join(core, 'surfaces/household/public');
const stationService = { id: 'iss', label: 'Station 3D', mode: 'frame', family: true, href: '/station' };
// An implicit view request reaches the model even on a Family turn.
const request = "J’aimerais explorer en 3D le laboratoire habité qui tourne autour de la Terre.";
const keep = "Ne montre pas la station spatiale. Garde cet écran tel quel.";

async function runView({ service, mount, readScene, modelReply, open, leave, reopen }) {
  const target = new URL(service.href, 'http://fixture.invalid');
  const app = express(), runs = new Map(), errors = [];
  const catalog = createScreenServices({ env: {}, services: [service] });
  const personas = generatedPersonas().map(p => snapshot({ ...p, _id: 'fixture', version: 1 }));
  const json = (res, data) => res.json({ data });
  let origin;
  app.use(express.json());
  app.post('/fixture/chat', async (req, res) => {
    assert.equal(req.body.stream, true);
    const reply = await modelReply(req.body);
    const message = typeof reply === 'string' ? { content: reply } : reply.message;
    res.type('application/x-ndjson').end(JSON.stringify({ message, done: false }) + '\n'
      + JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop' }) + '\n');
  });
  let loads = 0;
  app.get(target.pathname, (_req, _res, next) => { loads++; next(); });
  mount(app, target.pathname);
  app.use('/assets/household', express.static(assets));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/vendor', express.static(path.join(core, 'public/vendor')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get(['/dad', '/panel'], (_req, res) => res.type('html').send(fs.readFileSync(path.join(assets, 'index.html'), 'utf8')
    .replace('<!-- product-navigation -->', '<nav><span id="runtimePill"></span></nav>')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/api/voice-personas/catalog', (_req, res) => json(res, { personas, runtime: { defaultBackend: 'agentx', openclawConfigured: false } }));
  app.get('/api/voice-personas/:space/screen-pages', (req, res) => json(res,
    { destinations: (req.params.space === 'family' ? catalog.family : catalog).entries }));
  app.post('/api/voice-personas/:space/sessions', (req, res) => {
    const family = req.params.space === 'family';
    assert.equal(req.body.backend, 'agentx');
    const run = harness({ packId: family ? 'kidx_nestor' : 'personal_operator', backend: 'agentx',
      screenPages: catalog, validClientTurnId: () => true, response: async body => {
        const served = await fetch(origin + '/fixture/chat', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body), redirect: 'error' });
        assert.equal(served.status, 200);
        return { ok: true, stream: served.body, completion: Promise.resolve({}), metadata: { model: 'fixture' } };
      } });
    Object.assign(run.session, { ephemeral: Boolean(req.body.ephemeral), ephemeralExplicit: req.body.ephemeralExplicit, voice: req.body.voice || {} });
    run.observations = [];
    runs.set(req.params.space, run);
    json(res, { session: run.session });
  });
  app.post('/api/voice-personas/:space/sessions/:sessionId/privacy', (req, res) => {
    const { session } = runs.get(req.params.space);
    Object.assign(session, req.body);
    json(res, { session });
  });
  app.post('/api/voice-personas/:space/sessions/:sessionId/turns/text', async (req, res, next) => {
    const run = runs.get(req.params.space), { packId, modeId, scopeId } = run.session;
    run.observations.push(req.body.screen);
    try {
      if (req.params.space === 'family') await run.handle(req, res, 'child', { packId, modeId, scopeId, browser: true });
      else await run.handle(req, res, 'private');
      if (res.failure) throw Error(JSON.stringify(res.failure));
    } catch (error) { next(error); }
  });
  app.use('/api', (_req, res) => json(res, { sessions: [], notes: [], works: [] }));
  const server = app.listen(0, '127.0.0.1');
  let browser;
  try {
    await new Promise(resolve => server.once('listening', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ headless: true, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
      ...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
    const sceneKeys = [];
    for (const [space, route] of [['private', '/dad'], ['family', '/panel']]) {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
      await context.addInitScript(() => {
        for (const space of ['personal', 'family']) localStorage.setItem('household.avatar.' + space + '.layout', 'cache');
      });
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on('pageerror', error => errors.push(error.message));
      await page.goto(origin + route);
      const ask = async text => {
        const input = page.locator('#conversationMessage');
        await input.fill(text);
        const result = page.waitForResponse(r => r.url().endsWith('/turns/text'), { timeout: 12000 });
        await input.press('Enter');
        const response = await result;
        assert.equal(response.status(), 200);
        await page.waitForFunction(() => !document.querySelector('#conversationText button[type=submit]').disabled);
        const audit = runs.get(space).turns[0];
        assert.equal(audit.inputText, text);
        return audit;
      };
      const before = loads;
      async function openView(text) {
        const opened = await ask(text);
        assert.deepEqual(opened.display.map(b => [b.kind, b.body, b.title]), [['page', service.id, service.label]]);
        assert.deepEqual(opened.toolEvidence.receipts.map(r => [r.tool, r.view, r.source, r.browserApplied]),
          [[display.NAME, service.id, 'model', false]]);
        const frame = page.locator('iframe.display-block-page');
        await frame.waitFor({ state: 'visible' });
        assert.equal(await frame.count(), 1);
        const handle = await frame.elementHandle(), child = await handle.contentFrame();
        const scene = await readScene(child);
        const url = new URL(child.url());
        assert.equal(url.pathname, target.pathname);
        for (const [key, value] of target.searchParams) assert.equal(url.searchParams.get(key), value);
        assert.ok(scene);
        return { handle, scene };
      }
      const { handle, scene } = await openView(open);
      sceneKeys.push(scene);
      for (const text of leave) {
        const unchanged = await ask(text);
        assert.equal(unchanged.display?.length || 0, 0);
        assert.deepEqual(unchanged.toolEvidence?.receipts || [], []);
        assert.equal(await handle.evaluate(el => el.isConnected), true);
        assert.equal(await page.locator('iframe.display-block-page').count(), 1);
        assert.equal(await readScene(await handle.contentFrame()), scene);
        const observed = runs.get(space).observations.at(-1)?.[0];
        assert.equal(observed?.contract, 'agentx.presentation/v1');
        assert.equal(observed.page, service.id);
        assert.equal(observed.status, 'visible');
        assert.equal(unchanged.presentationContext?.id, observed.id);
        assert.equal(unchanged.presentationContext?.status, 'visible');
        assert.equal(unchanged.presentationContext?.page, service.id);
      }
      assert.equal(loads - before, 1);
      if (reopen) {
        const again = await openView(reopen);
        assert.equal(again.scene, scene);
        assert.equal(await handle.evaluate(el => el.isConnected), false);
        assert.equal(loads - before, 2, 'one new mount on explicit reopening');
      }
      console.log(JSON.stringify({ space, view: service.id, scene, loads: loads - before, retainedFrame: true }));
      await context.close();
    }
    assert.equal(sceneKeys[0], sceneKeys[1]);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    await new Promise(resolve => server.close(resolve));
  }
}

const fixture = {
  mountStation(app, href) {
    app.get(href, (_req, res) => res.type('html').send('<title>Station fixture</title><h1 data-scene="' + href.slice(1) + '">ISS</h1>'));
  },
  async readScene(frame) {
    const content = frame.getByRole('heading', { name: 'ISS' });
    await content.waitFor({ state: 'visible' });
    return content.getAttribute('data-scene');
  },
  modelReply(body) {
    if (body.messages.at(-1).role === 'tool') return 'Voici la vue demandée.';
    if (body.messages.at(-1).content.endsWith(keep)) return 'Je garde cet écran. <show kind="page">iss</show>';
    const tool = body.tools.find(t => t.function.name === display.NAME);
    assert.ok(tool.function.parameters.properties.view.enum.includes('iss'));
    return { message: { tool_calls: [{ function: { name: tool.function.name, arguments: { view: 'iss' } } }] } };
  }
};

function run({ mountStation, readScene, modelReply, station = stationService }) {
  return runView({ service: station, mount: mountStation, readScene, modelReply, open: request, leave: [keep] });
}

module.exports = { run, fixture, runView };
if (require.main === module) (async () => {
  await run(fixture);
  await run({ ...fixture, station: { ...stationService, href: '/relocated-station', label: 'Relocated station' } });
})().catch(error => { console.error(error); process.exitCode = 1; });
