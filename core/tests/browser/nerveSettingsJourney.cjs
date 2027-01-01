'use strict';
// Served page and settings API, disposable preference store, synthetic services.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { report } = require('../../../shared/configReport');
const { buildCatalogOnlyStatus } = require('../../../shared/envStatus');
const { createConversationPreferences } = require('../../src/services/conversationPreferences/service');
const { familyToolFields } = require('../../surfaces/household/family-tools');
const core = path.resolve(__dirname, '../..');

async function run() {
  const db = await MongoMemoryServer.create({ binary:{ version:process.env.MONGOMS_VERSION || '7.0.24' } });
  let server, browser;
  try {
    await mongoose.connect(db.getUri());
    const app=express(), fixture = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY:'true', HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND:'hermes',
      HOUSEHOLD_HERMES_URL:'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN:'synthetic-fixture-only',
      HOUSEHOLD_FAMILY_TOOLS:'source_read', HOUSEHOLD_BRAIN_ENABLED:'true', HOUSEHOLD_BRAIN_FAMILY:'false' };
    const store=createConversationPreferences({env:fixture});
    const own=surface=>store.forOwner({ownerId:'default',surface,switches:surface==='family'?familyToolFields(fixture):[]});
    const nestor=own('nestor'), family=own('family');
    const job={id:'fixture',name:'Routine synthétique',enabled:true,owner:'operations',state:'completed',
      kind:'fixture',schedule:{type:'daily',at:'08:00',timezone:'UTC'}};
    let revision=1;
    app.set('views',path.join(core,'views')).set('view engine','ejs');
    Object.assign(app.locals,require('../../../shared/productNavigation'),{
      agentxProfile:'full', trustedRuntimeNavItems:[], agentxConversationEnv:fixture,
      agentxResolveOwner:()=>({role:'owner',verified:true,ownerId:'fixture'}),
      householdSettings:{nestor:{service:nestor},family:{service:family}},
      settingsOperations:{read:async()=>({operationsAvailable:true,revision,sources:[{id:'operations',available:true}],jobs:[job]}),
        patch:async(id,body)=>{assert.equal(id,job.id);assert.equal(revision,body.revision);Object.assign(job,body);return {jobId:id,revision:++revision};}}
    });
    const { screenPolicy } = require('../../surfaces/household/screen-services');
    const { screenDestinations } = require('../../../shared/screenDestinations');
    app.use(screenPolicy({ entries:screenDestinations(app.locals) }));
    app.get('/prompts',(req,res)=>res.send(req.query.view==='screen'?'<h1>Native editor</h1>':'Invalid mode'));
    app.use(express.static(path.join(core,'public')));
    app.use(express.json(),require('cookie-parser')());
    const source=fs.readFileSync(path.join(core,'src/app.js'),'utf8');
    vm.runInNewContext(source.match(/app.get\('\/nerve-center',[\s\S]*?\n\}\);/)[0],{app});
    app.get('/api/nerve-center/config-status',(_req,res)=>res.json({data:{generatedAt:new Date(),
      services:[report('core',fixture),...['benchmark','rag','data'].map(service=>buildCatalogOnlyStatus({service}))]}}));
    app.use('/api/nerve-center/settings',require('../../routes/nerve-settings'));
    // Serve the personal conversation and native nav with a synthetic catalogue.
    const household=path.join(core,'surfaces/household/public');
    const { generatedPersonas, snapshot }=require('../../surfaces/household/persona-catalog');
    const personas=generatedPersonas().map(row=>snapshot({...row,_id:'fixture',version:1}));
    app.get(['/dad','/panel'], (_req,res,next)=>{res.locals.familyDevicePinned=false;next();},
      require('../../src/ui/productShell').householdPage(app,path.join(household,'index.html')));
    app.get('/assets/household/app.js',(_req,res)=>res.type('js').send(`
      document.addEventListener('DOMContentLoaded',async()=>{
        window.AvatarDock=undefined;
        const api=async url=>(await (await fetch(url)).json()).data;
        await mountConversation({app:document.getElementById('app'),api,esc:String,autoStart:false});
      });`));
    app.use('/assets/household',express.static(household));
    app.get('/api/voix/player.js',(_req,res)=>res.type('js').send(''));
    app.get('/api/voice-personas/catalog',(_req,res)=>res.json({data:{personas,runtime:{defaultBackend:'agentx'}}}));
    app.get('/api/voice-personas/private/agents',(_req,res)=>res.json({data:{agents:[{id:'main',name:'Main'}]}}));
    app.get('/api/voice-personas/private/screen-pages',(_req,res)=>res.json({data:{destinations:[]}}));
    app.get('/api/voice-personas/private/sessions/recent',(_req,res)=>res.json({data:{sessions:[]}}));
    app.use('/api',(_req,res)=>res.json({data:[]}));
    server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
    const origin='http://127.0.0.1:'+server.address().port;
    browser=await chromium.launch({args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'],executablePath:process.env.AGENTX_CHROMIUM_PATH || undefined});
    for(const width of [1366,390]){
      const page=await browser.newPage({viewport:{width,height:960}});
      const errors=[];
      page.on('pageerror',err=>errors.push(err.message));
      await page.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
      page.setDefaultTimeout(6000);
      await page.goto(origin+'/nerve-center');
      await page.locator('a[data-scroll=config]').click();
      const box=page.locator('#nc-settings');
      const click=async sel=>box.locator(sel).first().click();
      await box.locator('[data-tab=overview]').waitFor();
      await click('[data-do=row][data-id=display]');
      await box.locator('#ncs-detail .ncs-warning').waitFor();
      assert.equal(await box.evaluate(node=>node.scrollWidth<=node.clientWidth+2),true);
      if(process.env.NERVE_SETTINGS_PREVIEW && width>800) {
        await box.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
        await box.screenshot({path:process.env.NERVE_SETTINGS_PREVIEW});
      }
      await click('.ncs-compare summary');
      const downloading=page.waitForEvent('download');
      await click('[data-do=export]');
      const file=await downloading;
      const exported=fs.readFileSync(await file.path(),'utf8');
      assert.doesNotMatch(exported,/synthetic-fixture|127\.0\.0\.1|HERMES_TOKEN|HERMES_URL/);
      const ref=JSON.parse(exported);
      ref.values['family/historyContext']=false;
      await box.locator('#ncs-reference').setInputFiles({name:'comparison.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(ref))});
      await click('[data-do=diff]');
      assert.match(await box.locator('#ncs-count').textContent(),/^1 sur /);
      await click('[data-do=clear]');
      assert.equal((await family.read()).values.historyContext,true);
      await click('[data-tab=services]');
      assert.equal(await box.locator('iframe').count(),0);
      await click('[data-id="services//prompts"]');
      await click('[data-do=console]');
      await page.frameLocator('#nc-settings iframe').getByText('Native editor').waitFor();
      assert.match(await box.locator('iframe').getAttribute('allow'),/microphone 'none'/);
      await click('[data-do=back]');
      await click('[data-tab=features]');
      await click('[data-id="family/historyContext"]');
      await box.locator('select[name=value]').selectOption('false');
      await click('[data-edit=value] button[type=submit]');
      await box.locator('[data-do=apply]').waitFor();
      assert.equal((await family.read()).values.historyContext,true);
      await click('[data-do=apply]');
      await box.locator('#ncs-note').filter({hasText:'confirmée'}).waitFor();
      assert.equal((await family.read()).values.historyContext,false);
      assert.equal((await nestor.read()).revision,0);
      await click('[data-tab=history]');await click('[data-do=undo]');await click('[data-do=apply]');
      await box.locator('#ncs-note').filter({hasText:'rév. '+(width>800?2:4)}).waitFor();
      assert.equal((await family.read()).values.historyContext,true);
      await click('[data-tab=jobs]');await box.locator('select[name=value]').selectOption(String(!job.enabled));
      const enabled=job.enabled;
      await click('[data-edit=value] button[type=submit]');await click('[data-do=apply]');
      await box.locator('#ncs-note').filter({hasText:'Routine synthétique'}).waitFor();
      assert.equal(job.enabled,!enabled);
      await box.locator('[name=type]').selectOption('weekly');
      await box.locator('[name=weekday]').selectOption({label:'Lundi'});
      await click('[data-edit=schedule] button');
      await click('[data-do=apply]');
      await box.locator('#ncs-note').filter({hasText:'rév. '+revision}).waitFor();
      assert.equal(job.schedule.weekday,0);
      await click('[data-tab=history]');await click('[data-do=undo]');await click('[data-do=apply]');
      await box.locator('#ncs-note').filter({hasText:'Routine synthétique'}).waitFor();
      assert.equal(job.schedule.type,'daily');
      await click('[data-tab=technical]');
      await box.locator('input[type=search]').fill('HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY');
      await box.locator('select[name=value]').selectOption('false');
      await click('[data-edit=value] button[type=submit]');
      await box.locator('[data-do=download]').waitFor();
      assert.match(await box.locator('#ncs-preview').textContent(),/Affichage contextuel/);
      assert.equal(await box.locator('[data-do=apply]').count(),0);
      assert.equal(fixture.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY,'true');
      await click('[data-do=lock]');
      await box.locator('[data-do=refresh]').waitFor();
      assert.equal(await box.locator('#ncs-detail').count(),0);
      assert.deepEqual(errors,[]);
      await page.close();
    }
    delete app.locals.agentxResolveOwner;
    const { createOwnerUnlock, hashPhrase }=require('../../surfaces/household/owner-unlock');
    app.locals.ownerUnlock=createOwnerUnlock({mongoose,alerts:{create:async()=>{}},
      env:{HOUSEHOLD_OWNER_UNLOCK_PHRASE_HASH:hashPhrase('fixture only')}});
    let uploads=0;
    app.post('/fixture-stt',express.raw({type:()=>true}), (req,res)=>{
      assert.ok(req.body.includes(Buffer.from('name="file"')));
      uploads++;
      res.json({text:'Nestor SuperDad fixture only'});
    });
    app.locals.settingsVoice={observe:(_req,_res,next)=>next(),upstream:{send:async(_path,attempt)=>({
      response:await attempt(origin+'/fixture-stt')
    })}};
    const voice=await browser.newPage({viewport:{width:390,height:920}});
    await voice.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());
    voice.setDefaultTimeout(10000);
    await voice.goto(origin+'/nerve-center#sectionConfig');
    const section=voice.locator('#nc-settings');
    const speak=section.getByRole('button',{name:'Déverrouiller avec SuperDad'});
    await speak.waitFor();
    assert.equal(await section.locator('[data-do=access]').count(),0);
    await speak.click();
    const finish=section.getByRole('button',{name:'Terminer et déverrouiller'});
    await finish.waitFor();
    await section.getByRole('button',{name:'Annuler'}).click();
    assert.equal(uploads,0);
    await speak.click();
    await finish.waitFor();
    await voice.waitForTimeout(500);
    await finish.click();
    await section.locator('[data-tab=overview]').waitFor();
    assert.equal(uploads,1);
    assert.doesNotMatch(await section.textContent(),/fixture only/);
    await section.locator('[data-do=lock]').click();
    await speak.waitFor();
    assert.equal(await section.locator('#ncs-detail').count(),0);
    await voice.close();
    await new Promise(resolve=>setTimeout(resolve,3100)); // native unlock rate limit
    // Reuse the grant across a fresh tab and an already locked console.
    const context=await browser.newContext({viewport:{width:390,height:844}});
    const errors=[],writes=[];
    await context.route('**/*',route=>{
      const request=route.request(),url=new URL(request.url());
      if (url.origin!==origin) return route.abort();
      if (request.method()==='POST' && url.pathname!=='/api/family/ambient/activity') writes.push(url.pathname);
      return route.continue();
    });
    context.setDefaultTimeout(10000);
    const locked=await context.newPage();
    await locked.goto(origin+'/nerve-center#sectionConfig');
    const prompt=locked.locator('#nc-settings').getByRole('button',{name:'Déverrouiller avec SuperDad'});
    await prompt.waitFor();
    const personal=await context.newPage();
    personal.on('pageerror',error=>errors.push(error.message));
    await personal.addInitScript(()=>{
      const capture=navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia=async options=>{
        const stream=await capture(options);window.testTrack=stream.getAudioTracks()[0];return stream;
      };
    });
    await personal.goto(origin+'/dad');
    const badge=personal.locator('[data-nestor-superdad]');
    const dialog=personal.locator('#nestor-superdad');
    await badge.click();
    await dialog.getByRole('button',{name:'Déverrouiller avec SuperDad'}).waitFor();
    assert.equal(await personal.locator('#conversationPresence').getAttribute('data-state'),'paused');
    if(process.env.NESTOR_UNLOCK_PREVIEW)await dialog.screenshot({path:process.env.NESTOR_UNLOCK_PREVIEW});
    await dialog.getByRole('button',{name:'Déverrouiller avec SuperDad'}).click();
    const end=dialog.getByRole('button',{name:'Terminer et déverrouiller'});
    await end.waitFor();
    await personal.keyboard.press('Escape');
    await personal.waitForFunction(()=>window.testTrack.readyState==='ended');
    assert.equal(uploads,1);
    await badge.click();
    await dialog.getByRole('button',{name:'Déverrouiller avec SuperDad'}).click();
    await end.waitFor();
    await personal.waitForTimeout(400);
    await end.click();
    const link=dialog.getByRole('link',{name:/Ouvrir les réglages/});
    await link.waitFor();
    const [opened]=await Promise.all([context.waitForEvent('page'),link.click()]);
    await opened.locator('#nc-settings [data-tab=overview]').waitFor();
    await locked.bringToFront();
    await locked.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await locked.locator('#nc-settings [data-tab=overview]').waitFor();
    const isolated=await browser.newContext();
    try { assert.equal((await isolated.request.get(origin+'/api/nerve-center/settings/session')).status(),403); }
    finally { await isolated.close(); }
    assert.equal(uploads,2);
    await personal.bringToFront();
    if(await dialog.isVisible())await dialog.getByRole('button',{name:'Fermer'}).click();
    await badge.click();
    await dialog.getByRole('button',{name:'Reverrouiller'}).click();
    await dialog.getByRole('button',{name:'Déverrouiller avec SuperDad'}).waitFor();
    await locked.bringToFront();
    await locked.evaluate(()=>window.dispatchEvent(new Event('focus')));
    await prompt.waitFor();
    assert.deepEqual(writes,['/api/nerve-center/settings/unlock','/api/nerve-center/settings/lock']);
    assert.deepEqual(errors,[]);
    const familyPage=await context.request.get(origin+'/panel');
    assert.equal(familyPage.status(),200);
    assert.doesNotMatch(await familyPage.text(),/data-nestor-superdad/);
    await context.close();
    console.log('Passed: personal Nestor to new and existing settings tabs with one recognition, isolated browser denied, relock, no chat upload.');
    console.log('Passed: voice-only SuperDad with a synthetic microphone, cancellation, native recognition fixture and relock.');
    console.log('Passed: served Nerve Center at two widths, diagnosis, preview, isolated apply, history, rollback, Operations and deployment plan.');
  } finally {
    await browser?.close();
    server?.closeAllConnections();
    if(server)await new Promise(resolve=>server.close(resolve));
    await mongoose.disconnect();await db.stop();
  }
}
run().catch(err=>{console.error(err);process.exitCode=1;});
