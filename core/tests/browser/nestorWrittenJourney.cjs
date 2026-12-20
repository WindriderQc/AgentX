'use strict';

// Production page, parser, written transport and renderer; synthetic model,
// speech and API fixtures only. No native instance, inference or GPU calls.
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
const assert = require('node:assert/strict'), crypto = require('node:crypto');
const root = path.resolve(__dirname, '../../..');
const report = process.env.NESTOR_WRITTEN_REPORT_DIR;
if (!report || path.resolve(report) === root || path.resolve(report).startsWith(root + path.sep)) throw new Error('Set NESTOR_WRITTEN_REPORT_DIR outside the checkout.');
const { createReplyChannels, storedDisplay } = require('../../surfaces/household/reply-channels');
const { captureWritten } = require('../../src/services/conversations/writtenPresentation');
const written = require('../../public/js/conversation-written');
const body = 'Un détail utile qui reste entièrement disponible à l’écran. '.repeat(90) + 'DERNIER_DETAIL_UNIQUE';
const source = `Voici les points essentiels. <show kind="text" title="Explication complète">${body}</show> Dernière réserve.`;
const pauseRequest = 'Fixture interrupted voice request';
const pauseAnswer = 'La réponse initiale reste disponible après la pause.';
const persona = { id: 'nestor', name: 'Nestor', version: 1, voice: { provider: 'voxcpm', source: 'instance', voices: { fr: 'gazz', en: 'gazz' } } };
const sessions = new Map(), calls = [], speech = [], errors = [];
const reader = { id: 'observer', name: 'Observer', alias: 'Test Reader', network: true,
  voice: { source: 'instance', provider: 'voxcpm', voices: { fr: 'specialist' } } };
let finishReader, finishConsultation;
let fixtureExecutions = 0;
const mime = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.svg': 'image/svg+xml' };
function wav(seconds = 0.25) {
  const pcm = Buffer.alloc(48000 * seconds), header = Buffer.alloc(44);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(2000 * Math.sin(i * 2 * Math.PI * 220 / 24000)), i * 2);
  header.write('RIFF'); header.writeUInt32LE(pcm.length + 36, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24); header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://fixture'), p = url.pathname;
    const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ ok: true, data: value })); };
    if (p.startsWith('/api/')) {
      const raw = Buffer.concat(await Array.fromAsync(req));
      const input = req.headers['content-type']?.includes('application/json') && raw.length ? JSON.parse(raw) : {};
      calls.push({ path: p, method: req.method, channel: input.channel, lookup: url.searchParams.get('turnId') || undefined });
      if (p === '/api/voix/player.js') { res.setHeader('Content-Type', 'text/javascript'); return res.end(fs.readFileSync(root + '/integrations/voix/app/web/voice-audio.js')); }
      if (p === '/api/voice-personas/catalog') return json({ personas: [persona], runtime: { defaultBackend: 'agentx', openclawConfigured: false } });
      if (p === '/api/voice-personas/private/agents') return json({ agents: [{ id: 'main', name: 'Main', personalNotes: true }] });
      if (p === '/api/voix/catalog') return json({ providers: [{ id: 'voxcpm', name: 'Pocket TTS', available: true }],
        voices: ['fr', 'en'].map(language => ({ id: 'gazz', name: 'Gazz', provider: 'voxcpm', language, available: true })) });
      if (p === '/api/household/avatar/llmx-face.js') { res.statusCode = 503; return json({ error: 'Avatar is absent in this fixture' }); }
      if (p.endsWith('/synthesize/stream')) { speech.push(input.text); res.setHeader('Content-Type', 'audio/wav');
        res.setHeader('X-Voix-Provider', 'voxcpm'); res.setHeader('X-Voix-Voice', input.voice); res.setHeader('X-Voix-Language', 'fr');
        return res.end(wav(input.text === pauseAnswer ? 2 : undefined)); }
      if (p.endsWith('/transcribe')) return json({ text: pauseRequest, language: 'fr', detectedLanguage: 'fr' });
      if (p.includes('conversation-preferences')) return json({ revision: 0, preferences: {} });
      if (p.endsWith('/sessions/recap/latest')) return json({ recap: null });
      if (p.endsWith('/sessions/recent')) return json({ sessions: [...sessions.values()].map(({ session }) => session).reverse() });
      if (p === '/api/voice-personas/private/sessions' && req.method === 'POST') {
        const session = { ...input, sessionId: crypto.randomUUID(), label: 'Written journey', packId: 'personal_operator',
          scopeId: 'personal', modeId: 'personal', agentId: 'main', backend: 'agentx', status: 'active', persona,
          turnCount: 0, createdAt: new Date().toISOString(), voice: input.voice || {} };
        sessions.set(session.sessionId, { session, turns: [] }); return json({ session });
      }
      const match = /\/private\/sessions\/([^/]+)(.*)/.exec(p), state = match && sessions.get(match[1]);
      if (state && match[2] === '/history') {
        if (url.searchParams.has('turnId')) {
          const turn = state.turns.find(row => row.clientTurnId === url.searchParams.get('turnId'));
          return json({ turn });
        }
        return json({ session: state.session, turns: state.turns, policy: { maximumDisplayedTurns: 100 } });
      }
      if (state && match[2] === '/voice-timings') {
        const turn = state.turns.find(row => row.clientTurnId === input.turnId);
        if (turn) turn.voiceTimings = input.timings;
        return json({ turnId: input.turnId, voiceTimings: turn?.voiceTimings });
      }
      if (state && match[2] === '/turns/text') {
        if (input.text === 'Fixture replay request') { const previous = state.turns.at(-1); res.statusCode = 202;
          return json({ traceId: previous.traceId, reply: { text: previous.replyText, language: 'fr' } }); }
        fixtureExecutions++;
        res.setHeader('Content-Type', 'application/x-ndjson');
        const event = (type, value = {}) => res.write(JSON.stringify({ type, ...value }) + '\n');
        const direct = input.text === 'Observer, vérifie.', delegated = input.text === 'Nestor, consulte Observer.';
        if (direct) {
          event('speaker', { speaker: { agentId: reader.id, personaId: reader.id, name: reader.name }, presentation: reader });
          await new Promise(resolve => { finishReader = resolve; });
        }
        if (delegated) {
          event('status', { phase: 'consultation_requested', name: reader.name });
          await new Promise(resolve => { finishConsultation = resolve; });
        }
        const channels = createReplyChannels({ onWritten: value => event('written', value),
          onShowStart: () => { if (input.channel === 'voice') event('say_boundary'); },
          onSay: delta => event('delta', { delta }), onShow: block => event('show', { block }) });
        const text = direct ? 'Voici mon diagnostic.' : delegated ? 'Voici son diagnostic.' : input.text === pauseRequest ? pauseAnswer : source;
        for (let i = 0; i < text.length; i += 31) channels.push(text.slice(i, i + 31));
        const parsed = channels.end(), traceId = crypto.randomUUID();
        const presentation = captureWritten({ draft: parsed.written, traceId });
        const turn = { ...presentation, traceId, clientTurnId: input.turnId, inputText: input.text, sessionId: state.session.sessionId,
          channel: input.channel, outcome: 'completed', textRetention: 'full', speechLanguage: 'fr',
          replyText: parsed.say, display: storedDisplay(parsed.display), createdAt: new Date().toISOString() };
        state.turns.push(turn); state.session.turnCount++; state.session.lastTurnAt = turn.createdAt;
        event('say_end'); event('done', { data: { ...presentation, traceId, session: state.session,
          reply: { text: parsed.say, language: 'fr' }, display: parsed.display, continuity: {}, routing: {} } });
        return res.end();
      }
      return json({});
    }
    let file;
    if (p === '/dad') { res.setHeader('Content-Type', 'text/html'); return res.end(fs.readFileSync(root + '/core/surfaces/household/public/index.html', 'utf8')
      .replace('<!-- product-navigation -->', '<nav><span id="runtimePill"></span></nav>')); }
    if (p.startsWith('/assets/household/')) file = root + '/core/surfaces/household/public/' + p.slice('/assets/household/'.length);
    else file = root + '/core/public' + p;
    if (fs.existsSync(file) && fs.statSync(file).isFile()) { res.setHeader('Content-Type', mime[path.extname(file)] || 'application/octet-stream'); return res.end(fs.readFileSync(file)); }
    res.statusCode = 404; res.end('Missing fixture asset');
  } catch (error) { res.statusCode = 500; res.end(error.stack); }
});

(async () => {
  fs.mkdirSync(report, { recursive: true });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port, browser = await chromium.launch({ headless: true,
    ...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }),
    args: ['--autoplay-policy=no-user-gesture-required'] });
  let page;
  try {
    const context = await browser.newContext();
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await context.addInitScript(() => {
      localStorage.setItem('household.avatar.personal.layout', 'cache');
      localStorage.setItem('household.conversation.preferences.v2', JSON.stringify({ personaId: 'nestor', profiles: { nestor: { language: 'fr' } } }));
      navigator.permissions.query = async () => ({ state: 'prompt' });
      window.captureCalls = 0;
      navigator.mediaDevices.getUserMedia = async () => {
        window.captureCalls++;
        const audio = new AudioContext(), destination = audio.createMediaStreamDestination();
        const oscillator = audio.createOscillator(), gain = audio.createGain();
        gain.gain.value = 0; oscillator.connect(gain); gain.connect(destination); oscillator.start(); await audio.resume();
        window.fixtureSay = () => { gain.gain.value = 0.06; setTimeout(() => { gain.gain.value = 0; }, 650); };
        for (const track of destination.stream.getTracks()) track.addEventListener('ended', () => audio.close());
        return destination.stream;
      };
    });
    page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/dad'); await page.locator('#conversationMessage').waitFor();
    await page.locator('#conversationMessage').fill('Fixture typed request'); await page.locator('#conversationMessage').press('Enter');
    const transcript = page.locator('#conversationTranscript');
    await transcript.getByText('DERNIER_DETAIL_UNIQUE', { exact: false }).first().waitFor();
    await page.waitForFunction(() => document.querySelector('.written-reply-status')?.textContent === '');
    const expected = written.text([...sessions.values()][0].turns[0]);
    assert.equal(await transcript.locator('.written-reply-body').innerText(), expected);
    assert.equal((await transcript.innerText()).split('DERNIER_DETAIL_UNIQUE').length, 2);
    await page.evaluate(() => {
      const row = document.querySelector('.conversation-message.assistant'), saved = row._writtenTurn;
      WrittenReply.render(row, { ...saved, interrupted: true });
      const late = { ...saved, written: { ...saved.written, status: 'partial', segments: [{ kind: 'text', text: 'STALE_FRAGMENT' }] } };
      window.staleWrittenAccepted = WrittenReply.render(row, late);
    });
    assert.equal(await page.evaluate(() => window.staleWrittenAccepted), false);
    assert.match(await transcript.locator('.written-reply-status').innerText(), /Lecture interrompue/);
    assert.equal(await transcript.locator('.written-reply-body').innerText(), expected);
    await transcript.getByRole('button', { name: 'Copier la réponse' }).click();
    assert.equal((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n'), expected);
    await transcript.locator('summary').click(); assert.equal(await transcript.locator('.written-reply-body').isVisible(), false);
    await transcript.locator('summary').click();
    await transcript.screenshot({ path: report + '/complete-written-desktop.png' });
    await page.reload();
    await page.locator('#conversationResume button').first().click();
    await transcript.locator('.written-reply-body').waitFor();
    assert.equal(await transcript.locator('.written-reply-body').innerText(), expected);
    // The same complete source remains visible while the production voice loop
    // receives only its shorter speech projection through the existing adapter.
    await page.locator('#conversationStart').click();
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    await page.locator('#conversationMessage').fill('Fixture request during voice'); await page.locator('#conversationMessage').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.written-reply-body').length === 2);
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    const turns = [...sessions.values()][0].turns;
    assert.deepEqual(turns.map(turn => turn.channel), ['text', 'text'],
      'typing while listening stays a text input even when the answer is spoken');
    assert.ok(speech.some(text => text?.includes('points essentiels')));
    assert.ok(speech.every(text => !text?.includes('DERNIER_DETAIL_UNIQUE')));
    await page.locator('#conversationStart').click();
    await page.locator('#conversationMessage').fill('Fixture replay request'); await page.locator('#conversationMessage').press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('.written-reply-body').length === 3);
    assert.equal([...sessions.values()][0].turns.length, 2, 'a recovered reply uses a read, never another generation/write');
    assert.equal(await transcript.locator('.written-reply-body').last().innerText(), expected);
    await page.setViewportSize({ width: 390, height: 844 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false);
    await transcript.evaluate(node => { node.scrollTop = node.querySelector('.conversation-message.assistant:last-of-type').offsetTop; });
    await page.screenshot({ path: report + '/complete-written-mobile.png' });

    await page.locator('#conversationStart').click();
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    await page.evaluate(() => window.fixtureSay());
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'speaking');
    await page.locator('#conversationStart').click();
    assert.equal(turns.at(-1).inputText, pauseRequest);
    assert.equal(turns.at(-1).channel, 'voice', 'a microphone transcription is a voice input');
    const replay = transcript.getByRole('button', { name: 'Réécouter cette réponse', exact: true });
    await replay.waitFor();
    await page.reload();
    await page.locator('#conversationResume button').first().click();
    await replay.waitFor();
    assert.equal(await replay.count(), 1, 'only the interrupted voice answer is eligible after reload');
    const beforeReplay = calls.length, beforeSpeech = speech.length;
    await replay.click();
    await transcript.getByText('Relecture terminée.', { exact: true }).waitFor();
    assert.deepEqual(speech.slice(beforeSpeech), [pauseAnswer]);
    assert.deepEqual(calls.slice(beforeReplay).filter(row => row.method === 'POST').map(row => row.path),
      ['/api/voix/synthesize/stream']);
    assert.equal(await page.evaluate(() => window.captureCalls), 0, 'replay leaves the microphone closed');
    assert.equal(await page.locator('#conversationPresence').getAttribute('data-state'), 'paused');

    const failed = { ...turns.at(-1), outcome: 'failed', traceId: crypto.randomUUID(), clientTurnId: crypto.randomUUID() };
    turns.push(failed, { ...failed, written: undefined, replyText: '', traceId: crypto.randomUUID(), clientTurnId: crypto.randomUUID() });
    await page.reload();
    await page.locator('#conversationResume button').first().click();
    const failures = transcript.locator('[data-outcome="failed"]');
    await failures.nth(1).waitFor();
    assert.deepEqual(await failures.getByText('Échec de la réponse', { exact: true }).allTextContents(),
      ['Échec de la réponse', 'Échec de la réponse']);
    assert.equal(await failures.first().locator('summary').innerText(), 'Échec de la réponse');
    assert.equal(await failures.first().locator('.written-reply-body').innerText(), pauseAnswer);
    assert.equal(await failures.getByRole('button', { name: 'Réécouter cette réponse' }).count(), 0);

    // A gateway can lose the response even though Core has retained the turn.
    // Deliver only the failure or a partial stream to the production client.
    const input = page.locator('#conversationMessage');
    for (const failure of ['gateway', 'truncated', 'empty response', 'broken receipt']) {
      const start = calls.length, count = turns.length;
      await page.route('**/turns/text', async route => {
        const response = await route.fetch();
        if (failure === 'gateway') return route.fulfill({ status: 502, body: 'Gateway lost the response' });
        if (failure === 'empty response') return route.fulfill({ status: 204 });
        if (failure === 'broken receipt') return route.fulfill({ status: 202, body: '{"data":' });
        const partial = (await response.text()).split('\n').find(line => line.includes('"written"'));
        await route.fulfill({ response, body: partial + '\n' });
      }, { times: 1 });
      await input.fill('Fixture ' + failure); await input.press('Enter');
      await page.waitForFunction(() => document.querySelector('#conversationText button').disabled === false);
      assert.equal(turns.length, count + 1);
      const saved = turns.at(-1);
      assert.deepEqual(calls.slice(start).filter(row => row.lookup).map(row => row.lookup), [saved.clientTurnId], failure);
      assert.equal(calls.slice(start).filter(row => row.path.endsWith('/turns/text')).length, 1);
      assert.equal(await input.inputValue(), '');
      assert.equal(await transcript.locator('.written-reply-body').last().innerText(), expected);
      assert.equal(await transcript.locator('.conversation-message.assistant').last().getAttribute('data-turn'), saved.clientTurnId);
    }
    // Lose the stream after the first spoken clause and part of the next one.
    // The exact retained result must finish the original turn without a replay.
    const beforeVoice = { calls: calls.length, turns: turns.length, speech: speech.length, executions: fixtureExecutions };
    await page.locator('#conversationStart').click();
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    await page.route('**/transcribe', route => route.fulfill({ json: { ok: true,
      data: { text: 'Fixture voice recovery', language: 'fr', detectedLanguage: 'fr' } } }));
    await page.route('**/turns/text', async route => {
      const response = await route.fetch();
      const events = (await response.text()).trim().split('\n').map(line => JSON.parse(line));
      const boundary = events.findIndex(event => event.type === 'say_boundary');
      const cut = events.findIndex((event, index) => index > boundary && event.type === 'delta');
      assert.ok(boundary > 0 && cut > boundary);
      await route.fulfill({ response, body: events.slice(0, cut + 1).map(event => JSON.stringify(event)).join('\n') + '\n' });
    }, { times: 1 });
    const finished = page.waitForResponse(response => response.url().endsWith('/voice-timings')
      && response.request().postDataJSON().timings.playbackOutcome === 'completed');
    await page.evaluate(() => window.fixtureSay());
    await finished;
    await page.unroute('**/transcribe');
    const recovered = turns.at(-1), timings = recovered.voiceTimings, executions = fixtureExecutions - beforeVoice.executions;
    const sent = calls.slice(beforeVoice.calls).filter(row => row.path.endsWith('/turns/text'));
    const reads = calls.slice(beforeVoice.calls).filter(row => row.lookup);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].method, 'POST');
    assert.equal(sent[0].channel, 'voice');
    assert.equal(executions, 1);
    assert.equal(turns.length - beforeVoice.turns, 1, 'one retained turn');
    assert.deepEqual(reads.map(row => [row.method, row.lookup]), [['GET', recovered.clientTurnId]]);
    assert.deepEqual(speech.slice(beforeVoice.speech), ['Voici les points essentiels.', 'Dernière réserve.']);
    assert.equal(timings.playbackCounts.repeatedReplySegments, 0);
    assert.equal(timings.playbackCounts.replySegments, 2);
    assert.ok(Number.isFinite(timings.silenceMs) && Number.isFinite(timings.firstSignalOutput));
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    await page.locator('#conversationStart').click();
    const sends = calls.filter(row => row.path.endsWith('/turns/text')).length;
    await page.reload();
    await page.locator('#conversationResume button').first().click();
    const restored = transcript.locator(`.conversation-message.user[data-turn="${turns.at(-1).clientTurnId}"]`);
    await restored.waitFor();
    assert.match(await restored.innerText(), /Fixture voice recovery/);
    assert.match(await transcript.locator('.conversation-message.user').nth(-2).innerText(), /Fixture broken receipt/);
    assert.equal(speech.length, beforeVoice.speech + 2, 'reopening the retained conversation is silent');
    assert.equal(await transcript.locator('.written-reply-body').last().innerText(), expected);
    assert.equal(calls.filter(row => row.path.endsWith('/turns/text')).length, sends, 'reload only reads the saved session');

    // Playback happens after the answer is committed and rendered. Its failure
    // must not put the already answered request back in the composer.
    await page.locator('#conversationStart').click();
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    for (const outcome of ['cancelled', 'failed']) {
      const previous = speech.length;
      await page.route('**/turns/text', async route => {
        const response = await route.fetch();
        turns.at(-1).outcome = outcome;
        await route.fulfill({ response, body: JSON.stringify({ type: 'delta', delta: 'UNSPOKEN_FRAGMENT' }) + '\n' });
      }, { times: 1 });
      await input.fill('Fixture interrupted ' + outcome); await input.press('Enter');
      await transcript.getByText(outcome === 'cancelled' ? /Demande annulée|Request cancelled/ :
        /Échec de la réponse\. Consulte|Response failed\. Check/).last().waitFor();
      await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
      assert.deepEqual(speech.slice(previous), [], 'never synthesize an interrupted fragment or a terminal receipt');
      assert.equal(await input.inputValue(), '');
    }
    // Windows may have real local voices. Simulate a complete outage without using them.
    await page.evaluate(() => {
      window.originalSpeech = window.speechSynthesis;
      Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: null });
    });
    await page.route('**/synthesize/stream', route => route.fulfill({ status: 503, body: 'Synthetic audio outage' }));
    await input.fill('Fixture failed playback'); await input.press('Enter');
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'error');
    assert.equal(turns.at(-1).inputText, 'Fixture failed playback');
    assert.equal(await transcript.locator('.written-reply-body').last().innerText(), expected);
    assert.equal(await input.inputValue(), '', 'a playback error is not a rejected message');
    await page.unroute('**/synthesize/stream');
    await page.evaluate(() => Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: window.originalSpeech }));

    await page.route('**/turns/text', route => route.fulfill({ status: 502 }), { times: 1 });
    await page.route(/\/history\?turnId=/, route => route.fulfill({ status: 404 }), { times: 1 });
    await input.fill('Fixture uncertain request'); await input.press('Enter');
    await transcript.getByText(/Résultat incertain|Result unconfirmed/).waitFor();
    assert.equal(await input.inputValue(), '', 'no ambiguous request ready to resend on Enter');

    // Cancel the old read by leaving its conversation. Nothing may appear in
    // the new composer when the abandoned request settles.
    const read = page.waitForRequest(request => request.url().includes('/history?turnId='));
    await page.route('**/turns/text', route => route.fulfill({ status: 502, body: 'Gateway lost the response' }), { times: 1 });
    await input.fill('Fixture abandoned request'); await input.press('Enter');
    await read;
    await page.locator('#conversationNew').click();
    await page.waitForFunction(() => document.querySelector('#conversationText button').disabled === false);
    assert.equal(await input.inputValue(), '', 'no old message in the new conversation');
    assert.equal(await transcript.locator('.conversation-message').count(), 0);

    // Production conversation and TTS request bodies, synthetic routing and playback.
    const voices = [];
    page.on('request', request => {
      if (request.url().endsWith('/synthesize/stream')) {
        const { text, voice } = request.postDataJSON();
        voices.push([text, voice]);
      }
    });
    await page.locator('#conversationStart').click();
    const listening = () => page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'listening');
    await listening();
    voices.length = 0;
    const badge = page.locator('.conversation-live .reader-presence');
    await input.fill('Observer, vérifie.'); await input.press('Enter');
    await badge.waitFor();
    assert.equal(await badge.locator('small').innerText(), reader.alias);
    await badge.screenshot({ path: report + '/reader.png' });
    finishReader();
    await listening();
    await badge.waitFor({ state: 'hidden' });
    const notice = page.waitForRequest(req => req.url().endsWith('/synthesize/stream') && req.postDataJSON().text === 'Je vais consulter Observer.');
    await input.fill('Nestor, consulte Observer.'); await input.press('Enter');
    await notice;
    await badge.waitFor();
    assert.equal(await badge.locator('strong').innerText(), 'Nestor');
    await badge.screenshot({ path: report + '/consult.png' });
    await page.waitForFunction(() => document.getElementById('conversationPresence').dataset.state === 'thinking');
    finishConsultation();
    await listening();
    assert.deepEqual(voices, [['Voici mon diagnostic.', 'specialist'], ['Je vais consulter Observer.', 'gazz'], ['Voici son diagnostic.', 'gazz']]);
    await badge.waitFor({ state: 'hidden' });

    // Only the synthetic browser goes offline. Keep the real transport, fallback ladder
    // and device speech adapter, with synthetic voices and no audible output.
    await context.setOffline(true);
    const deviceSpeech = await page.evaluate(async () => {
      const supportsLocalFlag = typeof SpeechSynthesisVoice === 'function' && 'localService' in SpeechSynthesisVoice.prototype;
      const native = speechSynthesis.getVoices();
      const flags = native.map(voice => typeof voice.localService);
      const calls = [];
      const voices = [];
      Object.defineProperty(window, 'speechSynthesis', { value: Object.assign(new EventTarget(), {
        getVoices: () => voices,
        speak(item) {
          calls.push({ lang: item.voice?.lang, localService: item.voice?.localService });
          item.onstart();
          item.onend();
        }
      }) });
      window.SpeechSynthesisUtterance = class { constructor(text) { this.text = text; } };
      const transport = AgentXVoiceTransport.create();
      const ladder = AgentXSpeechLadder.createSpeechLadder({ request: transport.requestSpeech, deviceVoice: () => true });
      const signal = new AbortController().signal;
      const result = await ladder.speak({ text: 'Bonjour.', language: 'fr', choices: [{ provider: 'fixture' }] }, signal);
      const playback = NestorConversation.speakWithBrowser(result.browserSpeech, signal);
      voices.push({ lang: 'fr-CA', localService: false }, { lang: 'fr-FR', localService: true });
      speechSynthesis.dispatchEvent(new Event('voiceschanged'));
      await playback;
      return { offline: !navigator.onLine, supportsLocalFlag, flags, calls };
    });
    assert.equal(deviceSpeech.offline, true);
    assert.equal(deviceSpeech.supportsLocalFlag, true);
    assert.ok(deviceSpeech.flags.every(type => type === 'boolean'));
    assert.deepEqual(deviceSpeech.calls, [{ lang: 'fr-FR', localService: true }]);

    assert.deepEqual(errors, []);
    fs.writeFileSync(report + '/result.json', JSON.stringify({ passed: true, mode: 'synthetic CPU browser', voices,
      checks: ['typed complete answer', 'late fragment refused', 'playback interruption preserves source', 'copy and collapse', 'history reload', 'typed while listening', 'microphone channel', 'voice projection', '202 recovery without generation', 'mobile layout', 'exact interrupted answer replay with microphone closed', 'failed and empty answers visible without playback after reload'],
      recovery: ['lost gateway response', 'truncated stream', 'empty response', 'broken 202 receipt', 'reload without another send',
        'typed message retained after audio failure', 'unconfirmed result visible', 'no stale draft after leaving during recovery',
        'confirmed cancellation', 'unsaid fragments suppressed after a failed or cancelled turn'],
      voiceRecovery: { submissions: sent.length, executions, exactReads: reads.length, ...timings.playbackCounts,
        firstSignalOutput: timings.firstSignalOutput, replyEstimateMs: timings.silenceMs + timings.firstSignalOutput },
      calls, speech, deviceSpeech, errors }, null, 2));
    console.log(JSON.stringify({ passed: true, report }));
  } catch (error) {
    const state = page && await page.evaluate(() => ({ state: document.getElementById('conversationPresence')?.dataset.state,
      status: document.getElementById('conversationStatus')?.textContent })).catch(() => null);
    fs.writeFileSync(report + '/failure.json', JSON.stringify({ error: error.message, state, calls, speech, errors }, null, 2));
    if (page) await page.screenshot({ path: report + '/failure.png' }).catch(() => {});
    throw error;
  } finally { await browser.close(); await new Promise(resolve => server.close(resolve)); }
})().catch(error => { console.error(error); process.exitCode = 1; server.close(); });
