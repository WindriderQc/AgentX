'use strict';
const fs = require('node:fs');
const report = {};
async function read(base, path, fields) {
  try {
    const res=await fetch('http://127.0.0.1:'+base+path,{signal:AbortSignal.timeout(11500),headers:{'x-service-caller':'offline-recovery-probe','x-agentx-caller':'operator'}});
    const content=await res.text();
    let x;
    try{x=JSON.parse(content)}catch{x={}}
    return {http:res.status, ...fields(x,content)};
  } catch(e){return {unavailable:e.name}}
}
const health=x=>({ok:x.ok===true,db:x.db,mongo:x.details?.mongodb?.status||x.details?.mongodb,ollama:x.details?.ollama?.status||x.details?.ollama?.state,vector:x.vectorStore?.healthy});
const plain=x=>({ok:x.status==='ok'||x.status==='live'||x.ok===true});
(async()=>{
const gets={core:[3080,'/health',health],benchmark:[3081,'/health',health],rag:[3082,'/health',health],data:[3083,'/health',health],
 nestor:[18801,'/health',plain],general:[18802,'/health',plain],
 qdrant:[6333,'/readyz',()=>({})],web:[3080,'/dad',(x,t)=>({page:t.includes('<title>AgentX · Nestor</title>')&&t.includes('id="app"')&&t.includes('id="runtimePill"')})],
 catalog:[3080,'/api/voice-personas/catalog',x=>({backend:x.data?.runtime?.defaultBackend,ok:x.ok||x.status==='success'})],
 profile:[3080,'/api/voice-personas/private/hermes-profile',x=>({available:x.data?.coreAlias===true,code:x.code})],
 ragStatus:[3082,'/api/rag/status',x=>{const d=x.data||x;return{ready:d.serviceReady,queryReady:d.queryReady,docs:d.documentCount,chunks:d.chunkCount,freshness:d.freshness?.state}}],
 ragProxy:[3080,'/api/rag/status',x=>{const d=x.data||x;return{ready:d.serviceReady,docs:d.documentCount,chunks:d.chunkCount}}],
 };
 if (checkLegacy) gets.openclaw=[18803,'/health',plain];
 await Promise.all(Object.entries(gets).map(async([name,args])=>report[name]=await read(...args)));
 try{report.runner={ok:Date.now()-fs.statSync('/jobs/runner.json').mtimeMs<30000}}catch{report.runner={ok:false}}
 console.log(JSON.stringify(report));
})().catch(()=>process.exitCode=1)
