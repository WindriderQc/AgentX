'use strict';
// STATION_TEST_DIST=/path/to/GraphysX-Web/dist STATION_XR_EMULATOR=/path/to/iwer.min.js STATION_NESTOR_OUTPUT=/outside/checkout \
//   node core/tests/browser/stationNestorJourney.cjs [talk|ask]   (both by default)
// The shipped station, relayed by the shipped route, opens the shipped /dad page in its frame and
// drives the shipped voice loop, on a loopback origin. The microphone hears a made-up phrase; recognition,
// the model and speech are fixtures, and the headset is emulated. No model or installed service is called.
// Then he shows a picture and asks for a yes: an emulated finger answers the shipped card through the station.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { createScreenServices, screenPolicy } = require('../../surfaces/household/screen-services');
const { householdPage } = require('../../src/ui/productShell');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');

const { STATION_TEST_DIST, STATION_XR_EMULATOR, STATION_NESTOR_OUTPUT: output } = process.env;
if (!STATION_TEST_DIST || !STATION_XR_EMULATOR || !output) throw new Error('STATION_TEST_DIST, STATION_XR_EMULATOR and STATION_NESTOR_OUTPUT required');
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public'), dist = path.resolve(STATION_TEST_DIST);
if (path.resolve(output).startsWith(path.resolve(core, '..') + path.sep)) throw new Error('STATION_NESTOR_OUTPUT must be outside the checkout');
fs.mkdirSync(output, { recursive: true });
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const sessionsPath = '/api/voice-personas/private/sessions';
const seen = { sessions: 0, heard: 0, turns: [], spoken: [], answers: [], pictures: [] };
const PICTURE = 'https://images.example.test/castor.png', TOKEN = randomUUID();
// A command longer than one page of the board: it must be read to its end.
const COMMAND = 'docker compose -f /srv/example/compose.yml up -d --no-deps example && \\\n' + Array.from({ length: 14 }, (_, i) => `  curl -fsS http://127.0.0.1:${8000 + i}/health && \\`).join('\n') + '\n  echo fini';
let asks = false, settle = null;
const POLICY = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'";

// A second and a half of voiced syllables, then silence, over and over: what the loop takes for a phrase.
function phrase(file, seconds = 7, from = 3) {
  const rate = 48000, samples = rate * seconds, wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + samples * 2, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) {
    const t = i / rate - from, spoken = t > 0 && t < 1.5, pitch = 130 + 25 * Math.sin(t * 5);
    const voice = spoken ? [1, 2, 3, 5, 8, 12].reduce((sum, n) => sum + Math.sin(2 * Math.PI * pitch * n * t) / n, 0) * (0.55 + 0.45 * Math.sin(t * 26)) : 0;
    wav.writeInt16LE(Math.round(Math.max(-1, Math.min(1, voice * 0.35 + (Math.random() - 0.5) * 0.002)) * 32000), 44 + i * 2);
  }
  fs.writeFileSync(file, wav); return file;
}

function serve(upstream) {
  const app = express(), sessions = new Map(), json = express.json();
  // What src/app.js sets on every page, before the two routes loosen it.
  app.use((_req, res, next) => { res.set({ 'X-Frame-Options': 'DENY', 'Content-Security-Policy': POLICY }); next(); });
  require('../../surfaces/diskx/station').register({ app, env: { STATION_MODULE_URL: upstream + '/station.html' } });
  app.use(screenPolicy(createScreenServices({ app, env: {} })));
  app.locals.agentxProfile = 'full';
  app.get('/dad', householdPage(app, path.join(publicDir, 'index.html')));
  for (const name of ['voice-capture-worklet', 'voice-capture', 'browser-conversation'])
    app.get(`/assets/household/${name}.js`, (_req, res) => res.sendFile(path.join(core, 'public/js/voice', name + '.js')));
  app.use('/assets/household', express.static(publicDir));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.sendFile(path.join(core, '../integrations/voix/app/web/voice-audio.js')));
  app.post('/api/voix/transcribe', (req, res) => { req.resume(); seen.heard++; res.json({ text: 'Comment va la station ?', language: 'fr' }); });
  app.post('/api/voix/synthesize/stream', json, (req, res) => {
    seen.spoken.push(req.body.text);
    const rate = 24000, samples = rate * 2, pcm = Buffer.alloc(samples * 4);
    for (let i = 0; i < samples; i++) pcm.writeFloatLE(Math.sin(i * Math.PI / 40) * 0.2, i * 4);
    res.type('application/x-ndjson');
    res.write(JSON.stringify({ type: 'meta', protocol: 'voix-pcm-v1', encoding: 'f32le', channels: 1, sample_rate: rate }) + '\n');
    res.write(JSON.stringify({ type: 'audio', sequence: 1, samples, pcm: pcm.toString('base64') }) + '\n');
    res.end(JSON.stringify({ type: 'done', frames: 1, samples }) + '\n');
  });
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas, runtime: { defaultBackend: 'hermes', hermesConfigured: true, openclawConfigured: false } } }));
  app.get('/api/voice-personas/private/agents', (_req, res) => res.json({ data: { agents: [] } }));
  app.post(sessionsPath, json, (req, res) => {
    seen.sessions++;
    const session = { ...req.body, sessionId: randomUUID(), persona: personas.find(row => row.id === req.body.personaId), status: 'active', turnCount: 0 };
    sessions.set(session.sessionId, session); res.status(201).json({ data: { session } });
  });
  app.post(sessionsPath + '/:id/turns/text', json, (req, res) => {
    const session = sessions.get(req.params.id); session.turnCount++; seen.turns.push(req.body.text);
    if (asks) {
      const line = row => res.write(JSON.stringify(row) + '\n'), activity = row => line({ type: 'status', phase: 'activity', activity: row });
      res.type('application/x-ndjson');
      line({ type: 'show', block: { id: 'b1', kind: 'image', source: 'web', title: 'Un castor', body: 'castor', status: 'found', image: { url: PICTURE, origin: '', originTitle: '', sourceLabel: 'Internet' } } });
      activity({ kind: 'approval', agentId: 'nestor', approval: { id: 'ask-1', sequence: 1, token: TOKEN, command: COMMAND, description: 'Redémarrer un service', runsOn: 'UGExemple',
        choices: ['deny', 'once', 'always'], remainingMs: 300000, truncated: false } });
      settle = () => { activity({ kind: 'approval_settled', approvalId: 'ask-1' }); res.end(JSON.stringify({ type: 'done', data: { session, traceId: randomUUID(), reply: { text: 'C’est fait.' }, routing: { backend: session.backend } } }) + '\n'); };
      return;
    }
    setTimeout(() => res.type('application/x-ndjson').end(JSON.stringify({ type: 'done', data: { session, traceId: randomUUID(),
      reply: { text: 'La station va bien.' }, routing: { backend: session.backend } } }) + '\n'), 1200);
  });
  app.post(sessionsPath + '/:id/approval', json, (req, res) => { seen.answers.push(req.body); res.json({ data: { state: 'accepted' } }); setTimeout(() => settle?.(), 800); });
  app.get('/api/voice-personas/private/visuals/web', (req, res) => { seen.pictures.push(req.query.url); res.type('svg').send('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600"><rect width="900" height="600" fill="#2f6f8f"/><circle cx="450" cy="330" r="190" fill="#8a5f3c"/></svg>'); });
  app.get(sessionsPath + '/:id/work', (_req, res) => res.json({ data: { items: [], cursor: 0, hasMore: false } }));
  app.use('/api', (_req, res) => res.json({ status: 'success', data: { destinations: [], sessions: [], works: [], notes: [], items: [], satellites: [], active: 'primary', review: null } }));
  return app;
}

(async () => {
  const servers = [], errors = [];
  const listen = app => new Promise(resolve => { const server = app.listen(0, '127.0.0.1', () => resolve('http://127.0.0.1:' + server.address().port)); servers.push(server); });
  const launch = wav => chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      '--use-file-for-fake-audio-capture=' + wav] });
  let browser = await launch(phrase(path.join(output, 'phrase.wav')));
  try {
    const origin = await listen(serve(await listen(express().use(express.static(dist)))));
    const visit = async (width, height) => {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: 'block' });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage(); page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript({ content: fs.readFileSync(STATION_XR_EMULATOR, 'utf8') + `
      ;if (window.top === window) { const device = new IWER.XRDevice(IWER.metaQuest3 ?? IWER.metaQuest2); device.installRuntime({ forceInstall: true }); device.stereoEnabled = false; window.testHeadset = device; }
      window.violations = []; document.addEventListener('securitypolicyviolation', event => window.violations.push([event.effectiveDirective, event.blockedURI]));` });
    return page;
    };
    let page;
    const part = process.argv[2] || 'all';
    if (part !== 'ask') {
    page = await visit(1000, 560);
    await page.goto(origin + '/station?live=core&intro=0&view=station');
    const nestor = () => page.evaluate(() => window.graphysxStation.state().nestor);
    const mood = (...wanted) => page.waitForFunction(moods => moods.includes(window.graphysxStation.state().nestor.mood), wanted, { polling: 50 });
    await page.waitForFunction(() => window.graphysxStation?.state().nestor);
    assert.equal(page.frames().length, 1, 'his page is not opened before it is asked for');
    assert.equal((await nestor()).mood, 'off');

    // On the page: one press opens his page, then the microphone.
    await page.click('#station-nestor');
    await mood('coming', 'listening', 'hearing', 'speaking');
    await mood('speaking'); // His greeting, or the answer to the fake microphone's beep.
    const frame = page.frames().find(row => row.url().includes('/dad?view=station'));
    assert.ok(frame, 'the conversation is the personal page itself');
    assert.equal(await frame.evaluate(() => document.querySelectorAll('canvas').length), 0, 'no face, sky or photos behind the headset');

    // In the headset the conversation goes on: heard, thought about, answered.
    await page.click('#station-enter');
    await page.waitForFunction(() => window.graphysxStation.state().xr === 'active');
    await mood('thinking'); await page.screenshot({ path: path.join(output, 'nestor-thinking.png') });
    await mood('speaking'); await page.screenshot({ path: path.join(output, 'nestor-speaking.png') });
    assert.ok(seen.turns.length >= 1 && seen.turns.every(text => text === 'Comment va la station ?'));
    assert.ok(seen.spoken.some(text => text.includes('La station va bien')));
    assert.equal(seen.sessions, 1, 'one session, one voice loop');
    assert.equal((await nestor()).shown, true);

    // The visit ends: the microphone closes with it.
    await page.evaluate(() => window.testHeadset.activeSession?.end());
    await mood('off');
    assert.equal(await frame.evaluate(() => document.getElementById('conversationPresence').dataset.state), 'paused');
    // The button's words follow at the page's next frame.
    await page.waitForFunction(() => /Parler à Nestor/.test(document.getElementById('station-nestor').textContent), null, { timeout: 3000 });
    const turns = seen.turns.length;
    await page.waitForTimeout(2500);
    assert.equal(seen.turns.length, turns, 'nothing is heard once closed');
    // And opens again, in the same conversation.
    await page.click('#station-nestor'); await mood('listening', 'hearing', 'speaking');
    assert.equal(seen.sessions, 1);
    for (const row of page.frames()) assert.deepEqual(await row.evaluate(() => window.violations), [], row.url());

    }
    if (part !== 'talk') {
    // One phrase, then a long silence: a word said while he waits would stop the turn and withdraw the request.
    await browser.close(); asks = true;
    browser = await launch(phrase(path.join(output, 'once.wav'), 120, 16));
    page = await visit(800, 600);
    await page.goto(origin + '/station?live=core&intro=0');
    await page.waitForFunction(() => window.graphysxStation?.state().nestor);
    await page.click('#station-nestor');
    await page.waitForFunction(() => ['listening', 'hearing', 'speaking'].includes(window.graphysxStation.state().nestor.mood));
    await page.evaluate(() => { window.testHeadset.primaryInputMode = 'hand'; });
    await page.click('#station-enter');
    await page.waitForFunction(() => window.graphysxStation.state().xr === 'active');
    const board = () => page.evaluate(() => window.graphysxStation.state().nestorBoard);
    await page.waitForFunction(() => window.graphysxStation.state().nestorBoard?.asked, null, { timeout: 40000 });
    await page.waitForFunction(() => window.graphysxStation.state().nestorBoard.picture?.drawn);
    assert.deepEqual(seen.pictures, [PICTURE], 'his picture, read through Core');
    await page.screenshot({ path: path.join(output, 'nestor-asks.png') });
    // The right hand, moved until its fingertip is on a button, or this far in front of it.
    const reach = (id, away) => page.evaluate(async ([id, away]) => {
      for (let step = 0; step < 12; step++) {
        const at = window.graphysxStation.nestorReach(id);
        if (!at?.finger) return false;
        const hand = window.testHeadset.hands.right, move = at.button.map((value, i) => value + (i === 2 ? away : 0) - at.finger[i]);
        if (Math.hypot(...move) < 0.001) return true;
        hand.position.set(hand.position.x + move[0], hand.position.y + move[1], hand.position.z + move[2]);
        await new Promise(done => setTimeout(done, 120));
      }
      return false;
    }, [id, away]);
    const touch = async (id, ms) => { assert.ok(await reach(id, 0.09), id); assert.ok(await reach(id, 0), id); await page.waitForTimeout(ms); };
    assert.ok((await board()).pages > 1, 'a long command takes several pages');
    await touch('once', 3000);
    assert.deepEqual(seen.answers, [], 'not allowed before it is read to its end');
    for (let left = (await board()).pages - 1; left > 0; left--) await touch('more', 150);
    assert.equal((await board()).page, (await board()).pages - 1);
    await touch('once', 500);
    assert.equal((await board()).holding, 'once');
    assert.ok(await reach('once', 0.09)); await page.waitForTimeout(1800);
    assert.deepEqual(seen.answers, [], 'let go too early');
    await touch('once', 700);
    await page.evaluate(() => { window.testHeadset.hands.right.connected = false; }); await page.waitForTimeout(400);
    await page.evaluate(() => { window.testHeadset.hands.right.connected = true; }); await page.waitForTimeout(2600);
    assert.deepEqual(seen.answers, [], 'a hand lost on the way, and back on the button, answers nothing');
    // A picture of the headset's view takes its time: the finger stays meanwhile.
    await touch('once', 300); await page.screenshot({ path: path.join(output, 'nestor-holding.png') }); await page.waitForTimeout(2200);
    assert.deepEqual(seen.answers.map(({ approvalId, token, choice }) => ({ approvalId, token, choice })), [{ approvalId: 'ask-1', token: TOKEN, choice: 'once' }]);
    await page.screenshot({ path: path.join(output, 'nestor-answered.png') });
    await page.waitForFunction(() => !window.graphysxStation.state().nestorBoard.asked);
    await page.waitForTimeout(2500); assert.equal(seen.answers.length, 1, 'once');
    for (const row of page.frames()) assert.deepEqual(await row.evaluate(() => window.violations), [], row.url());
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, part, sessions: seen.sessions, heard: seen.heard, turns: seen.turns.length, spoken: seen.spoken.length, answers: seen.answers.length, physicalHeadset: false }));
  } catch (error) {
    console.error('seen', JSON.stringify(seen), 'page errors', errors);
    for (const context of browser.contexts()) for (const page of context.pages()) {
      await page.screenshot({ path: path.join(output, 'failed.png') }).catch(() => {});
      for (const row of page.frames()) console.error(row.url(), JSON.stringify(await row.evaluate(() => ({ nestor: window.graphysxStation?.state().nestor, xr: window.graphysxStation?.state().xr, board: window.graphysxStation?.state().nestorBoard, bridge: window.AgentXStationVoice?.read(), picture: window.AgentXStationVoice?.picture(), violations: window.violations })).catch(String)));
    }
    throw error;
  } finally {
    await browser.close();
    for (const server of servers) { server.closeAllConnections(); server.close(); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
