'use strict';
// Actual readonly task document and parent presentation lifecycle, synthetic GET data only.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict'),{spawn}=require('node:child_process');
const express=require('express');const core=path.resolve(__dirname,'../..'),publicDir=path.join(core,'surfaces/household/public');
const {registerKidsTasksPage}=require('../../surfaces/household/kids-tasks-page');
const mode=process.env.KIDS_TASKS_BROWSER||'chromium',output=process.env.KIDS_TASKS_BROWSER_OUTPUT;
if(!output||path.resolve(output).startsWith(path.resolve(core,'..')+path.sep))throw Error('Output must be outside checkout');fs.mkdirSync(output,{recursive:true});
let server,browser,done;const finished=new Promise(resolve=>{done=resolve;}),calls=[],allAPI=[],errors=[],pending=[];let holdA=true,fail=false,partial=false,failProfiles=false;
const payload=id=>({today:'2026-11-01',timeZone:'America/Toronto',hasMore:partial,chores:[{profileId:id,status:'queued',dueDay:'2026-11-02',title:'Task '+id+' tomorrow'},{profileId:id,status:'queued',dueDay:'2026-11-01',title:'Task '+id+' today'},{profileId:'wrong-profile',status:'queued',dueDay:'2026-11-02',title:'MUST_NOT_APPEAR'}]});
async function checkFamilyTaskPage({ wait, check, control, state }) {
  await control('profilesFail=0&partial=0&release=1');
  window.taskPhotos.dispose();
  const text = document.createElement('section');
  const visual = document.createElement('section');
  document.getElementById('app').replaceChildren(text, visual);
  document.body.dataset.avatarView = 'montre';
  const board = DisplayBoard.createScreen({ text, visual }, { space: 'family' });
  check(board.add({ kind: 'page', body: 'kids-tasks day=tomorrow' }), 'Family accepts the task page from Core');
  const frame = visual.querySelector('iframe');
  const child = () => frame?.contentDocument?.getElementById('child');
  const tasks = () => frame?.contentDocument?.getElementById('tasks');
  const reads = async () => (await state()).calls.filter(row => row.path.startsWith('/api/family/chores')).length;
  const before = await reads();
  await wait(() => child()?.options.length === 3);
  check(child().value === '' && text.hidden && await reads() === before, 'Family opens the task frame without choosing a profile');
  check(frame.contentDocument.getElementById('tomorrow').getAttribute('aria-pressed') === 'true', 'Family opens at the requested day');
  child().value = 'b';
  child().dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => tasks()?.textContent.includes('Task b tomorrow'));

  document.body.dataset.avatarView = 'plein';
  await wait(() => child().value === '' && child().options.length === 1 && !tasks().children.length);
  document.body.dataset.avatarView = 'montre';
  await wait(() => child().options.length === 3);
  check(child().value === '' && await reads() === before + 1, 'revealing Family again requires a new choice');
  visual.querySelector('.display-block-actions button:last-child').click();
  check(!visual.querySelector('iframe') && visual.hidden, 'closing the Family board detaches the task frame');
  return ['family-display-board', 'family-explicit-profile', 'family-avatar-hide-clears', 'family-close'];
}
async function journey(checkFamily){
 const wait=async predicate=>{const until=performance.now()+10000;while(!predicate()){if(performance.now()>until)throw Error('UI wait timeout');await new Promise(resolve=>setTimeout(resolve,20));}};
 const check=(condition,label)=>{if(!condition)throw Error(label);};
 const frame=document.querySelector('iframe'),d=()=>frame.contentDocument,child=()=>d().getElementById('child'),list=()=>d().getElementById('tasks'),status=()=>d().getElementById('status');
 const control=async query=>{await fetch('/fixture/control?'+query);};const state=async()=>{const r=await fetch('/fixture/state');return r.json();};
 const choose=value=>{child().value=value;child().dispatchEvent(new Event('change',{bubbles:true}));};
 const toggle=()=>document.querySelector('.page-presentation [data-action=toggle]').click();
 const closeKeyboard=()=>document.querySelector('.page-presentation').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 await wait(()=>child()?.options.length===3);check(child().value==='','no default profile');check((await state()).calls.length===1,'no chore request before explicit choice');
 choose('a');await wait(()=>window.fixtureChoreAStarted!==true);await new Promise(resolve=>setTimeout(resolve,50));choose('b');await wait(()=>list().textContent.includes('Task b tomorrow'));check(!list().textContent.includes('today')&&!list().textContent.includes('MUST_NOT'),'profile and tomorrow filters');
 await control('release=1');await new Promise(resolve=>setTimeout(resolve,70));check(!list().textContent.includes('Task a'),'late A cannot replace B');
 await window.captureTaskView?.();
 // The real photo overlay hides the parent region; profile data must be discarded.
 await control('hold=1');choose('a');await new Promise(resolve=>setTimeout(resolve,50));
 document.querySelector('.page-presentation [data-action=expand]').focus();
 window.taskPhotoClock+=60000;window.taskPhotos.tick();
 await wait(()=>window.taskPhotos.active());check(getComputedStyle(document.querySelector('.page-presentation')).display==='none','photos cover task view');
 await wait(()=>child().value===''&&list().children.length===0);
 await control('release=1');await new Promise(resolve=>setTimeout(resolve,70));check(list().children.length===0,'photo overlay discards late task response');
 const beforePhotoReturn=(await state()).calls.filter(c=>c.path.startsWith('/api/family/chores')).length;
 window.taskPhotos.activity({type:'pointerdown'});await wait(()=>child().options.length===3);
 check(child().value===''&&list().children.length===0,'photo return requires explicit profile');
 check((await state()).calls.filter(c=>c.path.startsWith('/api/family/chores')).length===beforePhotoReturn,'photo return cannot reload previous tasks');
 choose('b');await wait(()=>list().textContent.includes('Task b tomorrow'));
 document.body.dataset.avatarView='plein';await wait(()=>child().options.length===1&&child().value===''&&list().children.length===0);
 document.body.dataset.avatarView='montre';await wait(()=>child().options.length===3);
 check(child().value===''&&!list().children.length,'personal avatar return requires explicit profile');
 await control('hold=1');choose('a');await new Promise(resolve=>setTimeout(resolve,50));toggle();await wait(()=>child().value===''&&list().children.length===0);await control('release=1');await new Promise(resolve=>setTimeout(resolve,70));check(list().children.length===0&&child().value==='','close discards late response');
 const before=(await state()).calls.filter(c=>c.path.startsWith('/api/family/chores')).length;toggle();await wait(()=>child().options.length===3);check(child().value==='','reopen requires explicit profile');check((await state()).calls.filter(c=>c.path.startsWith('/api/family/chores')).length===before,'reopen cannot load previous profile');
 choose('b');await wait(()=>list().children.length===1);closeKeyboard();await wait(()=>list().children.length===0&&child().value==='');toggle();await wait(()=>child().options.length===3);
 Object.defineProperty(document,'hidden',{configurable:true,value:true});document.dispatchEvent(new Event('visibilitychange'));await wait(()=>child().options.length===1);Object.defineProperty(document,'hidden',{configurable:true,value:false});document.dispatchEvent(new Event('visibilitychange'));await wait(()=>child().options.length===3);check(child().value==='','tab return requires explicit choice');
 await control('fail=1');choose('b');await wait(()=>status().textContent.includes('indisponible'));check(list().children.length===0,'error clears previous task data');await control('fail=0&partial=1');d().getElementById('today').click();await wait(()=>list().textContent.includes('today'));d().getElementById('tomorrow').click();await wait(()=>list().textContent.includes('tomorrow'));check(d().getElementById('coverage').textContent.includes('partie'),'partial data disclosed');
 d().dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));d().dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}));
 closeKeyboard();await wait(()=>child().options.length===1);await control('profilesFail=1');toggle();await wait(()=>status().textContent.includes('profils sont indisponibles'));check(list().children.length===0&&child().value==='','profile error has no stale data');
 const familyCases = await checkFamily({ wait, check, control, state });
 const value=await state();check(value.allAPI.every(c=>c.method==='GET'),'all API requests GET only');check(value.allAPI.every(c=>/^\/api\/family\/(profiles|chores)(?:[?]|$)/.test(c.path)||/^\/api\/photos\/frame\/(?:status|next|aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa\/image)$/.test(c.path)),'all API routes exclude voice/session/details');check(value.calls.every(c=>/^\/api\/family\/(profiles|chores)(?:[?]|$)/.test(c.path)),'no voice/session or details route');
 await fetch('/fixture/result',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ok:true,cases:['photo-hide-clears','photo-late-response','photo-return-empty','explicit-profile','tomorrow','out-of-order','personal-avatar-hide-clears','close-late','reopen-empty','Escape','tab-return','read-error','partial','profile-error','no-mutations-or-voice',...familyCases],requestCount:value.calls.length,realDevicePermissions:0,liveModelCalls:0})});
}
(async()=>{
 const app=express();app.use(express.json());app.use((req,_res,next)=>{if(req.path.startsWith('/api/'))allAPI.push({method:req.method,path:req.url});if(req.path.startsWith('/api/family/'))calls.push({method:req.method,path:req.url});next();});
 app.use('/assets/household',express.static(publicDir));app.use('/js',express.static(path.join(core,'public/js')));
 const bootstrap="const original=window.fetch.bind(window);window.fetch=(url,options={})=>original(url,String(url).startsWith('/api/family/chores')?{...options,signal:undefined}:options);";
 app.use('/kid',(_req,res,next)=>{const send=res.sendFile.bind(res);res.sendFile=file=>file.endsWith('kids-tasks-screen.html')?res.type('html').send(fs.readFileSync(file,'utf8').replace('</head>','<script>'+bootstrap+'</script></head>')):send(file);next();});
 registerKidsTasksPage(app);
 app.get('/api/family/profiles',(_req,res)=>failProfiles?res.status(503).json({status:'error'}):res.json({data:{profiles:[{id:'a',displayName:'Fixture A'},{id:'b',displayName:'Fixture B'}]}}));
 app.get('/api/family/chores',(req,res)=>{const id=req.query.profileId;if(fail)return res.status(503).json({status:'error'});if(id==='a'&&holdA)pending.push(res);else res.json({data:payload(id)});});
 app.get('/fixture/control',(req,res)=>{if(req.query.hold)holdA=true;if(req.query.fail!==undefined)fail=req.query.fail==='1';if(req.query.partial!==undefined)partial=req.query.partial==='1';if(req.query.profilesFail!==undefined)failProfiles=req.query.profilesFail==='1';if(req.query.release){holdA=false;for(const response of pending.splice(0))if(!response.headersSent)response.json({data:payload('a')});}res.sendStatus(204);});
 app.get('/fixture/state',(_req,res)=>res.json({calls,allAPI}));app.post('/fixture/result',(req,res)=>{res.sendStatus(204);done(req.body);});app.get('/api/photos/frame/status',(_req,res)=>res.json({enabled:true,idleSeconds:30,intervalSeconds:30}));
 app.get('/api/photos/frame/next',(_req,res)=>res.json({id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',src:'/api/photos/frame/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/image'}));
 app.get('/api/photos/frame/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/image',(_req,res)=>res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="blue"/></svg>'));
 app.use('/api',(_req,res)=>res.status(403).json({status:'error'}));
 app.get('/host',(_req,res)=>res.type('html').send('<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/assets/household/idle-photos.css"><script src="/assets/household/idle-photos.js" defer></script><script src="/js/screen-pages.js" defer></script><script src="/assets/household/page-presentation.js" defer></script><script src="/assets/household/display-board.js" defer></script><style>body{margin:0;background:#0d1721;color:white;font-family:system-ui}iframe{border:0;width:100%;height:750px}button{padding:10px}header{padding:10px}.page-presentation-board[hidden]{display:none}</style></head><body><main id="app"><div class="conversation-layout"><div id="visual"></div></div></main><script>document.addEventListener("DOMContentLoaded",async()=>{AgentXScreenPages.configure([{id:"kids-tasks",label:"Tâches",href:"/kid",mode:"frame"}]);const p=NestorPagePresentation.mount({visual:document.getElementById("visual")});const card=document.createElement("article");card._screenTarget={page:"kids-tasks"};card.dataset.kind="page";const frame=document.createElement("iframe");frame.src="/kid?view=screen&day=tomorrow&profileId=a";card.append(frame);p.board.append(card);p.update([card]);window.taskPhotoClock=0;window.taskPhotos=NestorIdlePhotos.mount({host:document.getElementById("app"),space:"family",now:()=>window.taskPhotoClock,api:async route=>{const response=await fetch(route);return response.json();}});try{await ('+journey.toString()+')('+checkFamilyTaskPage.toString()+');}catch(error){await fetch("/fixture/result",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({ok:false,error:error.stack})});}});</script></body></html>'));
 server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const origin='http://127.0.0.1:'+server.address().port;
 if(mode==='chromium'){
  const {chromium}=require(process.env.AGENTX_PLAYWRIGHT_MODULE||'playwright');browser=await chromium.launch({headless:true,executablePath:process.env.AGENTX_BROWSER_EXECUTABLE});const context=await browser.newContext({viewport:{width:1050,height:1000}});await context.route('**/*',route=>new URL(route.request().url()).origin===origin?route.continue():route.abort());const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));await page.exposeFunction('captureTaskView',()=>page.screenshot({path:path.join(output,'tasks.png')}));await page.goto(origin+'/host');
 }else if(mode==='firefox'){
  const profile=fs.mkdtempSync('/tmp/agentx-tasks-fixture-');assert.match(profile,/^\/tmp\/agentx-tasks-fixture-[A-Za-z0-9]+$/);fs.writeFileSync(path.join(profile,'user.js'),['user_pref("network.proxy.type",1);','user_pref("network.proxy.http","127.0.0.1");','user_pref("network.proxy.http_port",9);','user_pref("network.proxy.ssl","127.0.0.1");','user_pref("network.proxy.ssl_port",9);','user_pref("network.proxy.no_proxies_on","127.0.0.1,localhost");'].join('\n'));const child=spawn('/usr/bin/firefox',['--headless','--no-remote','--profile',profile,origin+'/host'],{detached:true,stdio:['ignore','ignore','pipe'],env:{...process.env,MOZ_HEADLESS:'1'}});child.stderr.on('data',data=>fs.appendFileSync(path.join(output,'firefox-stderr.log'),data));browser={close:async()=>{if(child.exitCode===null){process.kill(-child.pid,'SIGTERM');await new Promise(resolve=>child.once('close',resolve));}fs.rmSync(profile,{recursive:true,force:true});}};
 }else throw Error('Unknown browser');
 let timer;const result=await Promise.race([finished,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Task journey exceeded90s')),90000);})]).finally(()=>clearTimeout(timer));result.browser=mode;result.errors=errors;fs.writeFileSync(path.join(output,'result.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));assert.equal(result.ok,true,result.error);assert.deepEqual(errors,[]);
})().catch(e=>{console.error(JSON.stringify({error:e.stack,errors}));process.exitCode=1;}).finally(async()=>{await browser?.close();server?.closeAllConnections();await new Promise(resolve=>server?server.close(resolve):resolve());});
