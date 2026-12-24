'use strict';

// Curated family views on the real Nestor page (#924): typed and spoken "agrandis",
// "ferme", "suivant"… act on the content workspace without a model turn.
// Spoken ISS requests additionally exercise the server-side page matcher.
// Loopback CPU fixtures only: no model, microphone, speech service or live data.
// The microphone and speech recognition are simulated; the page, conversation
// loop and content workspace are the shipped code.
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const express = require('express');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const core = path.resolve(__dirname, '../..'), publicDir = path.join(core, 'surfaces/household/public');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const sessions = new Map(), submissions = [], screens = [], errors = [];
let browser, server, heard = '';
// KIOSK_LAYOUT_STUDY=1 adds a bounded height comparison. Keep evidence outside the checkout.
const pilot = process.env.KIOSK_LAYOUT_STUDY === '1';
const output = process.env.SCREEN_COMMANDS_BROWSER_OUTPUT_DIR || (pilot
  ? fs.mkdtempSync('/tmp/agentx-family-study-') : '/tmp/agentx-nestor-screen-commands-browser');
fs.mkdirSync(output, { recursive: true });
if (pilot) {
  const relative = path.relative(path.resolve(core, '..'), fs.realpathSync(output));
  assert.ok(relative.startsWith('..' + path.sep), 'Use an output directory outside the repository');
}

// A fake microphone: `say()` delivers one finished utterance to the conversation loop.
const fakeAudio = `window.NestorConversation.openAudio = async () => {
  const audio = { canInterrupt: false,
    listen(callback) { audio.utterance = callback; }, quiet() {}, close() { sessionStorage.setItem('fixture-mic-closed', 'yes'); }, holdPlayback() {}, resumePlayback() {},
    async play() {}, async settle() {} };
  window.say = () => audio.utterance(new Blob(['speech']), {});
  return audio;
};`;

(async () => {
  const app = express();
  // The simulated recognizer answers before JSON parsing: the page posts the audio as a form.
  app.post('/api/voix/transcribe', (_req, res) => res.json({ data: { text: heard } }));
  app.use(express.json());
  const deps = path.dirname(path.dirname(require.resolve('express/package.json')));
  require('../../../shared/localStyleVendorAssets').registerLocalStyleVendorAssets(app, deps);
  app.get('/favicon.svg', (_req, res) => res.sendFile(path.join(core, 'public/favicon.svg')));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.locals.agentxProfile = 'full';
  app.get(['/panel', '/dad'], (_req, res, next) => {
    res.locals.familyDevicePinned = false;
    next();
  }, require('../../src/ui/productShell').householdPage(app, path.join(publicDir, 'index.html')));
  // Keep the shipped navigation, fonts and layout on /panel. Only replace its startup script.
  app.get('/assets/household/app.js', (_req, res) => {
    res.type('js').send(`document.addEventListener('DOMContentLoaded', async () => {
        if (!location.search.includes('avatar=1')) window.AvatarDock = undefined;
        ${fakeAudio}
        const api = async (url, options={}) => { const response=await fetch(url,{...options,headers:{'Content-Type':'application/json',...options.headers}}); const body=await response.json(); if(!response.ok)throw Error(body.message||'fixture request failed'); return body.data; };
        try { await mountConversation({app:document.getElementById('app'),api,esc:value=>String(value??''),space:"family",autoStart:false});window.fixtureReady=true; }
        catch(error){window.fixtureError=error.stack;}
      });`);
  });
  app.use('/assets/household', express.static(publicDir));

  const pages = require('../../public/js/screen-pages').createCatalog([
    {id:'ecosystem',label:'Ecosystem',href:'/diskx?app=ecosystem',mode:'frame'},
    {id:'earth',label:'Earth',href:'/scene/earth',mode:'frame'},
    {id:'math-lab',label:'Math Lab',href:'/scene/workshop?level=numbers',mode:'frame'},
    {id:'iss',label:'ISS',href:'/scene/iss',mode:'frame'}
  ]);
  const { createReplyChannels } = require('../../surfaces/household/reply-channels');
  const familyPages = require('../../surfaces/household/family-pages');
  app.get('/api/voice-personas/family/screen-pages',(_req,res)=>res.json({data:{destinations:pages.entries}}));
  require('../../surfaces/household/llmx-page').register({ app, env: {
    HOUSEHOLD_AVATAR_MODULE_URL: 'https://forge-fixture.invalid/embed/llmx-face.js',
  }, fetchWithTimeout: async url => {
    assert.equal(url, 'https://forge-fixture.invalid/embed/llmx-room.js');
    return new Response('document.querySelector("[data-llmx-root]").textContent="Forge audio was not started";',
      { headers: { 'content-type': 'text/javascript' } });
  } });
  const issHeading = pilot ? 'Observer la station spatiale' : 'Fixture scene';
  if (pilot) app.get('/scene/iss', (_req, res) => res.sendFile(path.join(__dirname, 'fixtures/kioskReading.html')));
  app.get(['/diskx','/scene/earth','/scene/iss','/scene/workshop'],(req,res)=>res.type('html').send('<!doctype html><title>Synthetic source fixture</title><h1>Fixture scene</h1><p>Render fixture only; no live telemetry.</p>'));
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas, runtime: { defaultBackend: 'agentx', hermesConfigured: true } } }));
  app.use('/api/voice-personas/private', (_req, res) => { errors.push('Private API requested by family'); res.sendStatus(403); });
  app.post('/api/voice-personas/family/sessions', (req, res) => {
    const session = { ...req.body, sessionId: randomUUID(), status: 'active', turnCount: 0 };
    sessions.set(session.sessionId, session); res.status(201).json({ data: { session } });
  });
  // These turns cross the real Household handler, with only the model output
  // and mic replaced. Other fixture turns exercise existing workspace controls.
  const {harness} = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
  const modeledViews = new Map([
    ["J'aimerais faire des maths en 3D.", 'math-lab'],
    ['Je veux voir la Terre en 3D.', 'earth'],
    ["Je veux voir l'ecosysteme.", 'ecosystem'],
    ['Peux-tu ouvrir la Forge 3D?', 'forge-3d']
  ]);
  app.post('/api/voice-personas/family/sessions/:id/turns/text', async (req, res) => {
    submissions.push(req.body.text);
    screens.push(req.body.screen);
    const session = sessions.get(req.params.id); session.turnCount++;

    if (modeledViews.has(req.body.text)) {
      const h = harness({packId:'kidx_nestor',backend:'agentx',screenPages:{...pages,family:pages},
        validClientTurnId:()=>true,response: body => {
          if (body.messages.at(-1).role === 'tool') return 'Fixture view selected.';
          assert.ok(body.tools.some(tool=>tool.function.name==='family_open_view'));
          return {message:{tool_calls:[{function:{name:'family_open_view',arguments:{view:modeledViews.get(req.body.text)}}}]}};
        }});
      h.session.sessionId=session.sessionId;
      req.params.sessionId=session.sessionId;
      await h.handle(req,res,'child',{packId:h.session.packId,modeId:h.session.modeId,scopeId:h.session.scopeId,browser:true});
      if(res.failure) throw Error(JSON.stringify(res.failure));
      return;
    }
    const channels=createReplyChannels({allowPages:true,pageCatalog:pages});
    const intent=familyPages.resolve(req.body.text,pages);
    const timingFollowUp=req.body.text==='À quelle heure on peut la voir?';
    channels.push(intent?.standalone ? '<show kind="page">'+intent.target+'</show>'
      : timingFollowUp ? 'Fixture ISS timing follow-up.' : req.body.text==='describe' ? 'Fixture follow-up.' : '<show kind="page">'+req.body.text+'</show>');
    const value=channels.end();
    res.type('application/x-ndjson');
    for(const block of value.display) res.write(JSON.stringify({type:'show',block})+'\n');
    res.end(JSON.stringify({type:'done',data:{session,traceId:randomUUID(),reply:{text:value.say},routing:{backend:'agentx'}}})+'\n');
  });
  const photoId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  app.get('/api/photos/frame/status', (_req, res) => res.json({ data: { enabled: true, idleSeconds: 120, intervalSeconds: 30 } }));
  app.get('/api/photos/frame/next', (_req, res) => res.json({ data: { id: photoId, src: '/api/photos/frame/' + photoId + '/image' } }));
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
  const shell = await context.newPage();
  // Exercise Core's real nav render and CSS without starting any conversation.
  await shell.route('**/assets/household/app.js*', route => route.abort());
  for (const [width, height] of [[1280, 1000], [390, 844]]) {
    await shell.setViewportSize({ width, height });
    for (const route of ['/panel', '/dad']) {
      await shell.goto(origin + route);
      const badge = shell.locator('.superdad-badge');
      assert.equal(await badge.count(), 1, 'the owner access status remains available outside full screen');
      for (const view of ['plein', 'montre']) {
        await shell.evaluate(value => { document.body.dataset.avatarView = value; }, view);
        assert.equal(await badge.isVisible(), route === '/dad', 'only Super Dad shows the badge in full-screen Nestor');
      }
      await shell.evaluate(() => { document.body.dataset.avatarView = 'menu'; });
      assert.equal(await badge.isVisible(), true, 'leaving full screen restores the access status');
      await shell.locator('#nav-trigger-personal-group').click();
      await shell.locator('#nav-menu-personal-group a[href="/dad"]').waitFor();
      await shell.locator('#householdTools summary').click();
      await shell.locator('#readingVoiceSettings').waitFor();
    }
  }
  await shell.close();
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin + '/panel');
  await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
  assert.equal(await page.evaluate(() => window.fixtureError), undefined);



  const ask = async text => {
    await page.locator('#conversationMessage').fill(text);
    await page.locator('#conversationText').getByRole('button',{name:'Send',exact:true}).click();
    await page.waitForFunction(() => !document.querySelector('#conversationText button[type=submit]').disabled);
  };
  await ask('ecosystem play=network,memory');
  const frame=page.locator('#conversationVisual iframe');
  await frame.waitFor();
  assert.match(await frame.getAttribute('src'),/^\/diskx\?app=ecosystem&view=screen&from=nestor&play=network%2Cmemory&presentation=/);
  await frame.contentFrame().getByRole('heading',{name:'Fixture scene'}).waitFor();
  const sessionId=[...sessions.values()].at(-1).sessionId;
  assert.equal([...sessions.values()].at(-1).backend,'agentx');
  assert.equal([...sessions.values()].at(-1).agentId,'family');
  await page.locator('#conversationSettingsToggle').click();
  assert.equal(await page.locator('#conversationSettings').isVisible(),true);
  assert.equal(await page.locator('#conversationWorkshop').isVisible(),true);
  await page.locator('#conversationSettingsToggle').click();
  await ask('describe');
  await page.waitForFunction(() => document.querySelectorAll('.conversation-message').length>=4);
  assert.match(screens[1]?.[0]?.page || '', /^ecosystem play=network,memory$/);
  assert.doesNotMatch(JSON.stringify(screens[1]), /pipeline|private/);
  await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
  assert.equal(await frame.count(),0);
  assert.equal([...sessions.values()].at(-1).sessionId,sessionId);
  await page.setViewportSize({width:390,height:844});
  await ask('earth'); await frame.waitFor();
  const previous = await frame.elementHandle();
  await ask('iss');
  await page.waitForFunction(() => document.querySelector('#conversationVisual iframe')?.src.includes('/scene/iss'));
  assert.equal(await frame.count(),1,'only the current Family 3D view stays mounted');
  assert.equal(await previous.getAttribute('src'),'about:blank','replaced scene is disposed');
  await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
  for(const id of ['earth','iss']) {
    await ask(id); await frame.waitFor();
    await frame.contentFrame().getByRole('heading',{name:id === 'iss' ? issHeading : 'Fixture scene'}).waitFor();
    assert.equal(await frame.getAttribute('src'),'/scene/'+id+'?view=screen&from=nestor');
    await page.locator('#conversationVisual').getByRole('button',{name:'Agrandir',exact:true}).click();
    assert.equal(await frame.evaluate(el=>el.classList.contains('is-expanded')),true);
    await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
    assert.equal(await frame.count(),0);
  }
  // Reading a typed reply above the expanded receipt must not put it behind the microphone.
  await page.locator('#conversationMessage').click();
  await ask('Je veux voir la Terre en 3D.');
  await frame.waitFor();
  await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
  const receipt = page.locator('#conversationTools summary');
  await receipt.click();
  const reply = page.locator('.conversation-message.assistant').last().locator('.written-reply-body');
  assert.equal(await reply.evaluate(text => {
    text.closest('.conversation-message').scrollIntoView({ block: 'start', behavior: 'instant' });
    const line = text.getBoundingClientRect();
    const bar = document.querySelector('.conversation-live').getBoundingClientRect();
    return scrollY > 0 && bar.bottom <= line.top && line.top >= 0 && line.bottom <= innerHeight
      && text.contains(document.elementFromPoint(line.left + line.width / 2, line.top + line.height / 2));
  }), true, 'the Family microphone must scroll away without masking the mobile reply');
  await receipt.click();
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  const microphone = page.locator('#conversationStart');
  assert.equal(await microphone.evaluate(button => {
    const rect = button.getBoundingClientRect(), bar = button.closest('.conversation-live').getBoundingClientRect();
    return rect.left >= bar.left && rect.right <= bar.right && rect.top >= 0 && rect.bottom <= innerHeight;
  }), true, 'the entire microphone button is visible at the top of the mobile page');
  await microphone.click();
  await page.waitForFunction(() => typeof window.say === 'function');
  const listening=()=>page.waitForFunction(()=>document.getElementById('conversationPresence').dataset.state==='listening');
  await listening();
  heard='Hey Nestor, montre-moi où passe la Station spatiale';
  await page.evaluate(() => { void window.say(); });
  await frame.contentFrame().getByRole('heading',{name:issHeading}).waitFor();
  assert.equal(await frame.getAttribute('src'),'/scene/iss?view=screen&from=nestor');
  await listening();
  heard='À quelle heure on peut la voir?';
  const before=submissions.length;
  await page.evaluate(() => { void window.say(); });
  await page.getByText('Fixture ISS timing follow-up.',{exact:true}).waitFor();
  assert.equal(submissions[before],heard);
  assert.equal(screens[before]?.[0]?.page,'iss');
  assert.equal(await frame.count(),1,'timing follow-up keeps the same ISS view open');
  await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
  await ask('pipeline');
  await page.waitForFunction(()=>!document.getElementById('conversationMessage').disabled);
  assert.equal(await frame.count(),0,'owner page proposal is discarded by native parser');
  await listening();
  for (const [phrase, target] of [...modeledViews].slice(0,3)) {
    heard = phrase;
    await page.evaluate(() => { void window.say(); });
    await frame.contentFrame().getByRole('heading',{name:'Fixture scene'}).waitFor();
    assert.match(await frame.getAttribute('src'), {
      'math-lab': /^\/scene\/workshop\?level=numbers&view=screen&from=nestor/,
      earth: /^\/scene\/earth\?/,
      ecosystem: /^\/diskx\?app=ecosystem/
    }[target]);
    await listening();
    await page.getByRole('button',{name:'Fermer la page',exact:true}).click();
  }
  const beforeForge = submissions.length;
  await page.evaluate(() => {
    sessionStorage.removeItem('fixture-mic-closed');
    window.addEventListener('beforeunload', () => sessionStorage.setItem('fixture-closed-before-unload',
      sessionStorage.getItem('fixture-mic-closed') || 'no'), { once: true });
  });
  heard = 'Peux-tu ouvrir la Forge 3D?';
  await Promise.all([page.waitForURL(origin + '/llmx?profile=family'),
    page.evaluate(() => { void window.say(); })]);
  await page.getByText('Forge audio was not started', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => sessionStorage.getItem('fixture-closed-before-unload')), 'yes', 'voice capture was released before navigation');
  assert.deepEqual(submissions.slice(beforeForge), [heard], 'Forge uses the same single conversational turn');
  assert.equal(context.pages().length, 1, 'the Family Forge replaces the active conversation page');
  const wide = await context.newPage();
  wide.on('pageerror', error => errors.push(error.message));
  await wide.setViewportSize({width:1920,height:1080});
  await wide.goto(origin + '/panel?avatar=1');
  await wide.waitForFunction(() => window.fixtureReady && AvatarDock.current?.mode === 'scene');
  await wide.locator('.avatar-dock-stage').click();
  await wide.waitForFunction(() => typeof window.say === 'function');
  await wide.locator('.avatar-dock-stage').click();
  await wide.waitForFunction(() => document.body.dataset.avatarView === 'menu');
  const wideInput = wide.locator('#conversationMessage');
  await wideInput.fill('iss');
  await wide.locator('#conversationText').getByRole('button',{name:'Send',exact:true}).click();
  const wideFrame = wide.locator('#conversationVisual iframe');
  await wideFrame.contentFrame().getByRole('heading', { name: issHeading }).waitFor();
  if (pilot) await wideFrame.contentFrame().getByLabel('Prendre une veste').check();
  const avatar = wide.locator('.avatar-dock');
  for (const width of [1920, 2560, 1280, 1200]) {
    await wide.setViewportSize({ width, height: 1080 });
    await avatar.evaluate(async el => {
      await document.fonts.ready;
      await Promise.all(el.getAnimations().map(animation => animation.finished));
    });
    const [scene, dock, list] = await Promise.all([
      wideFrame.boundingBox(), avatar.boundingBox(), wide.locator('#conversationVisual .display-board-list').boundingBox()
    ]);
    assert.ok(scene.x + scene.width < dock.x, `scene and avatar do not overlap at ${width}px`);
    assert.ok(scene.y >= 0 && scene.y + scene.height <= 1080, `full scene fits vertically at ${width}px`);
    assert.ok(scene.y >= list.y && scene.y + scene.height <= list.y + list.height,
      `visual board does not clip the scene at ${width}px`);
    assert.ok(await wide.locator('.conversation-heading').evaluate(el => el.scrollWidth <= el.clientWidth),
      `heading does not spill into the toolbar at ${width}px`);
    assert.ok(await wideInput.isVisible() && await wideInput.isEditable(), 'Family menu retains the reply input');
    if (width >= 1920) {
      assert.ok(scene.width >= width * .75, `wide Family menu uses the monitor (got ${scene.width}px)`);
      assert.ok(scene.height >= 1080 * .6, 'the full-height frame stays intact');
      const name = width === 1920 ? 'family-hd-iss-menu.png' : 'family-wide-iss-menu.png';
      await wide.screenshot({ path: path.join(output, name) });
    }
    console.log(JSON.stringify({ familyWideIssWidth: scene.width, viewport: width, dockLeft: dock.x, scene }));
  }
  const study = pilot && await require('./fixtures/kioskLayoutStudy.cjs').study(wide, wideFrame);
  if (pilot) assert.ok(await wideFrame.contentFrame().getByLabel('Prendre une veste').isChecked());
  await wide.setViewportSize({width:390,height:844});
  assert.ok(await wide.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'narrow menu does not overflow');
  assert.ok((await wideFrame.boundingBox()).width <= 390, 'narrow ISS fits the viewport');
  await wide.getByRole('button',{name:'Fermer la page',exact:true}).click();
  assert.equal(await wideFrame.count(),0);
  const returnFull = wide.locator('.conversation-actions .avatar-return-full');
  assert.ok(await returnFull.evaluate(button => {
    const mic = document.getElementById('conversationStart').getBoundingClientRect();
    const avatar = button.getBoundingClientRect();
    return mic.width > 0 && mic.right <= avatar.left && avatar.right <= innerWidth
      && mic.top < avatar.bottom && avatar.top < mic.bottom;
  }), 'the mobile avatar button fits beside the microphone without covering it');
  await returnFull.click();
  await wide.waitForFunction(() => document.body.dataset.avatarView === 'plein');
  assert.equal(await wide.locator('#avatarSceneMessage').isVisible(),true);
  await require('./fixtures/kioskReader.cjs')({ context, origin, output, errors });
  assert.deepEqual(errors,[]);
  if (study) {
    const file = path.join(output, 'kiosk-layout-study.json');
    fs.writeFileSync(file, JSON.stringify(study, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ file, decision: study.decision, budget: study.budget }));
  }
  console.log(JSON.stringify({ok:true,scope:'family',views:['ecosystem','earth','iss','math-lab','forge-3d'],liveModelCalls:0,errors}));
})().catch(error=>{console.error(error.stack);process.exitCode=1;})
.finally(async()=>{await browser?.close();await new Promise(resolve=>server?server.close(resolve):resolve());});
