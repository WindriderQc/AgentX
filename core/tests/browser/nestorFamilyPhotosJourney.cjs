'use strict';

// Photo controls and voice wake on the Famille page, using loopback fixtures.
// The page and conversation loop are real; capture, recognition and speech are simulated.
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const express = require('express');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const sessions = new Map(), submissions = [], errors = [];
let browser, server, heard = '', delayTranscription = false, finishTranscription;
const output = process.env.SCREEN_COMMANDS_BROWSER_OUTPUT_DIR || '/tmp/agentx-nestor-screen-commands-browser';
fs.mkdirSync(output, { recursive: true });

// A fake microphone: `say()` delivers one finished utterance to the conversation loop.
const fakeAudio = `window.NestorConversation.openAudio = async (_signal, onError, options) => {
  window.playbackCount ??= 0;
  window.opens = (window.opens || 0) + 1;
  if (document.hidden) throw Error('Capture attempted on hidden page');
  window.deviceFault = code => onError(Object.assign(Error(code), { code }));
  window.lastInput = options.inputDeviceId;
  const audio = { deviceId: 'synthetic-headset', canInterrupt: false,
    listen(callback) { audio.utterance = callback; }, quiet() {}, close() { audio.closed = true; }, holdPlayback() {}, resumePlayback() {},
    async play() { window.playbackCount++; }, async settle() {} };
  window.say = () => { if (audio.closed) throw Error('Capture closed'); return audio.utterance(new Blob(['speech']), {}); };
  window.captureActive = () => !audio.closed;
  if (options.inputDeviceId && window.delayDeviceOpen) {
    await new Promise(resolve => { window.releaseDevice = resolve; });
    window.lateAudio = audio;
  }
  return audio;
};`;

(async () => {
  const app = express();
  // The simulated recognizer answers before JSON parsing: the page posts the audio as a form.
  app.post('/api/voix/transcribe', (_req, res) => { const text = heard; if (delayTranscription) finishTranscription = () => res.json({data:{text}}); else res.json({data:{text}}); });
  app.use(express.json());
  app.post('/api/voix/synthesize/stream', (_req, res) => res.type('audio/wav').send('synthetic speech'));
  app.use('/assets/household', express.static(publicDir));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/fixture', (_req, res) => {
    const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
      .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>')
      .replace(/  <script src="\/assets\/household\/app.js[^\n]+/, '')
      .replace('</body>', `<script>document.addEventListener('DOMContentLoaded', async () => {
        if (location.search !== '?scene') window.AvatarDock = undefined;
        else customElements.define('llmx-face', class extends HTMLElement {
          connectedCallback() { this.dispatchEvent(new Event('llmx-face-ready')); }
        });
        ${fakeAudio}
        const api = async (url, options={}) => { const response=await fetch(url,{...options,headers:{'Content-Type':'application/json',...options.headers}}); const body=await response.json(); if(!response.ok)throw Error(body.message||'fixture request failed'); return body.data; };
        try { await mountConversation({app:document.getElementById('app'),api,esc:value=>String(value??''),space:"family",autoStart:true});window.fixtureReady=true; }
        catch(error){window.fixtureError=error.stack;}
      });</script></body>`);
    res.type('html').send(html);
  });
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas, runtime: { defaultBackend: 'openclaw', hermesConfigured: true } } }));
  app.use('/api/voice-personas/private', (_req, res) => { errors.push('Private API requested by family'); res.sendStatus(403); });
  app.post('/api/voice-personas/family/sessions', (req, res) => {
    const session = { ...req.body, sessionId: randomUUID(), status: 'active', turnCount: 0 };
    sessions.set(session.sessionId, session); res.status(201).json({ data: { session } });
  });
  // The only model stand-in: every request that reaches it is counted.
  app.post('/api/voice-personas/family/sessions/:id/turns/text', (req, res) => {
    submissions.push(req.body.text);
    const session = sessions.get(req.params.id); session.turnCount++;
    res.type('application/x-ndjson');
    res.end(JSON.stringify({ type: 'done', data: { session, traceId: randomUUID(), reply: { text: 'Voici.' }, routing: { backend: 'agentx' },
      tools: { status: 'not_supported', authority: 'agentx/ollama', receipts: [] } } }) + '\n');
  });
  const photoId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const secondPhotoId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  let photoRequests = 0;
  app.get('/api/photos/frame/status', (_req, res) => res.json({ data: { enabled: true, idleSeconds: 120, intervalSeconds: 30 } }));
  app.get('/api/photos/frame/next', (req, res) => { photoRequests++; const id = req.query.exclude === photoId ? secondPhotoId : photoId; res.json({data:{id,src:'/api/photos/frame/'+id+'/image'}}); });
  app.get('/api/photos/frame/:id/image', (_req, res) => res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="450"><rect width="800" height="450" fill="#145e76"/></svg>'));
  app.use('/api', (req, res) => {
    if (req.path.endsWith('/recap/latest')) return res.json({ data: null });
    res.json({ data: { destinations: [], sessions: [], works: [], notes: [], active: 'primary', review: null } });
  });
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ headless: true, ...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await context.grantPermissions(['microphone'], { origin });
  const page = await context.newPage(); page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/fixture');
  await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
  assert.equal(await page.evaluate(() => window.fixtureError), undefined);


  const frame = page.locator('.nestor-idle-photos');
  assert.equal(await page.locator('#conversationAgent').inputValue(), 'family');
  assert.equal(await page.locator('#conversationWake').isChecked(), true);
  assert.equal(await page.locator('#conversationWorkflow').count(), 0);
  assert.equal(await page.locator('.page-presentation').count(), 0);
  assert.equal(await page.locator('#conversationBackend').inputValue(), 'openclaw');
  assert.equal(await page.locator('#conversationBackend option[value=hermes]').count(), 0);
  const visibility = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: value ? 'hidden' : 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
  const listening = () => page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
  await listening();
  assert.equal([...sessions.values()].at(-1).agentId, 'family');
  assert.equal([...sessions.values()].at(-1).backend, 'openclaw');
  const helpButton = page.locator('.conversation-toolbar .voice-help-trigger');
  const help = page.locator('#voiceCommandHelp');
  await helpButton.click();
  assert.equal(await help.isVisible(), true);
  assert.equal(await help.locator('section').count(), 2, 'no team, personal shortcuts or private screen controls');
  const examples = await help.locator('dd span').allTextContents();
  for (const phrase of ['Hey Nestor', 'Arrête', 'Recule', 'Avance', 'Garde cette image', 'Que fait Big Brain ?',
    'Dors Nestor', 'Bonne nuit Nestor', 'Bye-bye Nestor', 'Ciao Nestor']) assert.ok(examples.includes(phrase), phrase);
  await page.screenshot({ path: path.join(output, 'voice-help-family.png') });
  await page.keyboard.press('Escape');
  assert.equal(await help.isVisible(), false);
  assert.equal(await helpButton.evaluate(el => el === document.activeElement), true);
  assert.equal(submissions.length, 0);
  await page.clock.install();
  const enter = async () => {
    await page.evaluate(() => { document.activeElement?.blur(); document.getElementById('conversationSettings').hidden = true; });
    await page.clock.fastForward(121000); await frame.waitFor({state:'visible'});
  };
  const controls = frame.locator('nav');
  const reveal = async () => {
    await page.mouse.move(5, 5); await page.mouse.move(60, 60, {steps:3}); await controls.waitFor({state:'visible'});
  };
  await enter();
  assert.equal(await controls.isVisible(), false, 'family photo shows alone');
  await page.evaluate(() => dispatchEvent(new CustomEvent('persona-presence',{detail:{space:'personal',state:'thinking'}})));
  assert.equal(await frame.isVisible(),true,'personal events cannot dismiss a family frame');
  heard='Conversation ambiante'; await page.evaluate(() => say()); await listening();
  assert.equal(await frame.isVisible(),true,'wake gate ignores ambient speech');
  const firstPhoto = '/api/photos/frame/' + photoId + '/image', secondPhoto = '/api/photos/frame/' + secondPhotoId + '/image';
  const image = frame.locator('img');
  await page.keyboard.press('ArrowLeft'); assert.equal(await image.getAttribute('src'),firstPhoto);
  await page.keyboard.press('ArrowRight'); await page.waitForFunction(src=>document.querySelector('.nestor-idle-photos img').getAttribute('src')===src,secondPhoto);
  const loadedPhotos = photoRequests;
  await page.keyboard.press('ArrowLeft'); assert.equal(await image.getAttribute('src'),firstPhoto);
  await page.keyboard.press('ArrowRight'); assert.equal(await image.getAttribute('src'),secondPhoto);
  heard='recule'; await page.evaluate(() => say()); await listening();
  assert.equal(await image.getAttribute('src'),secondPhoto,'standby still requires the existing wake address');
  heard='Hey Nestor, recule'; delayTranscription=true;
  const recognitionRequest = page.waitForRequest(request=>request.url().endsWith('/api/voix/transcribe'));
  await page.evaluate(() => { window.pendingSay = say(); }); await recognitionRequest;
  await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'transcribing');
  await page.clock.fastForward(2000);
  assert.equal(await frame.isVisible(),true,'a slow transcription does not dismiss the photos');
  assert.equal(await image.getAttribute('src'),secondPhoto,'automatic rotation is suspended during recognition');
  assert.equal(typeof finishTranscription,'function'); finishTranscription(); delayTranscription=false;
  await page.evaluate(() => pendingSay); await listening();
  assert.equal(await image.getAttribute('src'),firstPhoto,'real family voice path goes back without exiting');
  heard='avance'; await page.evaluate(() => say()); await listening();
  assert.equal(await image.getAttribute('src'),secondPhoto,'bare follow-up shares keyboard history');
  assert.equal(photoRequests,loadedPhotos,'voice and keyboard reuse cached history');
  assert.equal(submissions.length,0,'photo navigation never submits a model turn');

  heard = 'Dors Nestor';
  await page.evaluate(() => say());
  await frame.waitFor({ state: 'hidden' });
  await listening();
  assert.match(await page.locator('#conversationStatus').textContent(), /En veille|Standby/);
  await enter();
  const playbackBeforeWake = await page.evaluate(() => window.playbackCount);
  await visibility(true); await visibility(true);
  assert.equal(await page.evaluate(() => captureActive()), false);
  await visibility(false); await visibility(false); await listening();
  assert.equal(await page.evaluate(() => opens), 2);
  assert.equal(await page.evaluate(() => playbackCount), playbackBeforeWake, 'no greeting replay');
  assert.equal(sessions.size, 1);
  heard = 'Hey Nestor';
  await page.evaluate(() => say());
  await frame.waitFor({ state: 'hidden' });
  await listening();
  await page.clock.runFor(250);
  await page.waitForFunction(before => window.playbackCount > before, playbackBeforeWake);
  await listening();
  assert.equal(await page.evaluate(() => window.playbackCount), playbackBeforeWake + 1, 'one wake phrase plays one acknowledgement');
  assert.equal(submissions.length, 0, 'wake return creates no model request');
  heard = 'Quelle est la météo dehors ?';
  await page.evaluate(() => say());
  await listening();
  assert.deepEqual(submissions, [heard], 'weather follows wake without a click');

  for(const label of ['Settings','Flow','Diagnostic micro']) {
    await enter();
    if(label!=='Settings') await page.evaluate(() => { AgentXVoiceWorkshop.open = async opts => { window.workshopScope=opts.scope; return {refresh(){}}; }; });
    await reveal(); await frame.getByRole('button',{name:label,exact:true}).click(); await frame.waitFor({state:'hidden'});
    if(label==='Settings') assert.equal(await page.locator('#conversationSettings').isVisible(),true);
    else assert.equal(await page.evaluate(() => workshopScope),'family');
  }
  await enter(); await page.keyboard.press('Escape'); await frame.waitFor({state:'hidden'});
  await enter(); await frame.locator('img').click({position:{x:20,y:20}}); await frame.waitFor({state:'hidden'});
  heard='avance le rendez-vous'; await enter(); await page.evaluate(() => say()); await listening();
  assert.equal(await frame.isVisible(),false,'a real request leaves photos for Nestor');
  assert.deepEqual(submissions,['Quelle est la météo dehors ?', 'avance le rendez-vous']);
  heard = 'Dornestor';
  await page.evaluate(() => say()); await listening();
  assert.equal(submissions.length, 2, 'a fused sleep transcript after two answers never starts a third turn');
  assert.match(await page.locator('#conversationStatus').textContent(), /En veille|Standby/);
  heard = 'Discussion dans la pièce';
  await page.evaluate(() => say()); await listening();
  assert.equal(submissions.length, 2, 'ambient speech remains outside the session');
  for (const phrase of ['Bye-bye Nestor', 'Ciao Nestor', 'Bonne nuit Nestor']) {
    heard = 'Hey Nestor, aide vocale';
    await page.evaluate(() => say()); await listening();
    assert.equal(await help.isVisible(), true);
    heard = phrase;
    await page.evaluate(() => say()); await listening();
    assert.equal(await help.isVisible(), false);
    assert.match(await page.locator('#conversationStatus').textContent(), /En veille|Standby/);
    heard = 'Discussion dans la pièce';
    await page.evaluate(() => say()); await listening();
    assert.equal(submissions.length, 2, 'help, farewell and background speech leave the session alone');
  }
  await page.locator('#conversationStart').click();
  await visibility(true); await visibility(false); await page.clock.runFor(100);
  assert.equal(await page.evaluate(() => captureActive()), false, 'explicit pause survives visibility changes');
  assert.equal(await page.evaluate(() => opens), 2);
  // A fresh permission decision can be delayed or revoked while returning.
  await page.locator('#conversationStart').click(); await listening();
  await visibility(true);
  await page.evaluate(() => {
    window.permissionChecks = [];
    navigator.permissions.query = () => new Promise(resolve => permissionChecks.push(resolve));
  });
  await visibility(false); await visibility(true); await visibility(false);
  await page.evaluate(() => permissionChecks.shift()({ state: 'granted' }));
  assert.equal(await page.evaluate(() => captureActive()), false, 'a late grant cannot reopen on a newer visibility cycle');
  await page.evaluate(() => permissionChecks.shift()({ state: 'denied' }));
  await visibility(false); await page.clock.runFor(100);
  assert.equal(await page.evaluate(() => opens), 3, 'revoked permission consumes the visibility resume');
  // Exercise the mounted Family controls separately from the visibility suspension.
  for (const scenario of ['ended', 'suspended', 'pause', 'hidden', 'permission', 'selection', 'timeout']) {
    const fixture = await context.newPage();
    // The explicit pause check above persisted its intent. Isolate the new device scenarios.
    await fixture.addInitScript(() => localStorage.removeItem('household.space.family.microphoneWanted'));
    await fixture.goto(origin + '/fixture');
    const state = () => fixture.locator('#conversationPresence').getAttribute('data-state');
    await fixture.waitForFunction(() => document.getElementById('conversationPresence')?.dataset.state === 'listening');
    const before = sessions.size, plays = await fixture.evaluate(() => playbackCount);
    await fixture.clock.install();
    await fixture.evaluate(code => deviceFault(code), scenario === 'suspended' ? 'VOICE_CONTEXT_PAUSED' : 'VOICE_DEVICE_DISCONNECTED');
    assert.equal(await state(), 'recovering'); assert.equal(await fixture.evaluate(() => captureActive()), false);
    if (scenario === 'pause') await fixture.locator('#conversationStart').click();
    if (scenario === 'hidden') await fixture.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    if (scenario === 'permission') await fixture.evaluate(() => { navigator.permissions.query = async () => ({ state: 'denied' }); });
    if (scenario === 'selection') await fixture.evaluate(() => { AgentXVoiceSettings.inputDevice = () => 'other-synthetic-headset'; });
    if (scenario === 'timeout') await fixture.evaluate(() => { navigator.permissions.query = () => new Promise(resolve => { window.lateGrant = resolve; }); });
    await fixture.clock.runFor(2100);
    if (scenario === 'ended' || scenario === 'suspended') {
      await fixture.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
      assert.equal(await fixture.evaluate(() => lastInput), 'synthetic-headset');
      assert.equal(await fixture.evaluate(() => playbackCount), plays, 'no second greeting');
      heard = 'Hey Nestor, explique la pluie'; await fixture.evaluate(() => say());
      assert.match(submissions.at(-1), /explique la pluie/i);
      assert.equal(await state(), 'listening');
    } else {
      if (scenario === 'timeout') {
        await fixture.clock.runFor(3100); await fixture.evaluate(() => lateGrant({ state: 'granted' }));
      }
      assert.equal(await state(), ['pause', 'hidden'].includes(scenario) ? 'paused' : 'error');
      assert.equal(await fixture.evaluate(() => opens), 1);
    }
    assert.equal(sessions.size, before);
    await fixture.close();
  }
  await require('./fixtures/familyDeviceVisibility.cjs')({ context, origin, sessions, submissions,
    ask: (fixture, text) => { heard = text; return fixture.evaluate(() => say()); } });
  const scene = await context.newPage();
  scene.on('pageerror', error => errors.push(error.message));
  await scene.setViewportSize({ width: 390, height: 844 });
  await scene.goto(origin + '/fixture?scene');
  await scene.locator('.avatar-scene-actions .voice-help-trigger').click({ timeout: 6000 });
  assert.equal(await scene.locator('#voiceCommandHelp').isVisible(), true);
  await scene.keyboard.press('Escape');
  assert.equal(await scene.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await scene.close();
  await require('./fixtures/familyHermes.cjs')({ context, origin, sessions, personas,
    ask: (fixture, text) => { heard = text; return fixture.evaluate(() => say()); } });
  assert.deepEqual(errors,[]);
  console.log(JSON.stringify({ok:true,scope:'family',backend:'openclaw',familyHermes:true,liveModelCalls:0,submissions:submissions.length,errors}));
})().catch(error => { console.error(error.stack); process.exitCode=1; })
.finally(async () => { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); });
