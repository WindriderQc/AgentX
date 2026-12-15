'use strict';
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../../public/js/cluster-schedule-queue.js'),'utf8');
const readModel=require('../../src/services/heavyWorkQueueReadModel');
function request(id,state,extra={}) {
  return {id,title:id,state,priority:5,kind:'diagnostic',hosts:['native-host'],source:{type:'coding'},
    createdAt:'2026-10-01T00:00:00Z',...extra};
}
async function ui(jobs,runtime=null,native=null) {
  let click;const container={innerHTML:'',addEventListener:(_name,handler)=>{click=handler;}};
  const writes=jest.fn(()=>{throw Error('Presentation must never launch a native write');});
  const now=Date.now();
  const queue={authority:'core.heavy-work-queue',jobs:jobs.map(job=>readModel.project(job,{now})),
    summary:readModel.summarize(jobs,{now}),archivedCount:4};
  const context=vm.createContext({document:{getElementById:id=>id==='heavyQueueList'?container:null,querySelector:()=>null},
    fetchJSON:async url=>{if(url.endsWith('/runtime-coordination/active')){if(!runtime)throw Error('Unavailable');return runtime;}if(native && (url.includes('/api/pipeline/tasks/') || url.includes('/coding-dispatch/status')))return native(url);return queue;},fetch:writes,formatEvidenceTime:value=>value,
    esc:value=>String(value??'').replaceAll('&','&amp;').replaceAll('"','&quot;').replaceAll('<','&lt;'),console});
  vm.runInContext(source,context);await context.loadHeavyQueue();
  return {container,writes,ids:()=>[...container.innerHTML.matchAll(/data-queue-id="([^"]+)"/g)].map(match=>match[1]),
    click:action=>click({target:{closest:()=>({dataset:{queueAction:action}})}})};
}
test('a stale terminal result cannot displace current requests or unresolved runtime fences',async()=>{
  const jobs=[request('old-cancelled','cancelled',{priority:1}),request('waiting','requested',{priority:1}),
    request('running','running'),request('uncertain','uncertain',{priority:9}),
    request('reserved','reserved',{reservation:{start:'2099-01-01T00:00:00Z',end:'2099-01-01T01:00:00Z'}})];
  const original=JSON.stringify(jobs),view=await ui(jobs);
  expect(view.ids()).toEqual(['uncertain','running','reserved','waiting']);
  expect(view.container.innerHTML).toContain('À traiter · 4');
  expect(view.container.innerHTML).toContain('Terminées · 1');
  expect(JSON.stringify(jobs)).toBe(original);
  expect(view.writes).not.toHaveBeenCalled();
});
test('finished requests remain available with latest receipts first and active work is recoverable',async()=>{
  const view=await ui([request('older','completed',{finishedAt:'2026-10-01T00:00:00Z'}),
    request('latest','failed',{finishedAt:'2026-10-14T00:00:00Z'}),request('pending','requested')]);
  await view.click('finished');expect(view.ids()).toEqual(['latest','older']);
  await view.click('active');expect(view.ids()).toEqual(['pending']);
  expect(view.writes).not.toHaveBeenCalled();
});
test('pagination covers all pending requests and a view switch resets the page',async()=>{
  const view=await ui([...Array.from({length:12},(_,i)=>request('pending-'+i,'requested')),request('receipt','completed')]);
  expect(view.ids()).toHaveLength(10);await view.click('next');expect(view.ids()).toHaveLength(2);
  expect(view.container.innerHTML).toContain('En attente d’action · 12');
  await view.click('finished');expect(view.ids()).toEqual(['receipt']);
  await view.click('active');expect(view.ids()).toHaveLength(10);
  expect(view.writes).not.toHaveBeenCalled();
});

test('report campaigns use Core capabilities and expired start permission removes automatic status and Run now',async()=>{
  const open={start:new Date(Date.now()-60000).toISOString(),end:new Date(Date.now()+3600000).toISOString(),autoStart:true};
  const report={kind:'other',executor:{mode:'pipeline-report',pipelineId:'0123'},reservation:open};
  const view=await ui([request('report','reserved',report),request('expired-permission','reserved',{
    ...report,startBefore:new Date(Date.now()-1000).toISOString()})]);
  const card=id=>view.container.innerHTML.split('<article').find(part=>part.includes(`data-queue-id="${id}"`));
  expect(card('report')).toContain('En file automatique');
  expect(card('report')).toContain('data-queue-action="run"');
  expect(card('expired-permission')).toContain('En attente d’action');
  expect(card('expired-permission')).not.toContain('data-queue-action="run"');
  expect(view.container.innerHTML).toContain('En file automatique · 1');
  expect(view.container.innerHTML).toContain('En attente d’action · 1');
  expect(view.container.innerHTML).toContain('2 créneau(x) réservé(s)');
  expect(view.writes).not.toHaveBeenCalled();
});
test('expired unstarted reservations stay visible without displacing actionable slots',async()=>{
  const view=await ui([request('expired','reserved',{priority:1,reservation:{start:'2020-01-01T00:00:00Z',end:'2020-01-01T01:00:00Z'}}),
    request('<pending>','requested')]);
  expect(view.ids()).toEqual(['&lt;pending>','expired']);
  expect(view.container.innerHTML).toContain('window expired');
  await view.click('finished');expect(view.container.innerHTML).toContain('Aucune demande terminée');
  expect(view.writes).not.toHaveBeenCalled();
});
test('a reserved Profiler request says who starts it and offers Run now only inside its slot',async()=>{
  const open={start:new Date(Date.now()-60000).toISOString(),end:new Date(Date.now()+3600000).toISOString()};
  const later={start:new Date(Date.now()+3600000).toISOString(),end:new Date(Date.now()+7200000).toISOString()};
  const profile=(id,reservation)=>request(id,'reserved',{kind:'profiler',executor:{hostId:'fixture'},reservation});
  const view=await ui([profile('auto',{...later,autoStart:true}),profile('manual-open',{...open,autoStart:false}),
    profile('manual-later',{...later,autoStart:false}),request('custom','reserved',{reservation:open,executor:{mode:'operator'}})]);
  const card=id=>view.container.innerHTML.split('<article').find(part=>part.includes(`data-queue-id="${id}"`));
  expect(card('auto')).toContain('Starts automatically at its time');
  expect(card('auto')).not.toContain('data-queue-action="run"');
  expect(card('manual-open')).toContain('data-queue-action="run"');
  expect(card('manual-later')).toContain('Waits for you: use Run now during its slot');
  expect(card('manual-later')).not.toContain('data-queue-action="run"');
  expect(card('custom')).toContain('Started by its own executor');
  expect(card('custom')).not.toContain('data-queue-action="run"');
  expect(card('auto')).toContain('Change slot');
  expect(view.writes).not.toHaveBeenCalled();
});

test('an embedding reindex request offers Run now inside its slot, like a Profiler request',async()=>{
  const open={start:new Date(Date.now()-60000).toISOString(),end:new Date(Date.now()+3600000).toISOString(),autoStart:false};
  const view=await ui([request('reindex','reserved',{kind:'embedding-reindex',executor:{model:'qllama/bge-m3:f16',dimension:1024},reservation:open})]);
  const card=view.container.innerHTML.split('<article').find(part=>part.includes('data-queue-id="reindex"'));
  expect(card).toContain('data-queue-action="run"');
  expect(card).not.toContain('Started by its own executor');
});

test("a card names known hosts instead of raw Ollama URLs and keeps the URLs in its details",async()=>{
  const source=fs.readFileSync(path.join(__dirname,"../../public/js/cluster-schedule-queue.js"),"utf8");
  const container={innerHTML:"",addEventListener:()=>{}};
  const queue={authority:"core.heavy-work-queue",jobs:[request("named","requested",{hosts:["http://10.0.0.2:11434","http://10.0.0.9:3180"]})]};
  const context=vm.createContext({document:{getElementById:id=>id==="heavyQueueList"?container:null,querySelector:()=>null},
    fetchJSON:async()=>queue,formatEvidenceTime:value=>value,esc:value=>String(value??""),console,
    liveHostsData:[{id:"primary",name:"GPU A",url:"http://10.0.0.2:11434"}]});
  vm.runInContext(source,context);await context.loadHeavyQueue();
  const card=container.innerHTML.split("<details")[0];
  expect(card).toContain("GPU A, 10.0.0.9:3180");
  expect(container.innerHTML).toContain("Hôtes : http://10.0.0.2:11434, http://10.0.0.9:3180");
});

test('en cours stays above the two views; a reserved slot and a dispatch are not activity',async()=>{
  const now=Date.now();
  const view=await ui([request('reserved-future','reserved',{
    reservation:{start:new Date(now+30000).toISOString(),end:new Date(now+3600000).toISOString()}}),
  request('dispatch-no-receipt','dispatching')]);
  const current=view.container.innerHTML.match(/<section class="cs-heavy-current"[\s\S]*?<\/section>/)[0];
  expect(view.container.innerHTML.indexOf('En cours maintenant')).toBeLessThan(view.container.innerHTML.indexOf('À traiter'));
  expect(current).toContain('Aucun travail lourd en cours confirmé');
  expect(current).toContain('1 départ en attente de confirmation');
  expect(current).not.toContain('reserved-future');
  expect(current).not.toContain('dispatch-no-receipt');
  await view.click('finished');
  expect(view.container.innerHTML).toContain('En cours maintenant');
  expect(view.writes).not.toHaveBeenCalled();
});
test('current activity requires the exact fresh runtime identity, never host or reservation alone',async()=>{
  const now=Date.now(),d=x=>new Date(now+x).toISOString();
  const rows=[
    request('native-pair','running',{operation:{id:'op-prod-1'},hosts:['wrong-host'],dispatchedAt:d(-61000)}),
    request('same-host-only','running',{operation:{id:'op-old'},hosts:['actual-host'],dispatchedAt:d(-46000)}),
    request('stale-pair','running',{operation:{id:'op-stale'},hosts:['actual-host']})];
  const runtime={workloads:[{workloadId:'op-prod-1',hosts:['actual-host'],acquiredAt:d(-60000),heartbeatAt:d(-1000),expiresAt:d(50000)},
    {workloadId:'op-stale',hosts:['actual-host'],acquiredAt:d(-600000),heartbeatAt:d(-240000),expiresAt:d(20000)}]};
  const view=await ui(rows,runtime);
  const panel=view.container.innerHTML.match(/<section class="cs-heavy-current"[\s\S]*?<\/section>/)[0];
  expect(panel).toContain('Hôtes actifs : actual-host');
  expect(panel).toContain('Ressources prises :');
  expect(panel).toContain('Départ demandé :');
  expect((panel.match(/Activité confirmée/g)||[])).toHaveLength(1);
  expect((panel.match(/activité non confirmée/g)||[])).toHaveLength(2);
  expect(view.writes).not.toHaveBeenCalled();
});
test('an unreachable live source leaves the queue and does not label recorded work live',async()=>{
  const view=await ui([request('record-without-live','running',{operation:{id:'unreachable'}})],null);
  expect(view.container.innerHTML).toContain('Activité en direct indisponible');
  expect(view.container.innerHTML).toContain('Exécution enregistrée, activité non confirmée');
  expect(view.ids()).toEqual(['record-without-live']);
  expect(view.writes).not.toHaveBeenCalled();
});

test('an exact native report can be running while the heavy-work row still says dispatching',async()=>{
  const ago=n=>new Date(Date.now()-n).toISOString();
  const r=request('rapport-vérifié','dispatching',{executor:{mode:'operator'},source:{type:'coding',taskId:'0482'},dispatchId:'dispatch-fixture'});
  const r2=request('rapport-ancien','dispatching',{executor:{mode:'operator'},source:{type:'coding',taskId:'0483'},dispatchId:'d-ancien'});
  const id='1ad8ecbe-19e1-47ee-8e19-06333bc9bc01';
  const taskFor=(pipelineId,queueRequestId,dispatchId)=>({pipelineId,status:'in_progress',codingResult:{profile:'report'},
    codingReportAuthority:{bindings:[{queueRequestId,dispatchId,requestId:id}]}});
  const calls=[];
  const view=await ui([r,r2],null,async url=>{
    calls.push(url);
    if(url.endsWith('/0482'))return {task:taskFor('0482',r.id,'dispatch-fixture')};
    if(url.endsWith('/0483'))return {task:taskFor('0483',r2.id,'incorrect')};
    return {observedAt:ago(1000),run:{requestId:id,pipelineId:'0482',phase:'running',executorLabel:'Executor vérifié',
      progress:{phase:'running',heartbeatAt:ago(2000),startedAt:ago(20000)}}};
  });
  const panel=view.container.innerHTML.match(/<section class="cs-heavy-current"[\s\S]*?<\/section>/)[0];
  expect(panel).toContain('rapport-vérifié');
  expect(panel).toContain('Hôtes actifs : Executor vérifié');
  expect(panel).toContain('Début enregistré :');
  expect(panel).not.toContain('rapport-ancien');
  expect(panel).toContain('1 départ en attente de confirmation');
  expect(calls).toHaveLength(3);
  expect(view.writes).not.toHaveBeenCalled();
});
