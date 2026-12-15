'use strict';

const { randomUUID } = require('crypto');
const profiles = require('../../public/js/chat/playground-profile-receipt');
const timeline = require('../../public/js/voice/voice-timeline');
const { comparisonRows } = require('../../public/js/chat/playground-comparison');

function fixture(path = '/panel', token = randomUUID()) {
  const endpoints = [];
  const env = {
    location: {pathname:path, hash:'#voice-test='+token}, crypto:{randomUUID},
    AgentXVoiceTimeline:timeline, addEventListener:jest.fn(),
    BroadcastChannel: class {
      constructor(name) { this.name=name; this.sent=[]; endpoints.push(this); }
      postMessage(data) {
        this.sent.push(data);
        for (const peer of endpoints) if (this!==peer && this.name===peer.name) peer.onmessage?.({data});
      }
      close() {}
    }
  };
  return { env, token, endpoints };
}

test('an explicitly linked Family turn shares comparable timing, the observed model and no private content', () => {
  const { env,token,endpoints } = fixture();
  const rows=[];
  profiles.listen(env,token,'family',r=>rows.push(r));
  const test=profiles.connect(env), originalId=randomUUID();
  const privateText='private transcript';
  test.turn('family',originalId,{model:{model:'example:7b'},routing:{backend:'agentx'},reply:{text:privateText},tools:['private-tool']});
  expect(rows).toHaveLength(0);
  const native={silenceMs:500,requestSent:100,firstDelta:300,firstSignalOutput:1200,sttServer:150,playbackOutcome:'completed',
    ttsRequested:400,ttsReady:600,ttsProvider:'kokoro',sttModel:'whisper',recognition:{mode:'early',text:privateText},clipId:'secret-clip'};
  test.timings('family',originalId,native);
  const family=rows[0];
  expect(family).toMatchObject({settings:{voiceProfile:'Family',engine:'agentx'},model:'example:7b',sttModel:'whisper',ttsProvider:'kokoro',
    metrics:{firstSignalMs:1700,firstVoiceTextMs:200,ttsMs:200,sttMs:150}});
  expect(family.metrics.firstTextMs).toBeUndefined();
  expect(JSON.stringify(endpoints[1].sent)).not.toMatch(/private transcript|private-tool|secret-clip/);
  expect(family.turnId).not.toBe(originalId);
  const playground={channel:'voice',metrics:{...timeline.comparisonReceipt({...native,firstDelta:350}).metrics,firstTextMs:275}};
  const comparison=comparisonRows(family,playground);
  const value=title=>comparison.find(row=>row.title===title);
  expect(value('Voice request → first reply text delta')).toMatchObject({a:'200 ms',b:'250 ms',difference:'+50 ms'});
  expect(value('Request → first visible text')).toMatchObject({a:'—',b:'275 ms',difference:'—'});
  test.timings('family',originalId,native);
  expect(rows).toHaveLength(1);
});

test('out-of-order revisions, other spaces or tokens, and ordinary page visits produce no extra receipt', () => {
  const {env,token,endpoints}=fixture();
  const received=[];
  const local=profiles.listen(env,token,'family',r=>received.push(r));
  const test=profiles.connect(env), id=randomUUID();
  test.timings('personal',id,{sttServer:42});
  test.timings('family',id,{sttServer:42});
  test.turn('family',id,{model:'late:model'});
  const [first,second]=endpoints[1].sent;
  local.onmessage({data:first});
  local.onmessage({data:{...second,scope:'personal',revision:99}});
  const foreign=profiles.listen(env,randomUUID(),'family',()=>{throw Error('unrelated token')});
  expect(foreign.name).not.toBe(local.name);
  expect(received).toHaveLength(2);
  expect(received[0].turnId).toBe(received[1].turnId);
  expect(received[1].model).toBe('late:model');
  env.location.hash='';
  expect(profiles.connect(env)).toBeNull();
});

test('unsolicited fields, markup, text and invalid timing values are discarded', ()=>{
  const data={contract:'agentx.playground.voice-test/v1',id:randomUUID(),scope:'reading',revision:1,model:'<script>',recognitionMode:'text with whitespace',metrics:{sttMs:0,ttsMs:-1,firstTextMs:123,text:'sensitive'},tools:['x']};
  const clean=profiles.clean(data);
  expect(clean).toEqual({turnId:data.id,channel:'voice',settings:{voiceProfile:'Reading'},metrics:{sttMs:0}});
});

test('classifies service notices and work acknowledgments without exporting tool names or passages', () => {
  const {env,token,endpoints}=fixture(), rows=[];
  profiles.listen(env,token,'family',v=>rows.push(v));
  const linked=profiles.connect(env), id=randomUUID();
  linked.timings('family',id,{sttServer:36});
  linked.turn('family',id,{phaseEvidence:{responseKind:'work_acknowledgment'},tools:{offered:['private_tool'],receipts:[{text:'secret answer'}]},knowledge:{used:true,passage:'secret'}});
  expect(rows.at(-1)).toMatchObject({responseKind:'work_acknowledgment',ragUsed:true,toolsOfferedCount:1,toolReceiptsCount:1});
  linked.turn('family',id,{tools:{reason:'automatic_service_notice'}});
  expect(rows.at(-1).responseKind).toBe('automatic_service_notice');
  expect(JSON.stringify(endpoints[1].sent)).not.toMatch(/private_tool|secret answer|passage/);
  const clean=profiles.clean({...endpoints[1].sent[0], sttModel:'/home/user/private-model', ttsVoice:'https://private-host/voice', toolsOfferedCount:-3});
  expect(clean).not.toHaveProperty('sttModel');
  expect(clean).not.toHaveProperty('ttsVoice');
  expect(clean).not.toHaveProperty('toolsOfferedCount');
});

test('closing or suspending the private diagnostics channel cannot interrupt the native turn', () => {
  const {env,endpoints}=fixture(), handlers={};
  env.addEventListener=(name,cb)=>{ handlers[name]=cb; };
  const profile=profiles.connect(env), id=randomUUID();
  endpoints[0].postMessage=()=>{throw Error('InvalidStateError');};
  expect(()=>profile.timings('family',id,{sttServer:120})).not.toThrow();
  handlers.pagehide({persisted:true});
  expect(()=>profile.timings('family',id,{playbackOutcome:'completed'})).not.toThrow();
  handlers.pageshow({persisted:true});
  profile.timings('family',id,{sttServer:120,playbackOutcome:'completed'});
  expect(endpoints[1].sent.at(-1).outcome).toBe('completed');
});
