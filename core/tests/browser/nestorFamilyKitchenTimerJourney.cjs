'use strict';

// Real Famille and Super Dad pages, a synthetic recognizer and a Core
// clock/store double. No model, microphone, private inputs or external request.
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const express = require('express');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { memoryMongoose } = require('../../surfaces/household/test/fixtures/kitchen-timer-memory.cjs');
const { registerKitchenTimer } = require('../../surfaces/household/family-kitchen-timer-routes');
const { createFamilyKitchenTimer } = require('../../src/services/familyKitchenTimer');
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public');
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
let now = 1_000_000, heard = '', browser, server;
const errors = [], voiceFrames = [], claims = [];
let completeVoice;
const voiceCompletion = new Promise(resolve => { completeVoice = resolve; });
const timer = createFamilyKitchenTimer({ mongoose: memoryMongoose(), now: () => now });
const family = harness({ packId: 'kidx_nestor', backend: 'agentx', kitchenTimer: timer,
  response: require('../../surfaces/household/test/fixtures/kitchen-timer-model.cjs').timerModel });
const personal = harness({ packId: 'personal_operator', backend: 'hermes', kitchenTimer: timer,
  conversationEnv: { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture' },
  hermesClient: async request => {
    const text = 'Je parle encore de la station spatiale.';
    request.onDelta(text);
    return { text, metadata: { model: 'synthetic-hermes' }, tools: { status: 'observed', receipts: [] } };
  } });
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>')
  .replace(/  <script src="\/assets\/household\/app.js[^\n]+/, '')
  .replace('</body>', '<script>(' + function () {
    document.addEventListener('DOMContentLoaded', async () => {
      if (!location.search.includes('avatar=1')) window.AvatarDock = undefined;
      Object.defineProperty(navigator, 'permissions', { configurable: true, value: { query: async () => ({ state: 'granted' }) } });
      window.NestorConversation.openAudio = async () => {
        const audio = { canInterrupt: false,
          listen(callback) { audio.utterance = callback; }, quiet() {}, close() {}, holdPlayback() {}, resumePlayback() {},
          async play(_bytes, signal, _review, _gain, { onScheduled } = {}) {
            onScheduled?.();
            if (!window.holdReply || !onScheduled || signal.aborted) return;
            window.holdReply = false;
            await new Promise(resolve => {
              const finish = () => {
                signal.removeEventListener('abort', finish);
                window.finishReply = null;
                resolve();
              };
              window.finishReply = finish;
              signal.addEventListener('abort', finish, { once: true });
            });
          }, async settle() {} };
        window.say = () => audio.utterance(new Blob(['speech']), {});
        return audio;
      };
      const alarm = new OfflineAudioContext(1, 48_000, 48_000);
      window.alarmScheduled = false;
      window.renderAlarm = () => alarm.startRendering();
      window.AudioContext = class {
        state = 'running'; currentTime = 0; destination = alarm.destination;
        createOscillator() { window.alarmScheduled = true; return alarm.createOscillator(); }
        createGain() { return alarm.createGain(); }
        async close() {}
      };
      const api = async (url, options = {}) => {
        const response = await fetch(url, { ...options, headers: { ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...options.headers } });
        const body = await response.json();
        if (!response.ok) throw Error(body.message || 'Fixture request failed');
        if (url === '/api/family/kitchen-timer') window.timerRead = body.data;
        return body.data;
      };
      try {
        const space = location.pathname === '/dad' ? 'personal' : 'family';
        await mountConversation({ app: document.getElementById('app'), api, esc: value => String(value ?? ''), space, autoStart: false });
        window.fixtureReady = true;
      } catch (error) { window.fixtureError = error.stack; }
    });
  }.toString() + ')();</script></body>');

(async () => {
  const app = express();
  app.post('/api/voix/transcribe', (_req, res) => res.json({ data: { text: heard } }));
  app.use(express.json());
  app.use('/assets/household', express.static(publicDir));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  if (process.env.AGENTX_TIMER_AVATAR_BUNDLE) {
    app.get('/api/household/avatar/llmx-face.js', (_req, res) => res.sendFile(path.resolve(process.env.AGENTX_TIMER_AVATAR_BUNDLE)));
  }
  app.get(['/panel', '/dad'], (_req, res) => res.type('html').send(html));
  const router = express.Router();
  registerKitchenTimer(router, { ...timer, claimAlert: async (id, surface) => {
    const result = await timer.claimAlert(id, surface);
    if (result.claimed) claims.push(surface);
    return result;
  } });
  app.use('/api/family', router);
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas,
    runtime: { defaultBackend: 'hermes', openclawConfigured: false, hermesConfigured: true } } }));
  app.get('/api/voice-personas/family/screen-pages', (_req, res) => res.json({ data: { destinations: [] } }));
  app.post('/api/voice-personas/family/sessions', (req, res) => {
    Object.assign(family.session, req.body, { defaultLanguage: 'fr' });
    res.status(201).json({ data: { session: family.session } });
  });
  app.post('/api/voice-personas/family/sessions/:sessionId/turns/text', async (req, res) => {
    if (req.body.channel === 'voice' && req.body.stream) {
      const write = res.write.bind(res);
      res.write = (data, ...args) => {
        const frame = JSON.parse(data);
        voiceFrames.push(frame);
        if (frame.type === 'done' || frame.type === 'error') completeVoice(frame);
        return write(data, ...args);
      };
    }
    await family.handle(req, res, 'child', { packId: family.pack.id, modeId: family.pack.defaultMode, scopeId: 'family', browser: true });
    if (!res.writableEnded) res.status(res.failure?.status || 200).json(res.failure || { data: res.payload });
  });
  app.post('/api/voice-personas/private/sessions', (req, res) => {
    Object.assign(personal.session, req.body, { defaultLanguage: 'fr' });
    res.status(201).json({ data: { session: personal.session } });
  });
  app.post('/api/voice-personas/private/sessions/:sessionId/turns/text', async (req, res) => {
    await personal.handle(req, res, 'private');
    if (!res.writableEnded) res.status(res.failure?.status || 200).json(res.failure || { data: res.payload });
  });
  app.use('/api', (req, res) => {
    if (req.path.endsWith('/recap/latest')) return res.json({ data: null });
    res.json({ data: { destinations: [], sessions: [], works: [], notes: [], active: 'primary', review: null } });
  });
  // Windows can hand port zero an HTTP port Chromium explicitly blocks.
  for (let attempt = 0; !server?.listening && attempt < 10; attempt++) {
    server = app.listen(49152 + Math.floor(Math.random() * 16384), '127.0.0.1');
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', error => error.code === 'EADDRINUSE' ? resolve() : reject(error));
    });
  }
  assert.ok(server?.listening, 'No high loopback port was available');
  const origin = 'http://127.0.0.1:' + server.address().port;
  browser = await chromium.launch({ headless: true,
...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
  const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  async function ready(page) {
    await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
    assert.equal(await page.evaluate(() => window.fixtureError), undefined);
    // This fixture asserts French copy; Auto can select English for short status text.
    await page.locator('#conversationLanguage input[value="fr"]').evaluate(input => {
      input.checked = true;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  await page.goto(origin + '/panel');
  await ready(page);
  const prompt = page.locator('#conversationMessage');
  const typed = async text => {
    await prompt.fill(text);
    await prompt.press('Enter');
  };
  await page.locator('#conversationStart').click();
  await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
  heard = 'Hey Nestor, mets deux minutes.';
  await page.evaluate(() => window.say());
  await page.locator('.family-kitchen-timer').waitFor({ state: 'visible' });
  const doneFrame = await Promise.race([voiceCompletion, new Promise((_, reject) =>
    setTimeout(() => reject(Error('No terminal Famille voice response')), 12000).unref())]);
  const timerFrame = voiceFrames.find(frame => frame.type === 'timer');
  assert.equal(doneFrame.type, 'done', JSON.stringify(doneFrame));
  assert.equal(timerFrame.timer.endsAt, now + 120000);
  assert.equal(doneFrame.data.tools.receipts.filter(row => row.outcome === 'started').length, 1);
  assert.match(doneFrame.data.reply.text, /2 minutes/);
  assert.equal(family.turns[0]?.channel, 'voice');
  await page.locator('#conversationStart').click();
  const panel = page.locator('.family-kitchen-timer');
  await panel.waitFor({ state: 'visible' });
  assert.match(await panel.innerText(), /Minuterie\s+02:00/i);
  assert.equal(family.sent.length, 2);
  assert.equal(family.sent[0].tools.some(tool => tool.function.name === "family_kitchen_timer"), true);
  const persistedId = (await timer.read()).id;
  now += 20_000;
  await page.reload();
  await ready(page);
  await panel.waitFor({ state: 'visible' });
  assert.match(await panel.innerText(), /01:40/);
  assert.equal((await timer.read()).id, persistedId);
  await typed('Combien il reste?');
  await page.getByText('Il reste 1 minute et 40 secondes.', { exact: true }).waitFor();
  await page.locator('#conversationStart').click();
  const presence = page.locator('#conversationPresence');
  await page.locator('#conversationPresence[data-state=listening]').waitFor();
  heard = 'Hey Nestor, parle-moi de la Station spatiale.';
  await page.evaluate(() => { window.holdReply = true; window.say(); });
  await page.waitForFunction(() => Boolean(window.finishReply));
  assert.equal(await presence.getAttribute('data-state'), 'speaking');
  now += 100_000;
  await page.clock.fastForward(101_000);
  await page.waitForFunction(() => window.alarmScheduled);
  async function hearThree(page) {
    const pulses = await page.evaluate(async () => {
      const clip = await window.renderAlarm();
      const samples = clip.getChannelData(0), block = clip.sampleRate / 100;
      let count = 0, inPulse = false;
      for (let start = 0; start < samples.length; start += block) {
        const peak = samples.subarray(start, start + block).reduce((max, n) => Math.max(max, Math.abs(n)), 0);
        if (peak > 0.4 && !inPulse) { count++; inPulse = true; }
        if (peak < 0.01) inPulse = false;
      }
      return count;
    });
    assert.equal(pulses, 3, 'Three loud pulses separated by silence');
  }
  await hearThree(page);
  assert.equal(await presence.getAttribute('data-state'), 'speaking');
  await page.evaluate(() => window.finishReply());
  await page.locator('#conversationPresence[data-state=listening]').waitFor();
  assert.deepEqual(claims, ['family']);
  assert.match(await panel.innerText(), /00:00/);
  await page.reload();
  await ready(page);
  await panel.waitFor({ state: 'visible' });
  await page.locator('#conversationMessage').click();
  await page.clock.fastForward(6_000);
  assert.equal(await page.evaluate(() => window.alarmScheduled), false);
  assert.deepEqual(claims, ['family']);
  now += 61_000;
  await page.clock.fastForward(61_000);
  await panel.waitFor({ state: 'hidden', timeout: 4000 });
  await page.reload();
  await ready(page);
  await page.waitForFunction(() => window.timerRead);
  const expired = await page.evaluate(() => window.timerRead);
  assert.equal(expired.id, persistedId);
  assert.equal(expired.state, 'finished');
  assert.equal(expired.alertClaimed, true);
  assert.equal(await panel.isVisible(), false);
  assert.equal(await page.evaluate(() => window.alarmScheduled), false);
  assert.deepEqual(claims, ['family']);
  await typed('Peux-tu mettre une minuterie de 30 secondes?');
  await page.getByText(/C’est parti\./).waitFor();
  await typed('Annule la minuterie.');
  await page.getByText('Minuterie annulée.', { exact: true }).waitFor();
  await panel.waitFor({ state: 'hidden' });
  assert.ok(family.sent.length >= 2);
  const owner = await context.newPage();
  owner.setDefaultTimeout(12000);
  owner.on('pageerror', error => errors.push(error.message));
  await owner.clock.install();
  await owner.goto(origin + '/dad');
  await ready(owner);
  await owner.locator('#conversationStart').click();
  const ownerListening = owner.locator('#conversationPresence[data-state=listening]');
  await ownerListening.waitFor();
  heard = 'Nestor, pars une minuterie de trente secondes.';
  await owner.evaluate(() => window.say());
  const ownerTimer = owner.locator('.family-kitchen-timer');
  await ownerTimer.waitFor();
  await owner.getByText('C’est parti. Il reste 30 secondes.', { exact: true }).waitFor();
  await ownerListening.waitFor();
  assert.equal(personal.session.backend, 'hermes');
  assert.equal(personal.turns[0]?.channel, 'voice');
  const shared = await timer.read();
  assert.equal(shared.endsAt, now + 30_000);
  assert.equal(shared.alertPriority.surface, 'personal');
  await page.clock.fastForward(6000);
  await panel.waitFor({ state: 'visible' });
  assert.equal(await panel.count(), 1);
  assert.equal(await ownerTimer.count(), 1);
  const mirror = await context.newPage();
  await mirror.goto(origin + '/panel');
  await ready(mirror);
  const readAfterReload = mirror.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/family/kitchen-timer' && response.status() === 200);
  await mirror.reload({ waitUntil: 'domcontentloaded' });
  await ready(mirror);
  const mirrorTimer = mirror.locator('.family-kitchen-timer');
  await mirrorTimer.waitFor();
  assert.equal(await mirrorTimer.count(), 1);
  const { data: restored } = await (await readAfterReload).json();
  assert.equal(restored.id, shared.id);
  assert.equal(restored.endsAt, shared.endsAt);
  // Each tab interpolates between Core reads on its own monotonic clock.
  for (const card of [ownerTimer, mirrorTimer]) {
    assert.match(await card.locator('strong').innerText(), /^00:(?:[012]\d|30)$/);
  }
  await mirror.close();
  heard = 'Parle-moi de la station spatiale.';
  await owner.evaluate(() => { window.holdReply = true; window.say(); });
  await owner.waitForFunction(() => Boolean(window.finishReply));
  now = shared.endsAt;
  await page.clock.fastForward(31_000);
  await page.locator('.family-kitchen-timer[data-state=finished]').waitFor();
  assert.equal(claims.filter(surface => surface === 'family').length, 1, 'Famille leaves the first claim to Super Dad');
  await owner.clock.fastForward(31_000);
  await owner.waitForFunction(() => window.alarmScheduled);
  await hearThree(owner);
  assert.equal(await owner.locator('#conversationPresence').getAttribute('data-state'), 'speaking');
  await owner.evaluate(() => window.finishReply());
  await ownerListening.waitFor();
  assert.deepEqual(claims, ['family', 'personal']);
  const noListener = await timer.perform({ action: 'start', seconds: 1 },
    { requestId: 'fixture-expired-without-listener', surface: 'personal' });
  now = noListener.timer.endsAt + 61_000;
  for (const [view, card] of [[page, panel], [owner, ownerTimer]]) {
    await view.reload();
    await ready(view);
    await view.waitForFunction(() => window.timerRead);
    const late = await view.evaluate(() => window.timerRead);
    assert.equal(late.id, noListener.timer.id);
    assert.equal(late.state, 'finished');
    assert.equal(late.alertClaimed, false);
    assert.equal(await card.isVisible(), false);
    assert.equal(await view.evaluate(() => window.alarmScheduled), false);
  }
  assert.deepEqual(claims, ['family', 'personal']);
  await typed('Mets une minuterie de 5 minutes.');
  await panel.waitFor({ state: 'visible' });
  await owner.clock.fastForward(6_000);
  await ownerTimer.waitFor({ state: 'visible' });
  await owner.close();
  const visual = await context.newPage();
  visual.on('pageerror', error => errors.push(error.message));
  await visual.goto(origin + '/panel?avatar=1');
  await ready(visual);
  if (process.env.AGENTX_TIMER_AVATAR_BUNDLE) {
    await visual.locator('.avatar-dock[data-renderer=face]').waitFor({ timeout: 30000 });
  }
  const output = process.env.AGENTX_TIMER_VISUAL_OUTPUT;
  if (output) fs.mkdirSync(output, { recursive: true });
  for (const [width, height] of [[1920, 1080], [390, 844]]) {
    await visual.setViewportSize({ width, height });
    await visual.locator('.avatar-dock[data-view=plein]').waitFor();
    await visual.waitForFunction(() => {
      const r = document.querySelector('.avatar-dock[data-view=plein]')?.getBoundingClientRect();
      return r && Math.abs(r.left) < 1 && Math.abs(r.width - innerWidth) < 1 && Math.abs(r.height - innerHeight) < 1;
    });
    const card = visual.locator('.family-kitchen-timer');
    await card.waitFor();
    assert.match(await card.innerText(), /Minuterie\s+0[45]:[0-5]\d/i);
    const layers = await card.evaluate(panel => {
      const bounds = node => node?.getBoundingClientRect();
      const r = bounds(panel);
      const overlaps = selector => [...document.querySelectorAll(selector)].some(node => {
        const other = bounds(node);
        return other.width && other.height && r.right > other.left && r.left < other.right && r.bottom > other.top && r.top < other.bottom;
      });
      return {
        top: Number(getComputedStyle(panel).zIndex) > Number(getComputedStyle(document.querySelector('.avatar-dock')).zIndex),
        fits: r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
        clear: !overlaps('.avatar-scene-clock, .avatar-scene-brain-badge, .avatar-scene-actions'),
        digits: parseFloat(getComputedStyle(panel.querySelector('strong')).fontSize),
        artworkClear: r.left >= innerWidth * .6 && r.bottom < innerHeight / 3,
        progress: getComputedStyle(panel.querySelector('.family-kitchen-timer-track'), '::before').width !== '0px'
      };
    });
    assert.deepEqual({ ...layers, digits: layers.digits >= (width > 700 ? 47 : 27) },
      { top: true, fits: true, clear: true, digits: true, artworkClear: true, progress: true });
    if (output) await visual.screenshot({ animations: 'disabled', path: path.join(output, 'famille-timer-' + width + '.png') });
  }
  await visual.close();
  assert.deepEqual(errors, []);
  console.log('PASS shared timer: Famille tool, Super Dad voice command with Hermes selected, shared countdown, three beeps during simulated speech, one claim per expiry, reload, cancel and avatar layout.');
})().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await browser?.close(); await new Promise(resolve => server ? server.close(resolve) : resolve()); });
