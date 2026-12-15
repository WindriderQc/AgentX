'use strict';
const { createConversationContinuity } = require('../../../src/services/routing/conversationContinuity');
const { inferenceConflict } = require('../../../src/services/runtimeInferenceConflict');
const { projectWeather } = require('../../../src/services/livingSourceWeather');
const primary = 'http://127.0.0.1:11434', guardian = 'http://127.0.0.2:11434';
const mode = process.env.FAMILY_WEATHER_ROUTE || 'primary';
const routes = [];
function options() {
  const stamp = new Date(Date.now() - 60000).toISOString();
  const current = projectWeather({ fetchedAt: stamp, observedAt: stamp, condition: 'Nuageux', temperatureC: 4, windKmh: 17 });
  return { conversationEnv: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', HOUSEHOLD_FAMILY_TOOLS: 'source_read',
    HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT: 'true' }, ambient: { preparedWeather: async () => ({ current }) },
    continuityExecute: createConversationContinuity({
      readPolicy: () => JSON.stringify({hosts:['guardian']}),
      readSnapshot: async () => ({hosts:{primary,guardian},tasks:{voice_persona_chat:{model:'fixture-primary',hostUrl:primary,pinAligned:true,contextSize:32768}}}),
      deps:{hostPreferenceService:{getByHost:async()=>({pinnedModels:[{model:'fixture-guardian',contextSize:8192}]})},
        assertHostAvailableForConsumer:async()=>{},modelsMatch:(a,b)=>a===b,fetch:async()=>Response.json({models:[]})},
      execute: async body => {
        const follow = routes.length > 0;
        if (body.model !== 'fixture-primary') throw Error('Unexpected nonresident dispatch');
        const busy = mode === 'busy' || mode === 'return' && !follow;
        routes.push(busy ? 'inference_active' : 'primary');
        if (busy) {
          const now = new Date();
          const failure = inferenceConflict({inferences:[{state:'ACTIVE',mode:'shared',host:primary,model:body.model,
            acquiredAt:now,expiresAt:new Date(+now+60000)}]}, {mode:'exclusive',host:primary,resourceIds:[]}, now);
          throw Object.assign(Error('Synthetic admission refusal'),{code:'RUNTIME_INFERENCE_ADMISSION_DENIED',failure});
        }
        const context = body.messages.map(message=>String(message.content)).join('\n');
        const sourced = context.includes('"windKmh":17') && context.includes('"temperatureC":4');
        const text = !sourced ? 'Observation indisponible.' : follow ? 'Le vent souffle à 17 kilomètres par heure.' : 'Il fait 4 degrés Celsius. Nuageux.';
        return {ok:true,body:{message:{content:text}},metadata:{model:body.model}};
      }
    }) };
}
function install(app) {
  const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  app.get('/api/photos/frame/status',(_req,res)=>res.json({data:{enabled:true,idleSeconds:120,intervalSeconds:30}}));
  app.get('/api/photos/frame/next',(_req,res)=>res.json({data:{id,src:'/api/photos/frame/'+id+'/image'}}));
  app.get('/api/photos/frame/'+id+'/image',(_req,res)=>res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20"/></svg>'));
  app.get('/fixture/weather-route',(_req,res)=>res.json({mode,routes}));
}
async function journey() {
  const check=(ok,msg)=>{if(!ok)throw Error(msg);};
  const wait=async fn=>{for(let i=0;i<1000;i++){if(await fn())return;await new Promise(r=>setTimeout(r,10));}throw Error('Fixture step timed out');};
  const state=()=>document.querySelector('#conversationPresence')?.dataset.state;
  const snapshot=async()=>(await fetch('/fixture/state')).json();
  await wait(()=>state()==='listening');window.weatherFixtureReady=true;
  await wait(()=>document.querySelector('.nestor-idle-photos img')?.naturalWidth>0);
  await say('Hey Nestor');
  await wait(()=>document.querySelector('.nestor-idle-photos')?.hidden && state()==='listening');
  check((await snapshot()).sessions[0].turns.length===0,'Wake must not become a model request');
  const outcomes = [], originalFetch = window.fetch.bind(window);
  window.fetch = async (url, init) => {
    const response = await originalFetch(url, init);
    if (new URL(url, location.href).pathname.endsWith('/turns/text')) {
      outcomes.push(response.clone().text().then(text => {
        const done = text.trim().split('\n').map(JSON.parse).find(frame => frame.type === 'done').data;
        return done.tools?.conversationContinuity || done.tools?.conversationRelay || {};
      }));
    }
    return response;
  };
  const proof=[];
  for(const [i,q] of ['Quelle est la météo dehors ?', 'Et le vent ?'].entries()){
    const before=await snapshot(), prior=window.playEvents.length;
    await say(q);
    await wait(async()=>{const x=await snapshot();return state()==='listening' && x.sessions[0].turns[i]?.voiceTimings?.playbackOutcome==='completed';});
    const x=await snapshot(), row=x.sessions[0].turns[i], t=row.voiceTimings, audio=x.synthesis.slice(before.synthesis.length).join(' ');
    check(x.sessions.length===1 && x.sessions[0].id===before.sessions[0].id && x.sessions[0].turns.length===i+1,'Expected same session, one new turn');
    check(window.playEvents.length>prior && t.firstSignalScheduled!=null,'Missing scheduled reply signal');
    if (i === 0) {
      check(t.wake?.mode === 'separate' && Number.isFinite(t.wake.onsetToEndpointMs) && Number.isFinite(t.firstSignalOutput),
        'Photo-frame wake must bind the detected onset to the first answer signal on its saved turn');
    } else check(!t.wake, 'A follow-up must not inherit the preceding wake');
    const value=i?/17 kilomètres/:/4 degrés/;
    check(value.test(row.replyText) && value.test(audio),'Verified weather missing in final or speech: '+JSON.stringify({reply:row.replyText,audio}));
    const route = await (await fetch('/fixture/weather-route')).json(), receipt = await outcomes[i];
    if (route.routes[i] === 'inference_active') {
      check(receipt.primaryRefusal?.cause === 'inference_active' && receipt.reason === 'family_weather', 'Missing source-backed refusal receipt');
    }
    proof.push({turn:i+1,playback:t.playbackOutcome,listening:true,route:receipt.reason || 'primary'});
  }
  return {ok:true,...await (await fetch('/fixture/weather-route')).json(),pictureLoaded:true,turns:proof,sessions:1,liveModelCalls:0};
}
module.exports={options,install,journey};
