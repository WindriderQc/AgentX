'use strict';

// Real /dad page, frame policy and voice controls. The personal turn, microphone,
// recognizer and cross-origin player are fixtures. No live network or inference.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { readFileSync } = require('node:fs');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const { screenPolicy } = require('../../surfaces/household/screen-services');
const core = path.resolve(__dirname, '../..'), assets = path.join(core, 'surfaces/household/public');
const choices = [
  { id: 'abc_DEF-123', title: 'Synthetic lesson' },
  { id: 'xyz_ABC-456', title: 'Synthetic demonstration' },
  { id: 'Yt_demo-789', title: 'Synthetic field trip' }
];
const list = { id: 'b1', kind: 'video', title: '3 vidéos', body: 'les volcans', choices };
const watch = item => 'https://www.youtube.com/watch?v=' + item.id;
const direct = { id: 'b1', kind: 'video', title: choices[0].title, body: watch(choices[0]) };
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const submissions = [], recognitionContexts = [], errors = [];
const indirect = 'La trame sonore couvre nos voix, pourrais-tu la mettre en sourdine un instant ?';
let server, browser, heard;

// Runs inside the intercepted cross-origin embed. Only the player's public
// messages communicate its state to the conversation.
function playerFixture(volume) {
  const origin = new URLSearchParams(location.search).get('origin');
  const slider = document.querySelector('input[type=range]');
  const info = { currentTime: 52, duration: 120, playerState: 1, volume, muted: false };
  slider.valueAsNumber = info.volume;
  window.commands = [];
  window.addEventListener('message', event => {
    if (event.source !== parent || event.origin !== origin || typeof event.data !== 'string') return;
    const { event: type, id, channel, func, args } = JSON.parse(event.data);
    const reply = (event, info) => parent.postMessage(JSON.stringify({ event, id, channel, info }), origin);
    if (type === 'listening') {
      slider.oninput = () => {
        info.volume = slider.valueAsNumber;
        reply('infoDelivery', { volume: info.volume });
      };
      reply('initialDelivery', info);
      reply('onReady');
      document.body.dataset.ready = 'true';
    } else if (type === 'command' && ['pauseVideo', 'seekTo', 'playVideo', 'setVolume', 'mute', 'unMute'].includes(func)) {
      window.commands.push({ func, args });
      if (func === 'seekTo') info.currentTime = args[0];
      else if (func === 'setVolume') slider.valueAsNumber = info.volume = args[0];
      else if (func === 'mute' || func === 'unMute') info.muted = func === 'mute';
      else info.playerState = func === 'pauseVideo' ? 2 : 1;
      reply('infoDelivery', info);
      document.body.dataset.commandCount = window.commands.length;
    }
  });
}

function fixture() {
  const app = express();
  const html = readFileSync(path.join(assets, 'index.html'), 'utf8')
    .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>');
  app.use('/vendor/marked/:version', express.static(path.join(core, 'node_modules/marked/lib')));
  app.use('/vendor/dompurify/:version', express.static(path.join(core, 'node_modules/dompurify/dist')));
  app.get('/dad', (_req, res, next) => {
    res.set('Content-Security-Policy', "default-src 'self'; img-src 'self' data: blob: https:; style-src 'self' 'unsafe-inline'"); next();
  }, screenPolicy({ entries: [] }), (_req, res) => res.send(html));
  app.use('/assets/household', express.static(assets));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/api/household/avatar/llmx-face.js', (_req, res) => res.type('js').send(
    "customElements.define('llmx-face', class extends HTMLElement {connectedCallback(){this.dispatchEvent(new Event('llmx-face-ready'));}});"));
  app.post('/api/voix/transcribe', (req, res) => {
    recognitionContexts.push(req.get('X-AgentX-Recognition-Context') || null);
    res.json({ data: { text: heard } });
  });
  app.use(express.json());
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas, runtime: { defaultBackend: 'agentx' } } }));
  const sessions = '/api/voice-personas/private/sessions';
  app.post(sessions, (req, res) => res.json({ data: { session: { ...req.body, sessionId: randomUUID(), status: 'active', turnCount: 0 } } }));
  app.post(sessions + '/:id/turns/text', (req, res) => {
    submissions.push(req.body.text);
    if (req.body.text === indirect) {
      const card = require('../../src/services/presentationControl').target(req.body.screen[0]);
      assert.ok(card?.actions.includes('mute'));
      assert.equal(req.body.screen[0].paused, true, 'The current pause reaches the model turn');
      const { id, revision, player } = card;
      res.type('application/x-ndjson').write(JSON.stringify({ type: 'presentation-control', id, revision, player, action: 'mute' }) + '\n');
      return res.end(JSON.stringify({ type: 'done', data: { traceId: randomUUID(), reply: { text: 'Demandé.' }, display: [] } }) + '\n');
    }
    const block = req.body.text.endsWith('en plein écran') ? { ...list, fullscreen: true } : list;
    res.type('application/x-ndjson').write(JSON.stringify({ type: 'show', block }) + '\n');
    res.end(JSON.stringify({ type: 'done', data: { traceId: randomUUID(), reply: { text: 'Voici.' }, display: [block] } }) + '\n');
  });
  app.use('/api', (_req, res) => res.json({ data: { agents: [], destinations: [], sessions: [], works: [], notes: [], enabled: false } }));
  return app;
}

async function check(origin, viewport, scene) {
  const mobile = viewport.width < 600, turns = submissions.length, embeds = [];
  const context = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    if (url.origin === 'https://i.ytimg.com') {
      const index = choices.findIndex(item => url.pathname === '/vi/' + item.id + '/mqdefault.jpg');
      if (index < 0) return route.abort();
      return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 180">
        <rect width="320" height="180" fill="${['#5894ad', '#c58161', '#584b86'][index]}"/>
        <circle cx="${70 + 75 * index}" cy="48" r="27" fill="#ffe4ab"/><path d="M0 180L124 68H176L320 180Z" fill="#303547"/>
        <path d="M124 68H176L199 86L160 80L133 99L137 82L102 89Z" fill="#f59048"/></svg>` });
    }
    if (url.origin !== 'https://www.youtube-nocookie.com') return route.abort();
    embeds.push({ path: url.pathname, autoplay: url.searchParams.get('autoplay') === '1', referer: route.request().headers().referer });
    // A browser can decline automatic playback. Keep the player's own control reachable.
    return route.fulfill({ contentType: 'text/html', body:
      `<p>Player fixture</p><button>Lecture</button><input type="range" aria-label="Volume"><script>(${playerFixture})(${mobile ? 100 : 95});</script>` });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('household.space.personal.microphoneWanted', 'off'));
  await page.goto(origin + '/dad');
  await page.waitForFunction(() => window.AvatarDock?.current);
  await page.evaluate(scene => {
    if (!scene) AvatarDock.current.setMode('cache');
    NestorConversation.openAudio = async () => ({
      canInterrupt: false, listen(callback, start) { window.startPhrase = start; window.say = () => callback(new Blob(['speech']), {}); },
      quiet() {}, close() {}, holdPlayback() {}, resumePlayback() {}, async play() {}, async settle() {}
    });
  }, scene);
  const guard = await page.evaluate(({ direct, list }) => {
    const render = (block, options = {}) => DisplayBoard.render(block, { space: 'personal', ...options });
    const history = render({ ...list, autoplay: true }, { history: {} });
    for (const choices of [[], [{ id: '../redirect', title: 'Rejected' }], [null], [...list.choices, ...list.choices]]) {
      if (render({ ...list, choices })) throw new Error('Untrusted video choices reached the display');
    }
    const savedLink = render({ ...direct, autoplay: true }, { history: {} });
    const inert = [history, savedLink, render(list, { space: 'family' }),
      render(direct, { space: 'family' }), render({ ...direct, body: 'https://example.test/watch?v=abc_DEF-123' })];
    const external = inert.some(card => card?.querySelector('iframe, img[src]'));
    const before = AgentXPresentationObservation.observe(savedLink).player;
    savedLink.querySelector('.youtube-player button:not([hidden]):last-of-type').click();
    return { external, before, after: AgentXPresentationObservation.observe(savedLink).player, opened: savedLink.querySelector('iframe').src,
      saved: history.querySelectorAll('.youtube-choice').length, direct: render(direct).querySelector('iframe').src };
  }, { direct, list });
  assert.equal(guard.external, false, 'No player or thumbnails in Family, on a foreign URL or in history');
  assert.equal(guard.before, undefined);
  assert.equal(guard.after, 1, 'A fresh opening can receive the same controls, even for a saved link');
  assert.equal(guard.saved, choices.length);
  assert.equal(new URL(guard.direct).pathname, '/embed/' + choices[0].id);
  assert.equal(guard.opened, guard.direct, 'Opening a saved link never restores playback intent');
  assert.notEqual(new URL(guard.direct).searchParams.get('autoplay'), '1');

  const input = page.locator(scene ? '#avatarSceneMessage' : '#conversationMessage');
  const type = async text => { await input.fill(text); await input.press('Enter'); };
  const card = page.locator('.page-presentation article[data-kind=video]');
  const pauseObserved = async paused => {
    await page.waitForFunction(expected => {
      const card = document.querySelector('.page-presentation article[data-kind=video]');
      const row = AgentXPresentationObservation.observe(card);
      return expected ? row.paused === true : !Object.hasOwn(row, 'paused');
    }, paused);
  };
  const frame = card.locator('iframe'), options = card.locator('button.youtube-choice');
  const player = async (item, autoplay = false) => {
    await frame.contentFrame().getByText('Player fixture').waitFor();
    assert.equal(await frame.getAttribute('title'), item.title);
    assert.equal(/(?:^|;)\s*autoplay(?:\s|;|$)/.test(await frame.getAttribute('allow')), autoplay);
    assert.equal(await card.getByRole('link', { name: /ouvrir sur YouTube/i }).getAttribute('href'), watch(item));
  };
  await type('Montre-moi une vidéo sur les volcans' + (scene ? ' en plein écran' : ''));
  await options.last().waitFor();
  assert.equal(await options.count(), choices.length);
  for (const [index, choice] of choices.entries()) {
    const button = options.nth(index);
    const label = await button.innerText();
    assert.ok(label.includes(choice.title) && label.includes(String(index + 1)), label);
    const src = await button.locator('img').evaluate(async image => { await image.decode(); return image.src; });
    assert.equal(src, 'https://i.ytimg.com/vi/' + choice.id + '/mqdefault.jpg');
  }
  assert.equal(await frame.count(), 0);
  assert.equal(embeds.length, 0, 'Even a fullscreen request waits for a selection');
  await type('5');
  await type('Plein écran');
  assert.equal(await frame.count(), 0, 'Invalid numbers and fullscreen alone never select a video');
  assert.equal(await page.evaluate(() => !!document.fullscreenElement || document.documentElement.scrollWidth > innerWidth), false);
  await options.nth(2).click();
  await player(choices[2]);
  const manual = frame.contentFrame().locator('body[data-ready]');
  assert.deepEqual(await manual.evaluate(() => window.commands), [], 'Opening a player manually preserves its level');
  await page.waitForFunction(() => {
    const bounds = document.querySelector('.page-presentation article[data-kind=video] iframe')?.getBoundingClientRect();
    return bounds?.top >= 0 && bounds.bottom <= innerHeight + 1;
  });
  assert.equal(await frame.evaluate(el => el.allowFullscreen), true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  const expand = card.getByRole('button', { name: 'Plein écran', exact: true });
  const fullSize = async () => {
    const box = await frame.boundingBox();
    assert.ok(box.width >= viewport.width * .95 && box.height >= viewport.height * .8
      && box.y >= 0 && box.y + box.height <= viewport.height + 1, JSON.stringify({ viewport, box }));
  };
  if (!scene) await expand.click();
  await page.waitForFunction(() => !!document.fullscreenElement);
  await fullSize();
  await page.evaluate(() => document.exitFullscreen());
  await expand.waitFor();
  await card.getByRole('button', { name: 'Retour à la liste' }).click();
  await options.first().waitFor();
  assert.equal(await frame.count(), 0);

  // A voice command has no activation. The player must fill the window and
  // stay dismissible even when the browser rejects the native request.
  await page.evaluate(() => {
    Element.prototype.requestFullscreen = async () => { throw new DOMException('No user activation', 'NotAllowedError'); };
    document.getElementById('conversationStart').click();
  });
  const capture = async (text, expectedContext) => {
    const start = recognitionContexts.length;
    heard = text;
    await page.evaluate(() => window.say());
    if (expectedContext !== undefined) assert.deepEqual(recognitionContexts.slice(start), [expectedContext], text);
  };
  const say = async (text, expectedContext) => {
    await page.waitForFunction(() => window.say && document.querySelector('#conversationPresence').dataset.state === 'listening');
    await capture(text, expectedContext);
  };
  const exit = page.getByRole('button', { name: /quitter le plein écran/i });
  await say('Nestor, ouvre la deuxième', null);
  await player(choices[1]);
  assert.equal(await exit.isVisible(), false, 'An initial fullscreen request applies only to the first choice');
  await say('Retour à la liste');
  await options.first().waitFor();
  assert.equal(await frame.count(), 0);
  await say('Nestor, joue la deuxième en plein écran', null);
  await player(choices[1], true);
  const params = new URL(await frame.getAttribute('src')).searchParams;
  assert.equal(params.get('autoplay'), '1');
  assert.equal(params.get('enablejsapi'), '1');
  assert.equal(params.get('origin'), origin);
  assert.notEqual(params.get('mute'), '1');
  assert.notEqual(params.get('controls'), '0');
  await exit.waitFor();
  await fullSize();
  const embedFrame = frame.contentFrame();
  await embedFrame.getByRole('button', { name: 'Lecture' }).click({ trial: true });
  await embedFrame.locator('body[data-ready]').waitFor();
  const expectedCommands = mobile ? [{ func: 'setVolume', args: [20] }] : [];
  if (mobile) await embedFrame.locator('body[data-command-count="1"]').waitFor();
  assert.deepEqual(await embedFrame.locator('body').evaluate(() => window.commands), expectedCommands,
    'Only a new voice playback at maximum needs a quieter start');
  // Use the recorder callbacks and the real conversation state transitions.
  const startPhrase = async () => {
    await page.waitForFunction(() => document.querySelector('#conversationPresence').dataset.state === 'listening');
    await page.evaluate(() => { window.startPhrase(); window.startPhrase(); });
  };
  const control = async (phrase, func, args = [], speak = false) => {
    expectedCommands.push({ func, args });
    if (speak) await capture(phrase, 'video_player');
    else await say(phrase);
    const body = embedFrame.locator(`body[data-command-count="${expectedCommands.length}"]`);
    assert.deepEqual(await body.evaluate(() => window.commands), expectedCommands, phrase);
    assert.ok(await exit.isVisible(), phrase + ' should keep the full-window player open');
    await fullSize();
  };
  await startPhrase();
  expectedCommands.push({ func: 'mute', args: [] });
  await embedFrame.locator(`body[data-command-count="${expectedCommands.length}"]`).waitFor();
  expectedCommands.push({ func: 'unMute', args: [] });
  await control('Monte le son', 'setVolume', [mobile ? 30 : 100], true);
  await control('Baisse le son', 'setVolume', [mobile ? 20 : 90]);
  await control('Coupe le son', 'mute');
  await startPhrase(); // A previously silent video must stay silent through recognition.
  await control('Remets le son', 'unMute', [], true);
  assert.equal(submissions.length, turns + 1, 'Short controls stay local');
  await pauseObserved(false);
  await startPhrase();
  expectedCommands.push({ func: 'mute', args: [] }, { func: 'unMute', args: [] });
  await control('Pause', 'pauseVideo', [], true);
  await pauseObserved(true);
  // A manual player change takes precedence over the last voice setting, even when paused.
  await embedFrame.getByRole('slider', { name: 'Volume' }).fill('100');
  await startPhrase(); // No automatic sound changes while paused.
  await control('Baisse le son', 'setVolume', [90], true);
  await embedFrame.getByRole('slider', { name: 'Volume' }).fill('37');
  // Another frame, another origin or malformed data cannot replace the player's clock, state or volume.
  await frame.evaluate(el => {
    const deliver = (origin, source, value) => {
      const data = JSON.stringify({ event: 'infoDelivery', info: { currentTime: value, volume: value, playerState: typeof value === 'number' ? 1 : value } });
      window.dispatchEvent(new MessageEvent('message', { data, origin, source }));
    };
    const origin = new URL(el.src).origin;
    deliver(origin, window, 91);
    deliver(location.origin, el.contentWindow, 91);
    deliver(origin, el.contentWindow, 'unavailable');
  });
  assert.equal(await card.evaluate(el => AgentXPresentationObservation.observe(el).paused), true);
  await control('Baisse le son', 'setVolume', [27]);
  await control(indirect, 'mute');
  await control('Remets le son', 'unMute');
  await embedFrame.getByRole('slider', { name: 'Volume' }).fill('7');
  await control('Baisse le son', 'setVolume', [0]);
  await control('Monte le son', 'setVolume', [10]);
  await control('Recule de 30 secondes', 'seekTo', [22, true]);
  await startPhrase();
  await control('Continue', 'playVideo', [], true);
  await pauseObserved(false);
  await control('Recule de trente secondes', 'seekTo', [0, true]);
  await say('Quitte le plein écran');
  await exit.waitFor({ state: 'hidden' });
  await player(choices[1], true);
  await say('Pause');
  await pauseObserved(true);
  await say('Retour à la liste');
  await options.first().waitFor();
  assert.equal(await frame.count(), 0);
  await pauseObserved(false);
  await say('5', null); // Returning to the picker clears the context, even before choosing again.
  assert.equal(await frame.count(), 0);
  await type('1');
  await player(choices[0]);
  await pauseObserved(false);
  await say('Nestor, mets la vidéo en plein écran');
  await exit.click({ trial: true });
  await fullSize();
  await say('Quitte le plein écran');
  await exit.waitFor({ state: 'hidden' });
  await type('Plein écran');
  await exit.click();
  await expand.waitFor();
  const embed = (item, autoplay = false) => ({ path: '/embed/' + item.id, autoplay, referer: origin + '/' });
  assert.deepEqual(embeds, [embed(choices[2]), embed(choices[1]), embed(choices[1], true), embed(choices[0])],
    'Only the origin reaches the player, only explicit play requests autoplay, and resizing keeps the loaded video');
  assert.deepEqual(submissions.slice(turns + 1), [indirect], 'Only the indirect request used the model path');
  await page.getByRole('button', { name: scene ? 'Close display' : 'Fermer le contenu', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('[data-kind=video] iframe[src*="youtube-nocookie.com"]'));
  await say('Dors Nestor', null);
  await context.close();
}

(async () => {
  server = fixture().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  browser = await chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    for (const scene of [true, false]) await check('http://127.0.0.1:' + server.address().port, viewport, scene);
  }
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ ok: true, viewports: 2, layouts: 2, turns: submissions.length, modelCalls: 0 }));
})().catch(error => { console.error(error, errors); process.exitCode = 1; }).finally(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});
