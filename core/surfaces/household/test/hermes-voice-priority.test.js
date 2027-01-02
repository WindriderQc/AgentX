'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createConversationExecutor } = require('../conversation-executor');
const { packById } = require('../packs');
const { householdUserText } = require('../../../src/services/conversations/protectedSources');
const { tryVoiceRelay } = require('../../../src/services/conversations/hermesVoicePriority');
const env = { HOUSEHOLD_HERMES_VOICE_PRIORITY: 'true', HOUSEHOLD_SPOKEN_RELAY_HOST: 'backup',
  HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
function request() {
  return { text: 'Test fictif', [householdUserText]: 'Test fictif', channel: 'voice', backend: 'hermes',
    session: { sessionId: 'scope', scopeId: 'personal', packId: 'personal_operator' },
    turnId: 'new', pack: packById('personal_operator'), streaming: true, localLayout: true,
    history: [{ role: 'assistant', content: 'PRIVATE_FIXTURE' }], turnContext: 'PRIVATE_FIXTURE' };
}

test('resident occupancy is a boolean from authenticated aggregate health only', async () => {
  const {createHermesTransport}=require('../../../src/services/conversations/hermesTransport');
  for (const [platform,active_runs,expected] of [['hermes-agent',1,true],['hermes-agent',0,false],
    ['hermes-agent',-1,false],['hermes-agent','1',false],['other',1,false]]) {
    const transport=createHermesTransport({env:{HOUSEHOLD_HERMES_URL:'http://localhost',HOUSEHOLD_HERMES_TOKEN:'fixture'},
      fetchImpl:async(url,options)=>{
        assert.equal(url,'http://localhost/health/detailed');
        assert.equal(options.method,'GET');
        assert.equal(options.headers.Authorization,'Bearer fixture');
        assert.equal(options.headers['X-Hermes-Session-Key'],undefined);
        assert.equal(options.body,undefined);
        return Response.json({platform,api_server:{active_runs},private:'ignored'});
      }});
    assert.equal(await transport.hasActiveRuns(AbortSignal.timeout(1000)),expected);
  }
});

test('a busy personal voice turn consumes exactly one scoped relay and retains its attribution', async () => {
  let calls = 0;
  const execute = createConversationExecutor({ env, hermesClient: async () => assert.fail('native dispatch'),
    inference: { conversation: async (body, options) => {
      calls++;
      assert.deepEqual(body.messages, [{role:'user', content:'Test fictif'}]);
      assert.equal(body.model, 'agentx-primary');
      assert.equal(options.relayHostKey, 'backup');
      assert.ok(options.voicePriority && options.requireOccupied && options.directRelay);
      assert.equal(options.relayTools, undefined);
      assert.doesNotMatch(JSON.stringify({body,options}), /PRIVATE_FIXTURE/);
      return { ok:true, body:{ message:{content:'Réponse'} }, metadata:{ conversationContinuity:{
        state:'backup', reason:'primary_busy', model:'pin', hostKey:'backup' } } };
    } } });
  const result = await execute(request());
  assert.equal(result.text, 'Réponse');
  assert.equal(result.tools.conversationRelay.completed, true);
  assert.equal(result.tools.conversationRelay.hostKey, 'backup');
  assert.equal(calls, 1);
});

test('an idle primary keeps Hermes and an uncertain relay never falls through to it', async () => {
  let native = 0;
  const make = conversation => createConversationExecutor({env, hermesClient: async () => { native++; return {text:'Native'}; },
    inference:{conversation}});
  assert.equal((await make(async () => null)(request())).text, 'Native');
  for (const result of [undefined, { ok:true, metadata:{} }, { ok:false }]) {
    await assert.rejects(make(async () => result)(request()), {code:'RUNTIME_INFERENCE_COMPLETION_FAILED'});
  }
  await assert.rejects(make(async () => { throw Error('unknown'); })(request()), /unknown/);
  assert.equal(native,1);
});

test('ineligible turns, active runs, duplicate identities and disabled policies stay on their existing paths', async () => {
  const inference = {conversation:async()=>assert.fail('unexpected dispatch')};
  const r=request();
  for(const overrides of [{channel:'text'}, {pageSelected:true}, {streaming:false}, {backend:'openclaw'},
    {applicationEvent:{}}, {attachments:[{}]}, {pack:{childSafe:true}}, {model:'fixed'}, {openTarget:{}},
    ...[{ephemeral:true},{agentId:'specialist'},{llmx:true},{scopeId:'family'},{hermesRuntime:{turnId:'new',state:'completed'}},
      {hermesRuntime:{turnId:'old',state:'running'}}, {hermesRuntime:{state:'completed',receipt:{partial:true}}}]
      .map(x=>({session:{...r.session,...x}}))]) {
    assert.equal(await tryVoiceRelay({...r,...overrides},{inference,env}),null);
  }
  for(const overrides of [{HOUSEHOLD_HERMES_VOICE_PRIORITY:undefined},{HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY:'true'},
    {HOUSEHOLD_SPOKEN_RELAY_HOST:''},{HOUSEHOLD_CONVERSATION_RELAY_ENABLED:'false'},{HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY:'false'}]) {
    assert.equal(await tryVoiceRelay(r,{inference,env:{...env,...overrides}}),null);
  }
  await assert.rejects(tryVoiceRelay({...r,text:'changed'},{inference,env}),{code:'HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED'});
});

const { voiceRelayDialogue } = require('../../../src/services/conversations/voiceRelayDialogue');
const { fingerprint } = require('../../../src/services/conversations/relayContext');
const { createPresentationCompanion } = require('../../../src/services/conversations/presentationCompanion');
const active = { ...request().session, status:'active', modeId:'regular', backend:'hermes' };
const current = { session:active, turnId:'new', text:'Et le deuxième ?' };

function sample(traceId, relay = false) {
  const inputText = 'Liste : lampe et carnet', replyText = 'Voilà.';
  const body = '- lampe\n- carnet';
  return { ...active, traceId, channel:'voice', inputText, replyText, outcome:'completed',
    inputSha256:fingerprint(inputText), replySha256:fingerprint(replyText),
    written:{ version:1, revision:1, status:'complete', sourceTurnId:traceId, segments:[{kind:'display',blockId:'b'}] },
    display:[{id:'b', kind:'list', body}], toolEvidence:relay
      ? { authority:'agentx/ollama', receipts:[], conversationRelay:{ authority:'core.conversation-continuity', role:'relay',
        requestSha256:fingerprint(inputText), hostKey:'backup', model:'pin', completed:true } }
      : { authority:'hermes', sessionKey:'agentx:personal:scope', runId:'original', status:'observed', receipts:[] } };
}
const rows = (...values) => ({listTurns:async(query,options)=>{
  assert.deepEqual(query,{sessionId:'scope',scopeId:'personal',packId:'personal_operator'});
  assert.equal(options.limit,33);
  return values;
}});

test('only a confirmed browser selection can label a canonical card, never browser text', async t => {
  const s = createPresentationCompanion();
  t.after(()=>s.close());
  const first = sample('first');
  const opts = {sessionId:'scope',turnId:'one',enabled:true,localOnly:true};
  s.begin(opts).committed(first);
  s.observe('scope','one',1,{status:'visible',kind:'list',text:'- lampe - carnet',id:'IGNORE',revision:'IGNORE'});
  const {priorCard} = s.begin({...opts,turnId:'two'});
  assert.equal(priorCard.traceId,'first');
  assert.doesNotMatch(JSON.stringify(priorCard), /IGNORE|lampe/);
  const actual = await voiceRelayDialogue(rows(first),current,priorCard);
  assert.equal(actual.keepLocal,false);
  assert.match(actual.history[1].content,/Carte sélectionnée \(list\)\n- lampe\n- carnet/);
  for (const change of [{hash:'wrong'}, {sourceRevision:2}, {traceId:'other'}, {blockId:'fake'}]) {
    const old = await voiceRelayDialogue(rows(first),current,{...priorCard,...change});
    assert.doesNotMatch(old.history[1].content,/sélectionnée/);
  }
});

test('recent completed pairs remain ordered, scoped, bounded and local on an explicit relay follow-up', async () => {
  const source = rows({traceId:'new',outcome:'pending'},sample('later',true),sample('earlier'),sample('excluded'));
  const result = await voiceRelayDialogue(source,current);
  assert.deepEqual(result.history.map(m=>m.role),['user','assistant','user','assistant']);
  assert.equal(result.keepLocal,true);
  assert.equal((await voiceRelayDialogue(source,{...current,text:'Quel temps fait-il ?'})).keepLocal,false);
  for (const override of [{ephemeral:true},{scopeId:'family'},{agentId:'other'},{llmx:true},{status:'closed'}]) {
    assert.equal(await voiceRelayDialogue({listTurns:()=>assert.fail('read')},{...current,session:{...active,...override}}),null);
  }
});

test('rejected or incomplete evidence breaks the chain without exposing older content', async () => {
  for(const mutate of [r=>r.sessionId='other', r=>r.scopeId='family', r=>r.modeId='other', r=>r.clientTurnId='new',
    r=>r.replyText='altered',r=>r.inputText='changed',r=>r.attachments=[{}],r=>r.interrupted=true,r=>r.outcome='failed',
    r=>r.toolEvidence.receipts.push({}),r=>r.toolEvidence.sessionKey='other',r=>r.written.gap=true,
    r=>r.written.status='partial',r=>r.display[0].partial=true,r=>r.display[0].kind='secret',r=>r.display[0].body='x'.repeat(2001),
    r=>r.written.segments=[],r=>r.speaker={agentId:'other'},r=>r.textRetention='preview-only']) {
    const first=sample('bad');mutate(first);
    assert.equal(await voiceRelayDialogue(rows(first,sample('old')),current),null);
  }
  const relay=sample('bad',true);
  relay.toolEvidence.conversationRelay.requestSha256='mismatch';
  assert.equal(await voiceRelayDialogue(rows(relay),current),null);
});

test('native explicit input never receives local history or its reader, even on fallthrough',async()=>{
  let reads=0;
  const run=createConversationExecutor({env,conversations:rows(sample('one')),inference:{conversation:async(body,opts)=>{
    if (opts.readVoiceDialogue) {
      reads++;
      assert.equal(await opts.readVoiceDialogue(false),null);
      assert.equal((await opts.readVoiceDialogue(true)).history.length,2);
    }
    return null;
  }},hermesClient:async r=>{
    assert.deepEqual(r.history,[]);
    assert.equal(r.readVoiceDialogue,undefined);
    assert.equal(r.priorCard,undefined);
    assert.doesNotMatch(JSON.stringify(r),/PRIVATE_FIXTURE|lampe/);
    return {text:'ok'};
  }});
  for(const flags of [{localDialogue:true}, {localDialogue:false}, {localDialogue:true,localLayout:false}])
    await run({...request(),session:active,...flags});
  assert.equal(reads,1);
});

function spoken(id, question, reply, relay=false) {
  const row=sample(id,relay);
  Object.assign(row,{inputText:question,replyText:reply,inputSha256:fingerprint(question),replySha256:fingerprint(reply),display:[]});
  row.written.segments=[{kind:'text',text:reply}];
  if (relay) row.toolEvidence.conversationRelay.requestSha256=row.inputSha256;
  return row;
}
function list(name,body) {
  const row=sample(name);
  row.display[0]={...row.display[0],title:name,body};
  return row;
}

test('a recent correction survives native turns without disclosing unrelated pairs',async()=>{
  const source=list('Matin','- lait\n- café');
  const before=spoken('a','Correction du matin, le deuxième devient jus.','Jus',true);
  const latest=spoken('b','Mise à jour du matin, remplace le jus par du thé.','Thé',true);
  const noise=Array.from({length:9},(_,i)=>spoken('n'+i,'Autre demande privée','Non pertinent'));
  const probe={...current,text:'Le deuxième du matin ?'};
  const result=await voiceRelayDialogue(rows(...noise,latest,before,source),probe);
  assert.equal(result.keepLocal,true);
  assert.equal(result.corrected,true);
  assert.equal(result.history.length,4);
  assert.equal(result.history.at(-1).content,'Thé');
  assert.doesNotMatch(JSON.stringify(result),/privée|Non pertinent|Correction du matin/);
  const expired=await voiceRelayDialogue(rows(...noise,...noise,...noise,...noise,source),probe);
  assert.doesNotMatch(JSON.stringify(expired),/café/);
  const barrier=await voiceRelayDialogue(rows(noise[0],{...noise[1],interrupted:true},latest,source),probe);
  assert.doesNotMatch(JSON.stringify(barrier),/café|Thé/);
  assert.equal(await voiceRelayDialogue(rows(latest,source),{...current,text:'Nouveau sujet. Le deuxième jour ?'}),null);
});

test('multiple candidate lists require clarification and the selected subject retains the prior question',async()=>{
  const a=list('Atelier','- marteau\n- clou'),b=list('Cuisine','- poêle\n- four');
  const update=spoken('change','Correction pour l’atelier, le deuxième devient vis.','Vis',true);
  const source=rows(b,update,a);
  for(const text of ['Le deuxième ?','Dans la cuisine et l’atelier, le deuxième ?']) {
    const found=await voiceRelayDialogue(source,{...current,text});
    assert.equal(found.clarify,true);
    assert.equal(found.history.length,4);
  }
  const question=spoken('clarify','Et le deuxième ?','De quelle liste parles-tu ?');
  question.toolEvidence={authority:'agentx/core',status:'observed',receipts:[],voiceClarification:'list'};
  const resolved=await voiceRelayDialogue(rows(question,b,update,a),{...current,text:'Je parle de l’atelier.'});
  assert.equal(resolved.resolving,true);
  assert.equal(resolved.history[1].content,'Vis');
  assert.equal(resolved.history[2].content,'Et le deuxième ?');
  assert.doesNotMatch(JSON.stringify(resolved),/poêle|clou/);
  const other=await voiceRelayDialogue(source,{...current,text:'Le deuxième en cuisine ?'});
  assert.match(other.history[1].content,/four/);
  assert.doesNotMatch(JSON.stringify(other),/Vis/);
});

test('Core speaks only one clarification, tagged separately from both models',async()=>{
  const emitted=[];
  const run=createConversationExecutor({env,hermesClient:async()=>assert.fail('native replay'),
    inference:{conversation:async()=>({ok:true,metadata:{conversationContinuity:{state:'status_only',reason:'voice_list_clarification'}},
      body:{message:{content:'De quelle liste parles-tu ?'}}})}});
  const answer=await run({...request(),session:active,onDelta:chunk=>emitted.push(chunk)});
  assert.deepEqual(emitted,['De quelle liste parles-tu ?']);
  assert.equal(answer.tools.voiceClarification,'list');
  assert.equal(answer.tools.authority,'agentx/core');
  assert.equal(answer.tools.conversationRelay,undefined);
});

test('corrections stay with their own position even when other items change later',async()=>{
  const first=spoken('c1','Correction, le premier du sac devient fil.','fil',true);
  const second=spoken('c2','Mise à jour du sac, en position deux remplace le livre par la lampe.','lampe',true);
  const source=rows(first,second,list('Sac','- corde\n- livre'));
  const result=await voiceRelayDialogue(source,{...current,text:'Le deuxième du sac ?'});
  assert.equal(result.keepLocal,true);
  assert.deepEqual(result.history.map(m=>m.content),[second.inputText,'lampe']);
  const other=await voiceRelayDialogue(source,{...current,text:'Et le premier du sac ?'});
  assert.equal(other.history.at(-1).content,'fil');
});

test('explicit recall can recover a named spoken correction after unrelated native questions',async()=>{
  const topic=spoken('revision','Correction pour le bateau. Départ à midi.','Midi',true);
  const earlier=spoken('obsolete','Correction pour le bateau. Départ à onze heures.','Onze heures',true);
  const another=spoken('other','Correction pour le cinéma. Début à neuf heures.','Neuf heures',true);
  const source=rows(spoken('native','Calcule 1+1','2'),another,topic,earlier);
  const recall=await voiceRelayDialogue(source,{...current,text:'Rappelle-moi pour le bateau, quelle heure ?'});
  assert.deepEqual(recall.history.map(m=>m.content),[topic.inputText,'Midi']);
  assert.equal(recall.keepLocal,true);
  assert.equal((await voiceRelayDialogue(source,{...current,text:'Rappelle-moi la couleur ?'})).keepLocal,false);
  assert.equal((await voiceRelayDialogue(source,{...current,text:'Quel âge a le bateau ?'})).keepLocal,false);
});

test('a distant implicit reference uses a verified revision beyond twelve turns with a two-pair cap',async()=>{
  const revision=spoken('start','Correction pour la navette. Départ à midi.','Midi',true);
  const other=spoken('other','Correction pour le repas. Début à onze heures.','Onze heures',true);
  const fill=Array.from({length:30},(_,i)=>spoken('noise'+i,'Phrase sans lien','Autre réponse'));
  const source=rows(...fill,other,revision);
  const ask=text=>voiceRelayDialogue(source,{...current,text});
  const found=await ask('Pis la navette ?');
  assert.equal(found.keepLocal,true);
  assert.deepEqual(found.history.map(m=>m.content),[revision.inputText,'Midi']);
  assert.equal((await ask('C’était à quelle heure déjà ?')).clarifyTopic,true);
  assert.equal((await ask('Et la navette ou le repas ?')).clarifyTopic,true);
  const reset=spoken('break','Nouveau sujet. On change de thème.','D’accord');
  for(const barrier of [reset,{...reset,outcome:'cancelled'},...fill.slice(0,1)]) {
    const excluded=await voiceRelayDialogue(rows(barrier,...fill,other,revision),{...current,text:'Pis la navette ?'});
    if(excluded)assert.doesNotMatch(JSON.stringify(excluded),/Midi/);
  }
});

test('a short clarification and an implicit alternative stay tied to user-supplied topics',async()=>{
  const bus=spoken('bus','Correction pour la navette. Départ à midi.','Midi',true);
  const meal=spoken('meal','Correction pour le repas. Début à onze heures.','Onze heures',true);
  const clarification=spoken('ask','Quand déjà ?','Tu parles de quel sujet ?');
  clarification.toolEvidence={authority:'agentx/core',status:'observed',receipts:[],voiceClarification:'topic'};
  const result=await voiceRelayDialogue(rows(clarification,meal,bus),{...current,text:'La navette.'});
  assert.equal(result.history.at(-1).content,'Midi');
  const answer=spoken('follow','Pis la navette ?','Midi',true);
  const other=await voiceRelayDialogue(rows(answer,meal,bus),{...current,text:'Et l’autre ?'});
  assert.equal(other.otherTopic,true);
  assert.deepEqual(other.history.map(m=>m.content),[meal.inputText,'Onze heures',answer.inputText,'Midi']);
  const newer=spoken('more','Mise à jour du repas. Début à treize heures.','Treize heures',true);
  assert.equal((await voiceRelayDialogue(rows(answer,newer,meal,bus),{...current,text:'Et l’autre ?'})).history[1].content,'Treize heures');
  const invalid=await voiceRelayDialogue(rows({...bus,interrupted:true},meal),{...current,text:'Pis la navette ?'});
  assert.equal(invalid,null);
});

test('a verified count or tour follow-up cannot take the tool-free priority path', async () => {
  const execute = createConversationExecutor({ env,
    inference: { conversation: async () => assert.fail('unguarded relay') },
    hermesClient: async input => {
      assert.equal(input.ecosystemNarration, 'fr');
      const text = 'Le réseau compte 932 appareils.';
      input.onDelta(text);
      return { text };
    } });
  for (const text of ['Combien d’appareils en ligne sur le réseau ?', 'Et combien maintenant ?']) {
    const turn = request();
    if (text.startsWith('Et')) turn.session.hermesRuntime = { state: 'completed', ecosystemNarration: 'fr' };
    let heard = '';
    const result = await execute({ ...turn, text, [householdUserText]: text, onDelta: part => { heard += part; } });
    assert.equal(result.text, 'Je ne peux pas confirmer le nombre d’appareils.');
    assert.equal(heard, result.text);
  }
});

test('an occupied native run cannot lend its figures to a separate spoken follow-up', async () => {
  const hermesClient = Object.assign(async () => assert.fail('second submission'),
    { occupation: async () => ({ state: 'running' }) });
  const execute = createConversationExecutor({ env, hermesClient,
    inference: { conversation: async () => ({ ok: true, stream: [
      JSON.stringify({ message: { content: 'Le réseau compte ' } }) + '\n',
      JSON.stringify({ message: { content: '932 appareils.' }, done: true }) + '\n'
    ], completion: Promise.resolve({}),
      metadata: { conversationContinuity: { state: 'backup', reason: 'primary_busy', model: 'pin', hostKey: 'backup' } } }) } });
  const text = 'Combien d’appareils sur le réseau ?';
  let heard = '';
  const result = await execute({ ...request(), text, [householdUserText]: text, onDelta: part => { heard += part; } });
  assert.equal(result.text, 'Je ne peux pas confirmer le nombre d’appareils.');
  assert.equal(heard, result.text);
});
