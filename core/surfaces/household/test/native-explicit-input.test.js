'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { householdUserText, HERMES_VOICE_STYLE, LOCAL_LAYOUT_VOICE_STYLE } = require('../../../src/services/conversations/protectedSources');
const { createAgentClient } = require('../conversation-agent');
const { createConversationExecutor } = require('../conversation-executor');
const { packById } = require('../packs');
const PipelineTask = require('../../../models/PipelineTask');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createCatalog } = require('../../../public/js/screen-pages');

const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_HERMES_URL: 'http://127.0.0.1:1', HOUSEHOLD_HERMES_TOKEN: 'fixture',
  HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:1', OPENCLAW_GATEWAY_TOKEN: 'fixture' };
const current = 'A voluntary synthetic question', previous = 'RETAINED_PRIVATE_FIXTURE', blocked = 'HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED';
const pack = packById('personal_operator');
function transport(fetchImpl) {
  return createHermesTransport({ env, fetchImpl, persist: async () => {}, stopMs: 100, pollMs: 1 });
}
function wireResponse(url, options, calls) {
  const path = new URL(url).pathname;
  calls.push({ path, body: options.body && JSON.parse(options.body),
    key: options.headers['Idempotency-Key'], sessionKey: options.headers['X-Hermes-Session-Key'] });
  if (path === '/v1/runs') return Response.json({ run_id: 'run_fixture' });
  if (path.endsWith('/events')) return new Response('data: {"event":"run.completed"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  return Response.json({ run_id: 'run_fixture', status: 'completed', completed: true, partial: false, output: 'Synthetic reply', usage: {} });
}

test('a clear Pipeline status request gets current Core counts in a retained Hermes voice conversation', async t => {
  const calls = [];
  const aggregate = t.mock.method(PipelineTask, 'aggregate', async () => [
    { _id: 'queued', count: 4 }, { _id: 'in_progress', count: 1 }, { _id: 'review', count: 2 }, { _id: 'blocked', count: 3 }
  ]);
  const j = harness({ packId: pack.id, backend: 'hermes', conversationEnv: env, validClientTurnId: () => true,
    hermesClient: transport((url, init) => wireResponse(url, init, calls)) });
  j.session.agentSessionKey = 'agentx:personal:' + j.session.sessionId;
  j.conversations.acceptTurn = async ({ traceId }) => ({ duplicate: j.turns.some(turn => turn.traceId === traceId) });
  j.conversations.settleTurn = j.conversations.recordTurn;
  const events = [];
  const res = {
    on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; return this; },
    write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; }
  };
  const request = { params: { sessionId: j.session.sessionId },
    body: { text: 'Je voulais le statut du pipeline.', channel: 'voice', stream: true, turnId: 'pipeline-voice-fixture' } };
  await j.handle(request, res, 'private');
  const result = events.find(event => event.type === 'done')?.data;
  const answer = 'Le pipeline compte 4 en file, 1 en cours, 2 en revue et 3 bloquées.';
  assert.equal(result?.reply.text, answer, res.failure && JSON.stringify(res.failure));
  assert.equal(events.filter(event => event.type === 'delta').map(event => event.delta).join(''), answer);
  assert.equal(j.turns[0].replyText, answer);
  assert.equal(j.turns[0].traceId, request.body.turnId);
  assert.equal(j.turns[0].toolEvidence.authority, 'core.pipeline');
  assert.equal(result.tools.receipts[0].status, 'completed');
  assert.equal(result.model.model, 'agentx-status');
  assert.equal(result.routing.tier, 'deterministic');
  assert.equal(result.session.backend, 'hermes');
  assert.equal(result.continuity.source, 'core.pipeline');
  assert.equal(aggregate.mock.callCount(), 1);
  assert.ok(aggregate.mock.calls[0].arguments[0][0].$match.$and[0].service.$not.test('personal'));
  assert.equal(calls.length, 0);
  assert.deepEqual(j.sent, []);
  const retry = { on() {}, removeListener() {} };
  await j.handle(request, retry, 'private');
  assert.equal(retry.payload?.replayed, false);
  assert.equal(j.turns.length, 1);
  assert.equal(aggregate.mock.callCount(), 1);

  await j.turn('Pourquoi tu me donnes le statut du pipeline ?', 'text');
  assert.deepEqual(calls.find(call => call.path === '/v1/runs')?.body, {
    input: [{ role: 'user', content: 'Pourquoi tu me donnes le statut du pipeline ?' }], instructions: ''
  });
  assert.equal(aggregate.mock.callCount(), 1);
});

test('Pipeline status reports a failed Core read without sending the request to Hermes', async t => {
  const aggregate = t.mock.method(PipelineTask, 'aggregate', async () => { throw new Error('Fixture unavailable'); });
  const j = harness({ packId: pack.id, backend: 'hermes', conversationEnv: env,
    hermesClient: async () => assert.fail('Hermes received a local Pipeline request') });
  const result = await j.turn('What is the status of the Pipeline?', 'text', { language: 'en' });
  assert.equal(result.reply.text, 'I couldn’t read the current Pipeline status from Core.');
  assert.equal(result.tools.receipts[0].status, 'failed');
  assert.equal(aggregate.mock.callCount(), 1);
});

for (const backend of ['agentx', 'openclaw']) {
  test(`personal LLMx speaks the direct Pipeline read with the ${backend} backend`, async t => {
    const aggregate = t.mock.method(PipelineTask, 'aggregate', async () => [{ _id: 'queued', count: 4 }]);
    const j = harness({ packId: pack.id, backend, conversationEnv: env, validClientTurnId: () => true });
    Object.assign(j.session, { llmx: { schemaVersion: 1 } });
    const events = [];
    const res = {
      on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; return this; },
      write(line) { events.push(JSON.parse(line)); }, end() { this.writableEnded = true; }
    };
    const request = { llmx: { profile: 'personal' }, params: { sessionId: j.session.sessionId },
      body: { text: 'Quel est le statut du pipeline ?', channel: 'voice', stream: true, turnId: 'llmx-pipeline-fixture' } };
    await j.handle(request, res, 'private');
    const result = events.find(event => event.type === 'done')?.data;
    assert.equal(result?.routing.source, 'core/pipeline-status', res.failure && JSON.stringify(res.failure));
    assert.equal(result.tools.receipts[0].status, 'completed');
    assert.match(result.reply.text, /4 en file/);
    assert.deepEqual(events.filter(event => event.type === 'delta').map(event => event.delta), [result.reply.text]);
    assert.equal(j.turns[0].source, 'graphysx-llmx');
    assert.equal(j.turns[0].channel, 'voice');
    assert.deepEqual(j.sent, []);
    assert.equal(aggregate.mock.callCount(), 1);

    if (backend === 'openclaw') {
      const denied = { on() {}, removeListener() {} };
      await j.handle({ ...request, body: { ...request.body, text: 'Dessine un cube.' } }, denied, 'private');
      assert.equal(denied.failure?.code, blocked);
      assert.deepEqual(j.sent, []);
      assert.equal(aggregate.mock.callCount(), 1);
    }
  });
}

for (const retained of [false, true]) {
  test('only the current human text reaches the Hermes wire for a ' + (retained ? 'retained' : 'new') + ' household conversation', async () => {
    const calls = [], reads = [];
    const hermesClient = transport((url, init) => wireResponse(url, init, calls));
    const screenPages = createCatalog([{ id:'fixture', label:'Fixture', href:'/fixture', mode:'frame' }]);
    const j = harness({ packId: pack.id, backend: 'hermes', conversationEnv: env, hermesClient, screenPages, failContext: kind => reads.push(kind) });
    j.state.notes = [{text:previous}]; j.state.profiles = [{id:'fixture',displayName:previous}]; j.state.advice = previous;
    j.turns.push({inputText:previous,replyText:previous,createdAt:new Date(),traceId:'older-fixture',outcome:'completed'});
    if (retained) j.session.agentSessionKey = 'agentx:personal:' + j.session.sessionId;
    await j.turn(current, retained ? 'voice' : 'text', { screen:[{page:'fixture',status:'visible',title:previous}] });
    const submissions = calls.filter(call => call.path === '/v1/runs');
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].sessionKey, 'agentx:personal:' + j.session.sessionId);
    assert.deepEqual(submissions[0].body, {input:[{role:'user',content:current}],instructions:retained ? HERMES_VOICE_STYLE : ''});
    assert.deepEqual(reads, []);
    assert.equal(j.turns[0].replyText, 'Synthetic reply');
    const res = { on() {},removeListener() {},writableEnded:false,headersSent:false };
    await j.handle({params:{sessionId:j.session.sessionId},body:{text:current,attachmentIds:['fixture-file']}},res,'private');
    assert.equal(res.failure?.code, blocked);
    assert.equal(res.failure?.status, 409);
    assert.equal(calls.filter(call=>call.path==='/v1/runs').length, 1);
  });
}

test('a native OpenClaw submission retains its agent and sends no screen, synthetic source, prior output or history', async () => {
  const session = {sessionId:'fixture',packId:pack.id,scopeId:'personal',modeId:'operator',agentId:'main'};
  const calls = [];
  const agent = createAgentClient({env,fetchImpl:async (_url,init)=>{calls.push(JSON.parse(init.body));throw new Error('Synthetic transport boundary');}});
  const request = {session,[householdUserText]:current,text:current,channel:'text',currentContent:[{type:'input_text',text:previous}],
    turnContext:previous, turnDirective:previous,instructions:previous,history:[{role:'user',content:previous}],
    browserReply:{previousOutput:{type:'message',content:previous}}};
  for (const key of ['', 'agent:main:household:direct:fixture']) {
    session.agentSessionKey = key;
    await assert.rejects(agent(request));
    const body = calls.at(-1);
    assert.equal(body.model,'openclaw/main');
    assert.deepEqual(body.input,[{type:'message',role:'user',content:current}]);
    assert.equal(JSON.stringify(body).includes(previous),false);
    assert.equal(body.tools,undefined);
  }
  await assert.rejects(agent({...request,[householdUserText]:undefined}),{code:blocked});
  assert.equal(calls.length,2);
});

test('personal layout guidance stays fixed and yields to page and typed requests', () => {
  const { directHermesBody, HERMES_PAGE_VOICE_STYLE } = require('../../../src/services/conversations/protectedSources');
  const voice = directHermesBody(current, 'voice', false, true);
  assert.equal(voice.instructions, LOCAL_LAYOUT_VOICE_STYLE);
  assert.ok(voice.instructions.startsWith(HERMES_VOICE_STYLE));
  assert.match(voice.instructions, /Preserve every other item/);
  assert.match(voice.instructions, /If given exact words, say only those/);
  assert.ok(!voice.instructions.includes(current));
  assert.equal(directHermesBody(current, 'text', false, true).instructions, '');
  assert.equal(directHermesBody(current, 'voice', true, true).instructions, HERMES_PAGE_VOICE_STYLE);
  assert.equal(directHermesBody(current, 'voice').instructions, HERMES_VOICE_STYLE);
});

test('only first-turn personal list dictation can lower reasoning, scoped to one request', async () => {
  const phrase = 'Affiche la liste suivante : poire, orange, pomme.';
  async function submit({text=phrase, channel='voice', localLayout=true, streaming=true, pageSelected=false,
    turnCount=0, enabled=true, ephemeral=false, host='backup', relay='true'}={}) {
    const calls=[];
    const client=createHermesTransport({env:{...env,HOUSEHOLD_SPOKEN_RELAY_HOST:host,HOUSEHOLD_CONVERSATION_RELAY_ENABLED:relay,HOUSEHOLD_HERMES_VOICE_PRIORITY:String(enabled)},
      fetchImpl:(url,init)=>wireResponse(url,init,calls),persist:async()=>{}});
    const session={sessionId:'fixture',packId:pack.id,scopeId:'personal',turnCount,ephemeral};
    await client({session,pack,turnId:'first',text,[householdUserText]:text,channel,streaming,localLayout,pageSelected});
    return calls[0].body;
  }
  assert.deepEqual(await submit(),{input:[{role:'user',content:phrase}],instructions:LOCAL_LAYOUT_VOICE_STYLE,
    model_options:{reasoning:{enabled:false}}});
  for (const params of [{channel:'text'},{localLayout:false},{streaming:false},{pageSelected:true},
    {turnCount:1},{ephemeral:true},{enabled:false},{host:''},{relay:'false'},{text:'Compare ces trois objets.'},
    {text:'Affiche la liste suivante : un, deux, trois. Calcule le total.'},
    {text:'Montre la liste avec un, deux, trois. Pourquoi ?'}]) {
    assert.equal((await submit(params)).model_options,undefined);
  }
});

test('lost first voice admission can only reuse the exact per-request option', async () => {
  const text='Recopie une liste avec rouge, vert, bleu.';
  for(const altered of [false,true]){
    const calls=[];
    const body={input:[{role:'user',content:text}],instructions:LOCAL_LAYOUT_VOICE_STYLE,
      model_options:{reasoning:{enabled:false},...(altered && {other:'unexpected'})}};
    const key=require('node:crypto').createHash('sha256').update('fixture:lost').digest('hex');
    const session={sessionId:'fixture',packId:pack.id,scopeId:'personal',hermesRuntime:{
      state:'dispatching',key,startedAt:new Date().toISOString(),channel:'voice',dictatedList:true,
      inputPolicy:'explicit-user-text',requestText:text,body,sessionKey:'agentx:personal:fixture'}};
    const send=transport((url,init)=>wireResponse(url,init,calls));
    const run=send({session,pack,turnId:'lost',text,[householdUserText]:text,channel:'voice'});
    if(altered){await assert.rejects(run,{code:blocked});assert.equal(calls.length,0);}
    else {await run;assert.deepEqual(calls.filter(c=>c.path==='/v1/runs').map(c=>c.body),[body]);}
  }
});

// Exact direct instruction persisted by fdb4a7342, independent of the current style.
const oldVoiceStyle = 'Voice conversation. Answer simple questions directly. Before substantial work, say your plan in one short sentence in the user’s language. Name one or two concrete steps and their purpose in public text before the first tool call. Continue the authorized work in the same turn. Do not announce individual tools, files or substeps. Give a later update only if there is a user-relevant change or decision. Respect requests for silence. '
  + 'For a detailed result, start with one or two useful findings in short spoken prose, not a process recap or only a screen pointer. Plain prose is spoken. Put complete written details in <show kind="text" title="Details">…</show>. Choose one kind per block: text, list, table, code or link. Use only show blocks for screen details; never wrap the answer in <state>. Keep tags and screen details out of speech. Read the full text or story when asked. Keep safety instructions and emergency contacts audible.';

// The previous admission did not include the subsequent accuracy guidance.
// Derive older variants from the original components, never the new prefix.
const { VOICE_PLAN_INSTRUCTION, FIXED_VOICE_PRESENTATION } = require('../../../src/services/voice/presentation');
const previousDirect = VOICE_PLAN_INSTRUCTION + ' ' + FIXED_VOICE_PRESENTATION;

for (const [label, channel, instructions, allowed, history = []] of [
  ['legacy empty voice', 'voice', '', true],
  ['previous voice', 'voice', oldVoiceStyle, true],
  ['voice before accuracy guidance', 'voice', previousDirect, true],
  ['altered prior instruction', 'voice', previousDirect + previous, false],
  ['voice before local page routing', 'voice', previousDirect.split(' Core handles local page navigation')[0], true],
  ['voice before personal composition', 'voice', previousDirect.split(' Compose the fewest useful')[0], true],
  ['current voice', 'voice', HERMES_VOICE_STYLE, true],
  ['local layout voice', 'voice', LOCAL_LAYOUT_VOICE_STYLE, true],
  ['changed local layout voice', 'voice', LOCAL_LAYOUT_VOICE_STYLE + previous, false],
  ['local layout on text', 'text', LOCAL_LAYOUT_VOICE_STYLE, false],
  ['text', 'text', '', true],
  ['previous voice on text', 'text', oldVoiceStyle, false],
  ['current voice on text', 'text', HERMES_VOICE_STYLE, false],
  ['altered previous voice', 'voice', oldVoiceStyle.slice(0, -1), false],
  ['previous voice with private context', 'voice', oldVoiceStyle + previous, false],
  ['current voice with private context', 'voice', HERMES_VOICE_STYLE + previous, false],
  ['previous voice with enriched input', 'voice', oldVoiceStyle, false, [{ role: 'assistant', content: previous }]]
]) {
  test(`lost Hermes admission ${allowed ? 'preserves' : 'blocks'} ${label}`, async () => {
    const calls = [];
    const hermes = transport((url, init) => wireResponse(url, init, calls));
    const body = { input: [...history, { role: 'user', content: current }], instructions };
    const key = require('node:crypto').createHash('sha256').update('fixture:lost').digest('hex');
    const sessionKey = 'agentx:personal:fixture';
    const session = { sessionId: 'fixture', packId: pack.id, scopeId: 'personal', hermesRuntime: {
      state: 'dispatching', key, startedAt: new Date().toISOString(), channel,
      inputPolicy: 'explicit-user-text', requestText: current, body: structuredClone(body), sessionKey } };
    const request = { session, pack, turnId: 'lost', text: current, [householdUserText]: current };
    if (!allowed) {
      await assert.rejects(hermes(request), { code: blocked });
      assert.equal(calls.length, 0);
      assert.equal(session.hermesRuntime.key, key);
    } else {
      await hermes(request);
      assert.deepEqual(calls.filter(call => call.path === '/v1/runs'), [{ path: '/v1/runs', body, key, sessionKey }]);
    }
  });
}

test('an uncertain old Hermes admission cannot resubmit its previously enriched body', async () => {
  let attempts = 0;
  const hermes = transport(async()=>{attempts++;throw new Error('Unexpected call');});
  const session = {sessionId:'fixture',packId:pack.id,scopeId:'personal'};
  for (const tag of [undefined,'explicit-user-text']) {
    session.hermesRuntime = {state:'dispatching',key:'old-fixture',startedAt:new Date().toISOString(),
      inputPolicy:tag,requestText:current,body:{input:[{role:'user',content:previous}],instructions:previous}};
    await assert.rejects(hermes({session,pack,text:current,[householdUserText]:current}),{code:blocked});
    assert.equal(session.hermesRuntime.key,'old-fixture');
  }
  assert.equal(attempts,0);
});

test('the continuity relay receives only the current utterance and cannot load a recap or attachment', async () => {
  const captures = [];
  const hermes = Object.assign(async()=>assert.fail('Occupied native engine was submitted'),{occupation:async()=>({state:'running'})});
  const execute = createConversationExecutor({env,hermesClient:hermes,personalRecaps:{read:async()=>assert.fail('Loaded a recap')},
    inference:{conversation:async(body,options)=>{assert.match(options.relayPresentation,/échange absent/);captures.push([body,options.relayRequest]);return {ok:true,body:{response:'Synthetic relay response'},metadata:{}};}}});
  const result=await execute({backend:'hermes',session:{sessionId:'fixture',scopeId:'personal',packId:pack.id,modeId:'operator'},pack,channel:'voice',
    text:current,[householdUserText]:current,turnContext:previous,history:[{role:'user',content:previous}],hermesInstructions:previous,agentxInstructions:previous,
    attachmentStore:{prepare:async()=>assert.fail('Loaded an attachment')},conversationFeatures:{recapContext:true}});
  assert.ok(result);assert.equal(captures.length,1);
  for(const body of captures[0]) {
    assert.equal(JSON.stringify(body).includes(previous),false);
    assert.ok(body.messages.some(message=>message.role==='user'&&message.content===current));
  }
});
