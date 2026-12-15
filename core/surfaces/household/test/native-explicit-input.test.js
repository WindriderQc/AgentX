'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { householdUserText, HERMES_VOICE_STYLE } = require('../../../src/services/conversations/protectedSources');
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
  calls.push({ path, body: options.body && JSON.parse(options.body), sessionKey: options.headers['X-Hermes-Session-Key'] });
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

test('a lost voice admission reuses only the exact fixed instruction or the legacy empty instruction', async () => {
  for (const instructions of ['', HERMES_VOICE_STYLE, HERMES_VOICE_STYLE + previous]) {
    const calls = [];
    const hermes = transport((url, init) => wireResponse(url, init, calls));
    const body = { input: [{ role: 'user', content: current }], instructions };
    const session = { sessionId: 'fixture', packId: pack.id, scopeId: 'personal', hermesRuntime: {
      state: 'dispatching', key: require('node:crypto').createHash('sha256').update('fixture:lost').digest('hex'),
      startedAt: new Date().toISOString(), channel: 'voice',
      inputPolicy: 'explicit-user-text', requestText: current, body, sessionKey: 'agentx:personal:fixture' } };
    const request = { session, pack, turnId: 'lost', text: current, [householdUserText]: current };
    if (instructions.includes(previous)) {
      await assert.rejects(hermes(request), { code: blocked });
      assert.equal(calls.length, 0);
    } else {
      await hermes(request);
      assert.deepEqual(calls[0].body, body);
      assert.equal(calls.filter(call => call.path === '/v1/runs').length, 1);
    }
  }
});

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
    inference:{conversation:async(body,options)=>{captures.push([body,options.relayRequest]);return {ok:true,body:{response:'Synthetic relay response'},metadata:{}};}}});
  const result=await execute({backend:'hermes',session:{sessionId:'fixture',scopeId:'personal',packId:pack.id,modeId:'operator'},pack,channel:'voice',
    text:current,[householdUserText]:current,turnContext:previous,history:[{role:'user',content:previous}],hermesInstructions:previous,agentxInstructions:previous,
    attachmentStore:{prepare:async()=>assert.fail('Loaded an attachment')},conversationFeatures:{recapContext:true}});
  assert.ok(result);assert.equal(captures.length,1);
  for(const body of captures[0]) {
    assert.equal(JSON.stringify(body).includes(previous),false);
    assert.ok(body.messages.some(message=>message.role==='user'&&message.content===current));
  }
});
