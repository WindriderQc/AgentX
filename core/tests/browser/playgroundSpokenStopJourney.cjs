'use strict';

// Run with AGENTX_PLAYWRIGHT_MODULE set to Playwright when installed outside Core.
// The browser owns the real capture worklet, Playground chat and Web Audio player.
// A synthetic microphone feeds speech-shaped bursts. Only service responses are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');

const core = path.resolve(__dirname, '../..');
const question = 'Tell me three sentences.';
const clauses = ['Here is the first sentence.', 'Here is a second sentence long enough to form a separate spoken clause.', 'This third sentence should never play.'];
const host = { id: 'fixture', name: 'Fixture', url: 'http://127.0.0.1:11434', available: true, models: ['fixture'] };

function buildApp() {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(core, 'views'));
  app.locals.buildProductNavigation = require('../../../shared/productNavigation').buildProductNavigation;
  const deps = path.dirname(path.dirname(require.resolve('express/package.json')));
  require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, deps);
  app.use('/vendor/marked/18.0.11', express.static(path.join(deps, 'marked/lib')));
  app.use('/vendor/dompurify/3.4.17', express.static(path.join(deps, 'dompurify/dist')));
  app.use('/assets/household', express.static(path.join(core, 'surfaces/household/public')));
  app.use(express.static(path.join(core, 'public')));
  const source = fs.readFileSync(path.join(core, 'src/app.js'), 'utf8');
  const route = source.match(/const PLAYGROUND_VOICE_SCRIPTS =[\s\S]*?app\.get\('\/playground',[\s\S]*?\n\}\);/);
  assert.ok(route, 'Playground route and its voice assets are available');
  vm.runInNewContext(route[0], { app, isDemoProfile: () => false, agentxProfile: 'full' });
  app.get('/api/voix/player.js', (_req, res) => res.sendFile(path.resolve(core, '../integrations/voix/app/web/voice-audio.js')));
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas: [] } }));
  app.get('/api/ollama-hosts', (_req, res) => res.json({ data: { hosts: [host] } }));
  app.get('/api/models/all', (_req, res) => res.json([{ name: 'fixture', available: true }]));
  app.post('/api/chat/stream', express.json(), (req, res) => {
    const evidence = app.locals.evidence;
    evidence.messages.push(req.body.message);
    res.set('Content-Type', 'text/event-stream');
    assert.equal(req.body.channel, 'voice');
    const send = (event, data) => res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
    const voice = require('../../src/services/chat/playgroundVoice').createPlaygroundVoice({
      conversationFeatures: { playgroundVoice: 'en' }, message: req.body.message,
      onToken: content => send('token', { content }), onSpeech: data => send('speech', data)
    });
    voice.push(clauses[0] + '<sh');
    voice.push('ow kind="text" title="Details">Only the screen should show this sentence.</show>');
    voice.push('<show kind="code" title="Sample">if (a < b) return "```";</show>');
    voice.push('<show kind="table" title="Comparison">| A | B |\n| --- | --- |\n| 1 | 2 |</show>');
    voice.push('<show kind="secret">Synthetic hidden value</show>');
    for (const clause of clauses.slice(1)) voice.push(clause + ' ');
    // Keep the model stream open until voice Stop or the page closes it.
    res.once('close', () => { evidence.streamClosed = true; });
  });
  app.post('/api/voix/transcribe', express.raw({ type: () => true }), (req, res) => {
    assert.ok(req.body.includes(Buffer.from('RIFF')), 'the capture worklet produced WAV samples');
    const evidence = app.locals.evidence, stopping = evidence.messages.length > 0;
    if (stopping) evidence.stopCaptures++;
    res.json({ data: { text: stopping ? 'Stop, stop, stop !' : question, language: 'en' } });
  });
  app.post('/api/voix/synthesize/stream', express.json(), (req, res) => {
    app.locals.evidence.syntheses.push(req.body.text);
    const pcm = Buffer.alloc(16000 * 2 * 8); // One long buffer makes cutting it distinguishable from natural completion.
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(3000 * Math.sin(i * 2 * Math.PI * 211 / 16000)), 2 * i);
    const header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(pcm.length + 36, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40); res.type('audio/wav').send(Buffer.concat([header, pcm]));
  });
  app.use('/api', (_req, res) => res.json({ data: [] }));
  return app;
}

function installAudioFixture(disabled) {
  if (disabled) localStorage.setItem('agentx.playground.voice.v1', JSON.stringify({ interruption: false }));
  const sources = window.fixtureSources = [];
  const originalStart = AudioBufferSourceNode.prototype.start;
  AudioBufferSourceNode.prototype.start = function (...args) {
    const item = { stopped: false, ended: false, context: this.context };
    sources.push(item);
    const originalStop = this.stop.bind(this);
    this.stop = (...when) => { item.stopped = true; return originalStop(...when); };
    this.addEventListener('ended', () => { item.ended = true; }, { once: true });
    return originalStart.apply(this, args);
  };
  navigator.mediaDevices.getUserMedia = async () => {
    const context = new AudioContext(), oscillator = context.createOscillator(), level = context.createGain();
    const mic = context.createMediaStreamDestination();
    oscillator.frequency.value = 729;
    oscillator.connect(level).connect(mic);
    level.gain.value = 0;
    oscillator.start();
    await context.resume();
    const track = mic.stream.getAudioTracks()[0], read = track.getSettings.bind(track);
    track.getSettings = () => ({ ...read(), echoCancellation: true });
    window.speakIntoFixture = () => {
      const begin = context.currentTime + 0.04;
      level.gain.setValueAtTime(0.22, begin);
      level.gain.setValueAtTime(0, begin + 0.34);
    };
    return mic.stream;
  };
}

async function scenario(browser, server, app, disabled) {
  const evidence = app.locals.evidence = { messages: [], syntheses: [], stopCaptures: 0, streamClosed: false };
  const origin = 'http://127.0.0.1:' + server.address().port;
  const context = await browser.newContext();
  try {
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.addInitScript(installAudioFixture, disabled);
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/playground', { waitUntil: 'domcontentloaded' });
    const voice = page.locator('#voiceBtn');
    await voice.click();
    await page.waitForFunction(() => document.querySelector('#voiceBtn').dataset.state === 'listening');
    await page.evaluate(() => speakIntoFixture());
    await page.waitForFunction(() => window.fixtureSources.length > 0);
    assert.deepEqual(evidence.messages, [question]);
    assert.equal(evidence.syntheses[0], clauses[0]);
    assert.match(await page.locator('#chatWindow').textContent(), /Only the screen should show this sentence/);
    assert.equal((await page.locator('#chatWindow pre code').textContent()).trim(), 'if (a < b) return "```";');
    assert.deepEqual(await page.locator('#chatWindow table td').allTextContents(), ['1', '2']);
    assert.doesNotMatch(await page.locator('#chatWindow').textContent(), /<show|Synthetic hidden value/);
    await page.evaluate(() => speakIntoFixture());
    if (disabled) {
      await page.waitForTimeout(1200); // Beyond the interruption endpoint on an otherwise idle device.
      assert.equal(evidence.stopCaptures, 0, 'a saved microphone interruption opt-out is respected');
      assert.equal(await voice.getAttribute('data-state'), 'speaking');
      assert.match(await page.locator('#voiceStatus').textContent(), /spoken Stop is off/i);
      await voice.click();
    }
    await page.waitForFunction(() => window.fixtureSources.every(s => s.stopped && (s.ended || s.context.state === 'closed')), undefined, { timeout: 3500 }).catch(async error => {
      const nodes = await page.evaluate(() => fixtureSources.map(s => ({ stopped: s.stopped, ended: s.ended, context: s.context.state })));
      throw new Error('Scheduled speech remained active: ' + JSON.stringify({ ...evidence, nodes }), { cause: error });
    });
    const expected = disabled ? 'paused' : 'listening';
    await page.waitForFunction(state => document.querySelector('#voiceBtn').dataset.state === state, expected);
    await page.waitForTimeout(150);
    assert.deepEqual(evidence.messages, [question], 'Stop creates no new chat turn');
    assert.equal(evidence.streamClosed, true);
    assert.deepEqual(evidence.syntheses, clauses.slice(0, 2), 'one additional clause was prepared during playback');
    assert.equal(await page.evaluate(() => fixtureSources.length), 1, 'queued speech never reached the player');
    assert.ok(disabled || evidence.stopCaptures > 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ disabled, finalState: expected, ...evidence, playbackNodesStopped: 1 }));
  } finally { await context.close(); }
}

(async () => {
  const app = buildApp();
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  let browser;
  try {
    browser = await chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE,
      args: ['--autoplay-policy=no-user-gesture-required'] });
    await scenario(browser, server, app, false);
    await scenario(browser, server, app, true);
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
