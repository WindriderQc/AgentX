'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lookup, TASK } = require('./lookup.cjs');
const packet = { question: 'Which PR?', sources: [{id:'a',text:'PR #1719 was merged.'}] };
const good = { evidence: [{sourceId:'a',quote:'PR #1719'}] };
const cfg = () => ({status:'success',data:{backgroundLookupGuardVersion:1,taskModels:{[TASK]:{host:'fixture-cpu',model:'fixture-model'},daily_operator:{host:'primary',model:'big'}},hosts:{'fixture-cpu':'http://cpu:11435',primary:'http://gpu:11434'}}});
const headers = {'x-agentx-background-lookup-guard':'1','x-agentx-context-window':'4096','x-agentx-context-source':'host_preference_pin','x-agentx-context-truncation-risk':'false','x-routing-task-type':TASK,'x-routed-host-key':'fixture-cpu','x-routed-host':'http://cpu:11435','x-resolved-model':'fixture-model','x-routing-source':'configured_host','x-agentx-context-truncated':'false','x-agentx-context-condensed':'false'};
function fixture({config=cfg(), result={done:true,done_reason:'stop',response:JSON.stringify(good)}, overrideHeaders={}, status=200, networkError=false}={}) {
  const calls=[];
  const fetchImpl=async (url, options) => {
    calls.push({url, options});
    if (url.endsWith('/api/router/config')) return Response.json(config);
    if(networkError) throw new Error('lost reply');
    return Response.json(result,{status,headers:{...headers,...overrideHeaders}});
  };
  return {calls,run:(p=packet,opts={})=>lookup(p,{core:'https://core.test',expectedHost:'fixture-cpu',expectedModel:'fixture-model',expectedContext:4096,parentId:'parent-1',fetchImpl,...opts})};
}
test('calls exact route once without model/host override; records identity and verbatim quote',async()=>{
  const f=fixture(), r=await f.run(); const b=JSON.parse(f.calls[1].options.body);
  assert.equal(f.calls.length,2); assert.equal(b.taskType,TASK); assert.deepEqual(b.backgroundLookupExpectation,{version:1,hostKey:'fixture-cpu',hostUrl:'http://cpu:11435',model:'fixture-model',contextSize:4096}); assert.equal(b.host,undefined); assert.equal(b.model,undefined); assert.equal(b.tools,undefined); assert.equal(b.allowCrossModelFallback,false); assert.equal(b.telemetry.correlationId,r.receipt.requestId); assert.equal(b.telemetry.workItemId,'parent-1'); assert.equal(r.receipt.overlapVerified,false); assert.deepEqual(r.evidence,good.evidence);
});
test('rejects wrong default or same parent host before dispatch',async()=>{ for(const alter of [c=>c.data.taskModels[TASK].host='primary',c=>c.data.taskModels.daily_operator.host='fixture-cpu',c=>c.data.hosts.primary='http://cpu:11435',c=>delete c.data.taskModels[TASK],c=>c.data.taskModels[TASK].model='wrong']){ const c=cfg();alter(c);const f=fixture({config:c});await assert.rejects(f.run(),/ROUTE_NOT_ISOLATED/);assert.equal(f.calls.length,1); }});
test('rejects unexpected actual host, model, route, degradation or truncated context',async()=>{for(const h of [{'x-routed-host-key':'primary'},{'x-routed-host':'http://gpu:11434'},{'x-resolved-model':'other'},{'x-routing-task-type':'daily_operator'},{'x-routing-source':'fallback'},{'x-agentx-degraded':'true'},{'x-agentx-context-truncated':'true'},{'x-agentx-context-condensed':'true'}]){const f=fixture({overrideHeaders:h});await assert.rejects(f.run(),/UNEXPECTED_EXECUTION_ROUTE_OR_CONTEXT/);assert.equal(f.calls.length,2);}});
test('rejects hallucinated quotes and unknown source IDs',async()=>{for(const evidence of [[{sourceId:'a',quote:'PR #9999'}],[{sourceId:'b',quote:'PR #1719'}]]) {const f=fixture({result:{done:true,response:JSON.stringify({evidence})}});await assert.rejects(f.run(),/UNSUPPORTED_QUOTE/);}});
test('no evidence is distinct from failure',async()=>{const f=fixture({result:{done:true,response:'{"evidence":[]}'}});assert.equal((await f.run()).status,'no_evidence');});
test('rejects malformed, incomplete, or truncated model output',async()=>{for(const result of [{done:true,response:'not JSON'},{done:false,response:JSON.stringify(good)},{done:true,done_reason:'length',response:JSON.stringify(good)},{done:true,response:'{"evidence":[],"action":"write"}'}]){const f=fixture({result});await assert.rejects(f.run());}});
test('busy or uncertain dispatch never retries',async()=>{for(const opts of [{status:409},{status:503},{networkError:true}]){const f=fixture(opts);await assert.rejects(f.run(),/NO_RETRY/);assert.equal(f.calls.length,2);}});
test('bounds inputs and refuses caller-supplied routing or extra permissions',async()=>{for(const p of [{...packet,host:'primary'},{question:'q',sources:[{id:'a',text:'x'.repeat(4000)}]},{question:'q',sources:[packet.sources[0],packet.sources[0]]}]){const f=fixture();await assert.rejects(f.run(p));assert.equal(f.calls.length,0);}});
test('requires an explicit operator policy',async()=>{const f=fixture();await assert.rejects(f.run(packet,{expectedHost:''}),/MISSING_OPERATOR_POLICY/);assert.equal(f.calls.length,0);});
test('accepts pinned context suffix used by Core and topology principal in pooled mode',async()=>{const c=cfg();c.data.taskModels.daily_operator={role:'conversation',group:'fixture-group'};c.data.topology={principal:{ok:true,host:'primary',url:'http://gpu:11434',role:'pooled'}};const f=fixture({config:c,overrideHeaders:{'x-routing-source':'configured_host+pin-ctx'}});assert.equal((await f.run()).status,'evidence_found');});
test('refuses unresolved topology or principal on the same endpoint',async()=>{for(const p of [{ok:false,reason:'switch_in_progress'},{ok:true,host:'fixture-cpu',url:'http://cpu:11435'}]){const c=cfg();c.data.taskModels.daily_operator={role:'conversation'};c.data.topology={principal:p};const f=fixture({config:c});await assert.rejects(f.run(),/ROUTE_NOT_ISOLATED/);assert.equal(f.calls.length,1);}});
test('uncertain dispatch keeps the original correlation identity for reconciliation',async()=>{const f=fixture({networkError:true});await assert.rejects(f.run(),e=>e.code==='DISPATCH_OUTCOME_UNKNOWN_NO_RETRY'&&e.requestId===JSON.parse(f.calls[1].options.body).telemetry.correlationId&&e.parentId==='parent-1');});

test('legacy Core or wrong guard version is refused before any POST', async () => {
  for (const version of [undefined, 0, 2]) { const c=cfg(); c.data.backgroundLookupGuardVersion=version; const f=fixture({config:c}); await assert.rejects(f.run(), /CORE_LOOKUP_GUARD_UNAVAILABLE/); assert.equal(f.calls.length,1); }
});
test('guard acknowledgement, pin context and no truncation risk are mandatory', async () => {
  for (const h of [{'x-agentx-background-lookup-guard':'0'},{'x-agentx-context-window':'32768'},{'x-agentx-context-source':'caller'},{'x-agentx-context-truncation-risk':'true'}]) { const f=fixture({overrideHeaders:h}); await assert.rejects(f.run(),/UNEXPECTED_EXECUTION_ROUTE_OR_CONTEXT/); assert.equal(f.calls.length,2); }
});
test('expected context must be explicit and positive', async () => { const f=fixture(); await assert.rejects(f.run(packet,{expectedContext:0}),/MISSING_OPERATOR_POLICY/); assert.equal(f.calls.length,0); });
