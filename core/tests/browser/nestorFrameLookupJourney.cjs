'use strict';

// Isolated Family page, pinned-device middleware, turn handler and photo routes.
// Only the conversation store, audio interfaces and Immich are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const express = require('express');
const { PNG } = require('pngjs');
const sharp = require('sharp');
const { crc32 } = require('node:zlib');
// Use the production receipt store with a deterministic clock before loading its clients.
const receipts = require('../../surfaces/household/family-frame-receipts');
let receiptTime = 1000;
receipts.familyFrameReceipts = receipts.createFamilyFrameReceipts({ now: () => receiptTime });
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
  const marker = 'synthetic-panorama-marker';
  const original = PNG.sync.write(png);
  const textChunk = Buffer.from('tEXtComment\0' + marker);
  const length = Buffer.alloc(4), crc = Buffer.alloc(4);
  length.writeUInt32BE(textChunk.length - 4);
  crc.writeUInt32BE(crc32(textChunk));
  const taggedPng = Buffer.concat([original.subarray(0, -12), length, textChunk, crc, original.subarray(-12)]);
  const xmp = '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
    + '<rdf:Description xmlns:GPano="http://ns.google.com/photos/1.0/panorama/" GPano:ProjectionType="equirectangular" '
    + 'GPano:CaptureSoftware="' + marker + '"/></rdf:RDF></x:xmpmeta>';
  const panorama = await sharp(original).withMetadata({ orientation: 6 }).withXmp(xmp).jpeg({ quality: 98 }).toBuffer();
  const metadata = await sharp(panorama).metadata();
  assert.equal(metadata.orientation, 6);
  assert.ok(metadata.exif && metadata.xmp.includes(marker));
  assert.ok(taggedPng.includes(marker));
  let upstreamCalls = 0, broken = false, revokeDuringPreview = false;
  const upstream = express();
  upstream.use(express.json(), (req, res, next) => {
    upstreamCalls++;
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
  const ranked = [];
  upstream.post('/api/search/random', (_req, res) => res.json([assets[1]]));
  upstream.post('/api/search/smart', (req, res) => {
    const { query, size, filter } = req.body;
    assert.equal(size, 1);
    assert.deepEqual(filter.or, [{ originalPath:{ startsWith:prefix+'/' } }, { albumIds:{ any:[albumId] } }]);
    ranked.push(query);
    res.json({ assets:{ items:[assets[1]] } });
  });
  upstream.get('/api/assets/:id', (req, res) => res.json(assets.find(row => row.id === req.params.id)));
  upstream.get('/api/assets/:id/thumbnail', (req, res) => {
    assert.equal(req.query.size, 'preview');
    thumbnails.push(req.params.id);
    if (revokeDuringPreview) members.delete(req.params.id);
    if (broken) return res.type('image/png').send(taggedPng.subarray(0, 25));
    if (req.params.id === assets[1].id) return res.type('image/jpeg').send(panorama);
    res.type('image/png').send(taggedPng);
  });
  upstream.use((req, res) => { errors.push(req.path); res.sendStatus(404); });
  upstream.use((error, req, res, next) => { errors.push(error.message); res.sendStatus(500); });
  const provider = await listen(upstream);
  let site, browser;
  try {
    const configFile = path.join(root, 'config/photo-frame.json');
    fs.mkdirSync(path.dirname(configFile));
    const setConfig = extra => fs.writeFileSync(configFile, JSON.stringify({
      version: 1, originalPathPrefix: prefix, albumId, source: 'directory-and-album', ...extra
    }));
    setConfig({});
    const key = path.join(root, 'fixture-key');
    fs.writeFileSync(key, 'synthetic-key');
    Object.assign(process.env, { AGENTX_INSTANCE_ROOT: root, IMMICH_URL: provider.url, IMMICH_API_KEY_FILE: key });
    const h = harness({ packId: 'kidx_nestor', backend: 'agentx', onReview: () => errors.push('unexpected review'), visuals: { sources() { throw Error('Unexpected public search'); } } });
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
    app.get('/dad', (_req, res) => res.sendStatus(200));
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
    const ask = async (text, prefix = 'Hey Nestor, ') => {
      await page.waitForFunction(() => window.speechReady);
      heard = prefix + text;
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
    for (const setting of [{}, { conversationLookupEnabled: 'true' }]) {
      setConfig(setting);
      assert.match((await ask('Montre-moi nos photos de triangle.')).reply.text, /pas accessible/);
      assert.equal(upstreamCalls, 0);
    }
    setConfig({ conversationLookupEnabled: true });
    const hideImages = () => page.addStyleTag({ content: '.display-block-figure img {position:fixed !important;top:30000px !important;}' });
    let hidden = await hideImages();
    const found = await ask('Montre-moi nos photos de triangle.');
    const receipt = found.display[0].image.url;
    assert.match(receipt, /^\/api\/photos\/frame\/lookup\/[A-Za-z0-9_-]{43}\/image$/);
    const img = page.locator('.display-block-figure img').first();
    await img.waitFor({ state: 'attached' });
    assert.equal(await img.getAttribute('loading'), 'lazy');
    assert.ok(await img.evaluate(el => !el.complete && el.getBoundingClientRect().y > 20000));
    assert.equal(thumbnails.length, 0);
    receiptTime += 119999;
    await hidden.evaluate(el => el.remove());
    await img.waitFor({ state: 'visible' });
    await img.evaluate(el => el.decode());
    const shot = PNG.sync.read(await img.screenshot());
    for (const [fraction, expected] of [[0.35, [20, 80, 140]], [0.65, [200, 60, 30]]]) {
      const offset = (Math.floor(shot.height / 2) * shot.width + Math.floor(shot.width * fraction)) * 4;
      assert.deepEqual([...shot.data.subarray(offset, offset + 3)], expected);
    }
    const get = (client, url) => client.request.get(site.url + url);
    async function inspectPreview(url, width, height) {
      const response = await get(context, url);
      assert.equal(response.status(), 200);
      assert.equal(response.headers()['content-type'], 'image/png');
      assert.equal(response.headers()['cache-control'], 'private, no-store');
      const bytes = await response.body();
      assert.equal(bytes.includes(marker), false);
      const decoded = PNG.sync.read(bytes);
      assert.deepEqual([decoded.width, decoded.height], [width, height]);
      // Inspect all chunks, including text, EXIF and profiles; reject any trailer.
      let offset = 8;
      const kinds = [];
      while (offset < bytes.length) {
        const kind = bytes.toString('ascii', offset + 4, offset + 8);
        assert.ok(['IHDR', 'pHYs', 'IDAT', 'IEND'].includes(kind), kind);
        kinds.push(kind);
        offset += 12 + bytes.readUInt32BE(offset);
        if (kind === 'IEND') break;
      }
      assert.equal(kinds.at(-1), 'IEND');
      assert.equal(offset, bytes.length);
      return decoded;
    }
    await inspectPreview(receipt, 80, 60);
    setConfig({ conversationLookupEnabled: false });
    const beforeDisabled = upstreamCalls;
    assert.equal((await get(context, receipt)).status(), 503);
    assert.equal(upstreamCalls, beforeDisabled);
    const slideshow = await get(context, '/api/photos/frame/' + assets[0].id + '/image');
    assert.deepEqual(await slideshow.body(), taggedPng);
    setConfig({ conversationLookupEnabled: true });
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
    hidden = await hideImages();
    const delayed = await ask('Retrouve une photo de cube dans nos photos.');
    const expiredURL = delayed.display[0].image.url;
    const delayedImage = page.locator('img[src="' + expiredURL + '"]');
    await delayedImage.waitFor({ state: 'attached' });
    assert.ok(await delayedImage.evaluate(el => !el.complete && el.getBoundingClientRect().y > 20000));
    const beforeExpiry = thumbnails.length;
    receiptTime += 120000;
    const refused = page.waitForResponse(r => r.url() === site.url + expiredURL);
    await hidden.evaluate(el => el.remove());
    assert.equal((await refused).status(), 404);
    await page.getByText(/Cette photo n’est plus disponible|This photo is no longer available/).first().waitFor();
    assert.equal(thumbnails.length, beforeExpiry);
    const cube = await ask('Retrouve une photo de cube dans nos photos.');
    const cubeURL = cube.display[0].image.url;
    await page.locator('img[src="' + cubeURL + '"]').evaluate(el => el.decode());
    assert.notEqual(cubeURL, expiredURL);
    const turned = await inspectPreview(cubeURL, 60, 80);
    // EXIF orientation 6 rotates the blue left half to the top.
    for (const [y, expected] of [[15, [20, 80, 140]], [65, [200, 60, 30]]]) {
      const i = (y * turned.width + 30) * 4;
      expected.forEach((value, c) => assert.ok(Math.abs(turned.data[i+c] - value) <= 5));
    }
    broken = true;
    const rejected = await get(context, cubeURL);
    assert.equal(rejected.status(), 502);
    assert.equal((await rejected.json()).code, 'PHOTO_PREVIEW_UNAVAILABLE');
    broken = false;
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
    assert.deepEqual(thumbnails, [assets[0].id, assets[0].id, assets[0].id, assets[1].id, assets[1].id, assets[1].id]);
    members.add(assets[1].id);
    setConfig({ conversationLookupEnabled:true, conversationLookupMode:'frame-only' });
    const rankedPhoto = await ask('Est-ce que tu peux me montrer une photo de randonnée en montagne ?');
    assert.match(rankedPhoto.reply.text, /^Voici la photo du Cadre[^.!?]+\.$/);
    assert.deepEqual(ranked, ['randonnée en montagne']);
    const src = rankedPhoto.display[0].image.url;
    const image = page.locator('img[src="' + src + '"]');
    await image.waitFor({ state:'visible' });
    await image.evaluate(el => el.decode());
    assert.equal((await get(second, src)).status(), 404);
    revokeDuringPreview = true;
    assert.equal((await get(context, src)).status(), 404);
    revokeDuringPreview = false;
    members.add(assets[1].id);
    const beforeRestricted = upstreamCalls;
    for (const text of ['Montre-moi une photo de montagne sur le Web.',
      'Montre-moi une photo de renard sur le Web, s’il te plaît.',
      'Cherche sur le Web une photo de renard.', 'Search the web for a photo of a fox.',
      'Nestor, trouve une photo sur Internet !']) {
      const restricted = await ask(text);
      assert.match(restricted.reply.text, /seulement montrer les photos du Cadre|only show photos from the photo frame/, text);
      assert.equal(restricted.display?.length || 0, 0);
    }
    const unclear = await ask('Montre une photo de renard, de préférence en hiver.');
    assert.match(unclear.reply.text, /Cadre/);
    assert.equal(upstreamCalls, beforeRestricted);
    assert.deepEqual(ranked, ['randonnée en montagne']);
    const polite = await ask('Est-ce que tu pourrais me montrer une photo de randonnée en montagne, s’il te plaît ?');
    assert.match(polite.reply.text, /^Voici la photo du Cadre/);
    assert.deepEqual(ranked, ['randonnée en montagne', 'randonnée en montagne']);
    assert.deepEqual(h.sent, []);
    // An ordinary browser stays free to visit personal pages. It must have
    // reached the configured frame and cannot borrow a pinned receipt.
    const screenConfig = { conversationLookupEnabled:true, conversationLookupMode:'frame-only', conversationLookupScreens:true };
    const statusURL = '/api/photos/frame/status';
    const screenCookie = async ctx => (await ctx.cookies()).find(c => c.name === 'agentx_frame_screen');
    await context.clearCookies();
    assert.equal((await get(context, '/dad')).status(), 200);
    assert.equal((await get(context, statusURL)).status(), 200);
    assert.equal(await screenCookie(context), undefined);
    setConfig({ ...screenConfig, conversationLookupScreens:'true' });
    await get(context, statusURL);
    assert.equal(await screenCookie(context), undefined);
    setConfig(screenConfig);
    const firstCount = ranked.length;
    const missing = await ask('Montre-moi une photo de montagne.');
    assert.equal(missing.display?.length || 0, 0);
    assert.equal(ranked.length, firstCount);
    await page.reload();
    await page.waitForFunction(() => window.fixtureReady);
    await page.locator('.avatar-dock-stage').click();
    const fresh = await ask('Est-ce que tu peux me montrer une photo de randonnée en montagne ?');
    assert.match(fresh.reply.text, /^Voici la photo du Cadre/);
    const bound = fresh.display[0].image.url;
    await page.locator('img[src="' + bound + '"]').evaluate(el => el.decode());
    const cookie = await screenCookie(context);
    assert.ok(cookie.httpOnly && cookie.sameSite === 'Strict' && cookie.path === '/api' && cookie.expires === -1);
    assert.ok(!(await context.cookies()).some(c => c.name === familyDevice.COOKIE));
    assert.equal((await get(context, '/dad')).status(), 200);
    assert.equal((await get(context, src)).status(), 404);
    assert.equal((await get(second, bound)).status(), 404);
    await second.clearCookies();
    // An already open slideshow can renew after deployment without a reload.
    assert.equal((await get(second, '/api/photos/frame/next')).status(), 200);
    assert.notEqual((await screenCookie(second)).value, cookie.value);
    assert.equal((await get(second, bound)).status(), 404);
    assert.equal((await get(context, bound)).status(), 200);
    const activeCookie = (await screenCookie(context)).value;
    await get(context, statusURL);
    assert.equal((await screenCookie(context)).value, activeCookie);
    setConfig({ ...screenConfig, conversationLookupScreens:false });
    assert.equal((await get(context, bound)).status(), 404);
    assert.equal((await ask('Montre-moi une photo de montagne.')).display?.length || 0, 0);
    setConfig(screenConfig);
    receiptTime += 120001;
    assert.equal((await get(context, bound)).status(), 404);
    // Automatic language with French as the household default. Advance the slideshow
    // clock without changing the microphone or the server receipt clock.
    h.session.defaultLanguage = 'fr';
    await page.evaluate(() => localStorage.setItem('household.space.family.listening', 'wake'));
    await page.reload();
    await page.waitForFunction(() => window.fixtureReady);
    assert.ok(await page.locator('#conversationWake').isChecked());
    await page.locator('.avatar-dock-stage').click();
    await page.waitForFunction(() => window.speechReady);
    await page.evaluate(() => {
      const now = Date.now.bind(Date);
      Date.now = () => now() + 3600000;
    });
    const frame = page.locator('.nestor-idle-photos');
    await frame.waitFor({ state: 'visible' });
    await frame.locator('img').evaluate(el => el.decode());
    heard = 'Et Nestor est parti.';
    await page.evaluate(() => window.say());
    assert.ok(await frame.isVisible());
    heard = 'Elle a dit Hey Nestor.';
    await page.evaluate(() => window.say());
    assert.ok(await frame.isVisible());
    const frameHint = frame.locator('nav p').first();
    assert.match(await frameHint.textContent(), /Micro en écoute · Dernière prise sans appel reconnu/);
    assert.doesNotMatch(await frameHint.textContent(), /Elle a dit/);
    assert.equal(await frameHint.isVisible(), false);
    const requests = ranked.length;
    const beach = await ask('Montre-moi une photo de vacances à la plage.', 'Euh, Hey Nestor, Hey Nestor, ');
    assert.equal(await frame.isVisible(), false);
    assert.match(beach.reply.text, /^Voici la photo du Cadre/);
    const preview = beach.display[0].image.url;
    await page.locator('img[src="' + preview + '"]').evaluate(el => el.decode());
    assert.equal(beach.display.length, 1);
    const comment = await ask("C'était à la plage, ça.", '');
    assert.match(comment.reply.text, /ne peux pas confirmer le lieu/);
    assert.equal(comment.display?.length || 0, 0);
    assert.equal(ranked.length, requests + 1);
    await page.waitForFunction(() => window.speechReady);
    heard = 'Dao, Nestor.';
    await page.evaluate(() => window.say());
    await page.waitForFunction(() => document.querySelector('[data-local-control="standby"]'));
    assert.equal(await page.evaluate(() => window.turnStreams.length), 0);
    assert.equal((await get(context, '/dad')).status(), 200);
    assert.deepEqual(h.sent, []);
    assert.deepEqual(errors, []);
    console.log('PASS unpinned Family voice, personal access, frame cookie isolation, default off, metadata-free PNG/JPEG previews, panorama orientation, lazy expiry, revocation, slideshow wake, photo follow-up and French standby');
  } finally {
    await browser?.close();
    await site?.close();
    await provider.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
journey().catch(error => { console.error(error); process.exitCode = 1; });
