'use strict';

// Isolated Family page, pinned-device middleware, turn handler and photo routes.
// Only the conversation store, audio interfaces and Immich are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { PNG } = require('pngjs');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const familyDevice = require('../../surfaces/household/family-device');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { createPhotoRoutes } = require('../../routes/photos');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public');

const fakeAudio = `window.NestorConversation.openAudio = async () => {
  const audio = { canInterrupt:false, listen(callback){audio.utterance=callback;window.speechReady=true;}, quiet(){window.speechReady=false;}, close(){window.speechReady=false;},
    holdPlayback(){}, resumePlayback(){}, async play(){}, async settle(){} };
  window.say=()=>audio.utterance(new Blob(['synthetic speech']),{});return audio;
};`;
const face = `customElements.define('llmx-face', class extends HTMLElement {
  connectedCallback(){this.style.cssText='display:block;background:#183646';setTimeout(()=>this.dispatchEvent(new Event('llmx-face-ready')),0);}
  set presence(value) { this.latestPresence=value; }
});`;

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}
async function journey() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-lookup-'));
  const albumId = randomUUID(), prefix = '/fixture/approved';
  const assets = ['triangle', 'cube', 'disque'].map((name, i) => ({
    id: randomUUID(), originalFileName: name + '.png', ownerId: 'same-owner',
    originalPath: (i === 0 ? prefix : prefix + '-sibling') + '/' + name + '.png',
    type: 'IMAGE', visibility: 'timeline', isTrashed: false, isOffline: false
  }));
  const members = new Set([assets[1].id]);
  const thumbnails = [], errors = [];
  const png = new PNG({ width: 80, height: 60 });
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    png.data.set(x < 40 ? [20, 80, 140, 255] : [200, 60, 30, 255], (y * png.width + x) * 4);
  }
  const upstream = express();
  upstream.use(express.json(), (req, res, next) => {
    assert.equal(req.get('x-api-key'), 'synthetic-key');
    next();
  });
  upstream.post('/api/search/metadata', (req, res) => {
    const { size, filter } = req.body;
    assert.equal(size, 1);
    assert.deepEqual(filter.type, { eq: 'IMAGE' });
    assert.deepEqual(filter.visibility, { eq: 'timeline' });
    assert.deepEqual(filter.isOffline, { eq: false });
    assert.deepEqual(filter.trashedAt, { eq: null });
    let rows;
    if (filter.id) {
      assert.deepEqual(filter.albumIds, { any: [albumId] });
      rows = assets.filter(row => row.id === filter.id.eq && members.has(row.id));
    } else {
      assert.deepEqual(filter.or, [{ originalPath: { startsWith: prefix + '/' } }, { albumIds: { any: [albumId] } }]);
      // Include a stale index hit on purpose. Core must reject it using live membership.
      rows = assets.filter(row => row.originalFileName.includes(filter.originalFileName.like));
    }
    res.json({ assets: { items: rows } });
  });
  upstream.get('/api/assets/:id', (req, res) => res.json(assets.find(row => row.id === req.params.id)));
  upstream.get('/api/assets/:id/thumbnail', (req, res) => {
    assert.equal(req.query.size, 'preview');
    thumbnails.push(req.params.id);
    res.type('png').send(PNG.sync.write(png));
  });
  upstream.use((req, res) => { errors.push(req.path); res.sendStatus(404); });
  upstream.use((error, req, res, next) => { errors.push(error.message); res.sendStatus(500); });
  const provider = await listen(upstream);
  let site, browser;
  try {
    const configFile = path.join(root, 'config/photo-frame.json');
    fs.mkdirSync(path.dirname(configFile));
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, originalPathPrefix: prefix, albumId, source: 'directory-and-album' }));
    const key = path.join(root, 'fixture-key');
    fs.writeFileSync(key, 'synthetic-key');
    Object.assign(process.env, { AGENTX_INSTANCE_ROOT: root, IMMICH_URL: provider.url, IMMICH_API_KEY_FILE: key });
    const h = harness({ packId: 'kidx_nestor', backend: 'agentx', visuals: { sources() { throw Error('Unexpected public search'); } } });
    const app = express();
    const tokens = ['fixture-first-browser', 'fixture-second-browser'];
    const hashes = new Set(tokens.map(familyDevice.hashToken));
    const devices = { findOneAndUpdate: ({ tokenHash }) => ({ lean: async () => hashes.has(tokenHash) ? { tokenHash } : null }) };
    app.use(require('cookie-parser')());
    familyDevice.register({ app, mongoose: { models: { AgentXHouseholdFamilyDevice: devices } },
      ownerUnlock: { activeUntil: async () => null }, standardJsonParser: express.json(), fail: (res, status) => res.sendStatus(status) });
    let heard = '', sessionAtLoad = h.session;
    app.post('/api/voix/transcribe', (_req, res) => res.json({ data: { text: heard } }));
    app.use(express.json());
    app.use('/api/photos', createPhotoRoutes({ service: {}, readFrameSession: async id => id === h.session.sessionId ? sessionAtLoad : null }));
    app.use('/assets/household',express.static(publicDir));
    app.use('/js',express.static(path.join(core,'public/js')));
    app.use('/css',express.static(path.join(core,'public/css')));
    app.get('/api/voix/player.js',(_req,res)=>res.type('js').send(''));
    app.get('/api/household/avatar/llmx-face.js',(_req,res)=>res.type('js').send(face));
    app.get('/panel',(req,res)=>{
      const space = 'family';
      let html=fs.readFileSync(path.join(publicDir,'index.html'),'utf8')
        .replace('<!-- product-navigation -->','<span id="runtimePill"></span>')
        .replace(/  <script src="\/assets\/household\/app.js[^\n]+/,'');
      html=html.replace('</body>',`<script>document.addEventListener('DOMContentLoaded',async()=>{
        ${fakeAudio}
        const api=async(url,options={})=>{const response=await fetch(url,{...options,headers:{'Content-Type':'application/json',...options.headers}});const body=await response.json();if(!response.ok)throw Error(body.message||'fixture request failed');return body.data;};
        try{await mountConversation({app:document.getElementById('app'),api,esc:value=>String(value??''),space:${JSON.stringify(space)},autoStart:false});window.fixtureReady=true;}
        catch(error){window.fixtureError=error.stack;}
      });</script></body>`);
      res.type('html').send(html);
    });
    app.get('/api/voice-personas/catalog',(_req,res)=>res.json({data:{personas,runtime:{defaultBackend:'agentx',openclawConfigured:false,hermesConfigured:false}}}));

    app.post('/api/voice-personas/family/sessions', (req, res) => res.status(201).json({ data: { session: h.session } }));
    app.post('/api/voice-personas/family/sessions/:sessionId/turns/text', async (req, res) => {
      assert.equal(req.params.sessionId, h.session.sessionId);
      await h.handle(req, res, 'child', { packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', browser: true });
      if (res.failure) return res.status(res.failure.status).json(res.failure);
      if (!res.writableEnded) res.json({ data: res.payload });
    });
    app.use('/api', (req, res) => res.json({ data: req.path.endsWith('/recap/latest') ? null : { destinations: [], sessions: [], works: [], notes: [], active: 'primary', review: null } }));
    site = await listen(app);
    browser = await chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE });
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    await context.addCookies([{ name: familyDevice.COOKIE, value: tokens[0], url: site.url }]);
    await context.route('**/*', route => new URL(route.request().url()).origin === site.url ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const nativeFetch = window.fetch;
      window.turnStreams = [];
      window.fetch = async (...args) => {
        const response = await nativeFetch(...args);
        if (response.url.endsWith('/turns/text')) window.turnStreams.push(response.clone().text());
        return response;
      };
    });
    await page.goto(site.url + '/panel');
    await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
    assert.equal(await page.evaluate(() => window.fixtureError), undefined);
    await page.locator('.avatar-dock-stage').click();
    const ask = async text => {
      await page.waitForFunction(() => window.speechReady);
      heard = 'Hey Nestor, ' + text;
      const finished = page.waitForResponse(r => r.request().method() === 'POST' && r.url().endsWith('/turns/text'));
      await page.evaluate(() => window.say());
      const response = await finished;
      assert.equal(response.status(), 200);
      await page.waitForFunction(() => window.turnStreams.length > 0);
      const wire = await page.evaluate(() => window.turnStreams.shift());
      const events = wire.trim().split('\n').map(line => JSON.parse(line));
      assert.equal(events.at(-1).type, 'done', JSON.stringify(events.at(-1)));
      return events.at(-1).data;
    };
    const found = await ask('Montre-moi nos photos de triangle.');
    const receipt = found.display[0].image.url;
    assert.match(receipt, /^\/api\/photos\/frame\/lookup\/[A-Za-z0-9_-]{43}\/image$/);
    const img = page.locator('.display-block-figure img').first();
    await img.waitFor({ state: 'visible' });
    await img.evaluate(el => el.decode());
    const shot = PNG.sync.read(await img.screenshot());
    for (const [fraction, expected] of [[0.35, [20, 80, 140]], [0.65, [200, 60, 30]]]) {
      const offset = (Math.floor(shot.height / 2) * shot.width + Math.floor(shot.width * fraction)) * 4;
      assert.deepEqual([...shot.data.subarray(offset, offset + 3)], expected);
    }
    const get = (client, url) => client.request.get(site.url + url);
    const second = await browser.newContext();
    await second.addCookies([{ name: familyDevice.COOKIE, value: tokens[1], url: site.url }]);
    assert.equal((await get(second, receipt)).status(), 404);
    for (const changed of [{ sessionId: 'another' }, { scopeId: 'personal' }, { status: 'ended' }]) {
      sessionAtLoad = { ...h.session, ...changed };
      assert.equal((await get(context, receipt)).status(), 404);
    }
    sessionAtLoad = h.session;
    assets[0].originalPath = '/fixture/removed/triangle.png';
    assert.equal((await get(context, receipt)).status(), 404);
    const cube = await ask('Retrouve une photo de cube dans nos photos.');
    const cubeURL = cube.display[0].image.url;
    await page.locator('img[src="' + cubeURL + '"]').evaluate(el => el.decode());
    members.clear();
    assert.equal((await get(context, cubeURL)).status(), 404);
    for (const name of ['disque', 'absente']) {
      const result = await ask('Montre-moi nos photos de ' + name + '.');
      assert.equal(result.display?.length || 0, 0);
      assert.match(result.reply.text, /pas trouvé/);
    }
    fs.unlinkSync(configFile);
    assert.match((await ask('Montre-moi nos photos de cube.')).reply.text, /pas accessible/);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(thumbnails, [assets[0].id, assets[1].id]);
    assert.deepEqual(errors, []);
    console.log('PASS Family voice turn, rendered pixels, directory and album, other device/session, revoked, empty and unavailable');
  } finally {
    await browser?.close();
    await site?.close();
    await provider.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
journey().catch(error => { console.error(error); process.exitCode = 1; });
