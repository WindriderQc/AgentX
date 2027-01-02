'use strict';

process.env.HOUSEHOLD_HERMES_URL = 'http://hermes.fixture';
process.env.HOUSEHOLD_HERMES_TOKEN = 'synthetic-companion-server-token';
process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND = 'hermes';
const mockCompanionInference = jest.fn();
const mockCompanionSearch = jest.fn();
const mockVoiceProbe = jest.fn();
jest.mock('../../src/extensions/trustedRuntimeServices', () => {
  const actual = jest.requireActual('../../src/extensions/trustedRuntimeServices');
  return { ...actual, createTrustedRuntimeServices: (...args) => {
    const services = actual.createTrustedRuntimeServices(...args);
    return { ...services, memory: { ...services.memory, forAudience: () => ({ search: (...args) => mockCompanionSearch(...args) }) }, inference: { ...services.inference, conversation: (...args) => mockVoiceProbe(...args), execute: (...input) => mockCompanionInference(...input) } };
  } };
});
const executeInference = mockCompanionInference;
const originalFetch = global.fetch;
let hermesDelayMs = 0;
let fixtureText = 'Voici les éléments de la liste.';
global.fetch = jest.fn(async url => {
  if (!String(url).startsWith('http://hermes.fixture/')) throw new Error('Unexpected external request in companion fixture');
  const path = new URL(url).pathname;
  if (path === '/v1/runs') return Response.json({ run_id: 'run_companion_fixture' });
  if (path.endsWith('/events')) {
    if (hermesDelayMs) await new Promise(resolve => setTimeout(resolve, hermesDelayMs));
    return new Response('data: ' + JSON.stringify({ event: 'message.delta', run_id: 'run_companion_fixture', delta: fixtureText }) + '\n\n');
  }
  return Response.json({ run_id: 'run_companion_fixture', status: 'completed', completed: true, partial: false,
    output: fixtureText, runtime: { provider: 'synthetic', model: 'synthetic-conversation' } });
});
const request = require('supertest');
const { app } = require('../../src/app');
const base = '/api/voice-personas/private/sessions';
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(assertion, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    try { return await assertion(); } catch (error) {
      if (Date.now() >= deadline) throw error;
      await wait(25);
    }
  }
}
const makeSession = async () => (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
afterAll(() => { global.fetch = originalFetch; });
beforeEach(() => { hermesDelayMs = 0; executeInference.mockReset(); mockCompanionSearch.mockReset().mockResolvedValue([{ text: 'A sourced architecture excerpt.', score: .9, metadata: { documentId: 'doc-fixture', title: 'Architecture', source: 'fixture' } }]); });

test.each([0, 1200])('Hermes turn (%i ms delay) settles while accompaniment is pending, then exposes the validated result separately', async delayMs => {
  hermesDelayMs = delayMs;
  let settle;
  // An early frame can run before Hermes finishes on a slower host. Settle
  // those obsolete decisions; only hold the completed conversational frame.
  executeInference.mockImplementation(body => {
    if (JSON.parse(body.messages[1].content).reply !== 'Voici les éléments de la liste.')
      return Promise.resolve({ ok: true, body: { message: { content: JSON.stringify({ decision: 'keep' }) } } });
    return new Promise(resolve => { settle = resolve; });
  });
  const session = await makeSession(), turnId = require('node:crypto').randomUUID();
  const response = await request(app).post(`${base}/${session.sessionId}/turns/text`).send({
    text: 'Prépare une liste avec les éléments alpha et bêta.', turnId, channel: 'text', stream: true, presentationCompanion: true }).expect(200);
  const events = response.text.trim().split('\n').map(line => JSON.parse(line));
  expect(events.find(row => row.type === 'done').data.routing.backend).toBe('hermes');
  expect(events.filter(row => row.type === 'error')).toEqual([]);
  await waitFor(() => expect(settle).toEqual(expect.any(Function)));
  const admittedCalls = executeInference.mock.calls.length;
  expect(admittedCalls).toBeLessThanOrEqual(2);
  if (delayMs) expect(admittedCalls).toBe(2);
  const [body, options] = executeInference.mock.calls[admittedCalls - 1];
  expect(body).toMatchObject({ executionSource: 'local', taskType: 'voice_persona_chat', stream: false });
  expect(body.model).toBeUndefined();
  expect(body.format.oneOf).toBeDefined();
  const frame = JSON.parse(body.messages[1].content);
  expect(frame.context).toContain('doc-fixture');
  expect(frame.context).not.toContain('Current presentation (browser');
  expect(options.consumerContract).toBe('household-runtime-v1');
  expect((await request(app).get(`${base}/${session.sessionId}/companion/${turnId}`).expect(200)).body.data.state).toBe('running');
  settle({ ok: true, body: { message: { content: JSON.stringify({ decision: 'present', reason: 'La liste demandée reste visible.',
    evidence: { source: 'request', quote: 'éléments alpha et bêta' },
    block: { kind: 'list', title: 'Éléments', body: '- alpha\n- bêta' } }) } } });
  const result = await waitFor(async () => {
    const data = (await request(app).get(`${base}/${session.sessionId}/companion/${turnId}`).expect(200)).body.data;
    expect(data.state).toBe('ready');
    return data;
  });
  expect(result).toMatchObject({ state: 'ready', suggestion: { block: { kind: 'list', from: 'companion' } } });
  expect(result.collaboration.research.sources[0]).toMatchObject({ documentId: 'doc-fixture', excerpt: 'A sourced architecture excerpt.' });
  const ownerTool = require('../../src/services/mcpOwnerTools');
  const read = await ownerTool.handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'collaboration_context', arguments: { sessionId: session.sessionId, turnId } } });
  expect(read.result.structuredContent.research.sources[0].documentId).toBe('doc-fixture');
  const screen = [{ contract: 'agentx.presentation/v1', id: 'selected', revision: 'r1', kind: 'text', title: 'Selected content', status: 'visible', text: 'A human selected this content.' }];
  await request(app).post(`${base}/${session.sessionId}/companion/stop`).send({ turnId }).expect(200);
  expect((await request(app).post(`${base}/${session.sessionId}/companion/observations`).send({ turnId, sequence: 1, screen }).expect(200)).body.data.accepted).toBe(true);
  const live = (await request(app).get(`${base}/${session.sessionId}/companion/${turnId}`).expect(200)).body.data;
  expect(live.state).toBe('paused');
  expect(live.collaboration.selection.text).toBe('A human selected this content.');
  expect((await request(app).post(`${base}/${session.sessionId}/companion/observations`).send({ turnId, sequence: 1, screen: [] }).expect(200)).body.data.accepted).toBe(false);
  expect(executeInference).toHaveBeenCalledTimes(admittedCalls);
  expect(JSON.stringify(result)).not.toContain('synthetic-companion-server-token');
  await request(app).delete(`${base}/${session.sessionId}`).send({ confirmation: 'DELETE CONVERSATION' }).expect(200);
  await request(app).get(`${base}/${session.sessionId}/companion/${turnId}`).expect(404);
});

test('ordinary Hermes turns do not start companion inference; stop requires a bound turn', async () => {
  const session = await makeSession(), turnId = require('node:crypto').randomUUID();
  await request(app).post(`${base}/${session.sessionId}/turns/text`).send({ text: 'Bonjour.', turnId, channel: 'text', stream: true }).expect(200);
  await wait(850);
  expect(executeInference).not.toHaveBeenCalled();
  await request(app).post(`${base}/${session.sessionId}/companion/stop`).send({}).expect(400);
  await request(app).post(`${base}/${session.sessionId}/companion/stop`).send({ turnId }).expect(200);
});

test('family sessions cannot read personal companion state', async () => {
  const session = (await request(app).post('/api/voice-personas/sessions').send({ packId: 'kidx_nestor', backend: 'agentx' }).expect(201)).body.data.session;
  await request(app).get(`${base}/${session.sessionId}/companion/synthetic`).expect(404);
  expect(executeInference).not.toHaveBeenCalled();
});

test('explicit personal voice keeps layout and ordinal observations local with no automatic retrieval', async () => {
  const saved = process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY;
  process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = 'true';
  const original = fixtureText;
  fixtureText = 'Voici. <show kind="text" title="Marche">Huit minutes</show><show kind="list" title="Sac">- Lampe\n- Jumelles</show>';
  try {
    const session = await makeSession(), turnId = require('node:crypto').randomUUID();
    const url = base + '/' + session.sessionId;
    const text = 'Affiche la liste en dessous.';
    global.fetch.mockClear();
    const response = await request(app).post(url + '/turns/text').send({ text, turnId, channel: 'voice', stream: true,
      presentationCompanion: true, screen: [{ contract: 'agentx.presentation/v1', status: 'visible', kind: 'text', text: 'PRIVATE_SCREEN' }] }).expect(200);
    const events = response.text.trim().split('\n').map(line => JSON.parse(line));
    const result = events.find(e => e.type === 'done')?.data;
    expect(result?.written.status).toBe('complete');
    const submit = global.fetch.mock.calls.filter(([url]) => url.endsWith('/v1/runs'));
    expect(submit).toHaveLength(1);
    expect(JSON.parse(submit[0][1].body).input).toEqual([{ role: 'user', content: text }]);
    expect(submit[0][1].body).not.toContain('PRIVATE_SCREEN');
    expect(JSON.parse(submit[0][1].body).instructions).toBe(
      require('../../src/services/conversations/protectedSources').LOCAL_LAYOUT_VOICE_STYLE);
    const path = url + '/companion/' + turnId;
    await waitFor(async () => {
      const data = (await request(app).get(path).expect(200)).body.data;
      expect(data).toMatchObject({ localOnly: true, state: 'ready', layout: { traceId: result.traceId, mode: 'stack' } });
    }, 2000);
    const list = result.display.find(b => b.kind === 'list');
    const observation = { turnId, sequence: 1, screen: [{ contract: 'agentx.presentation/v1', kind: 'list',
      id: 'shown', revision: 'rev', status: 'visible', text: list.body }] };
    expect((await request(app).post(url + '/companion/observations').send(observation).expect(200)).body.data.accepted).toBe(true);
    const selection = (await request(app).get(path + '?id=shown&revision=rev&ordinal=2').expect(200)).body.data;
    expect(selection.reference).toMatchObject({ traceId: result.traceId, blockId: list.id, ordinal: 2 });
    expect(JSON.stringify(selection)).not.toContain('Lampe');
    expect(mockCompanionSearch).not.toHaveBeenCalled();
    expect(executeInference).not.toHaveBeenCalled();
  } finally {
    fixtureText = original;
    if (saved === undefined) delete process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY;
    else process.env.HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY = saved;
  }
});

test('resident probe is scoped to the server and a later list returns to the native default',async()=>{
  const settings = {HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY:'true', HOUSEHOLD_CONVERSATION_RELAY_ENABLED:'true',
    HOUSEHOLD_HERMES_VOICE_PRIORITY:'true', HOUSEHOLD_SPOKEN_RELAY_HOST:'backup'};
  const saved=Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));
  Object.assign(process.env,settings);
  mockVoiceProbe.mockReset().mockImplementation(async (_request,options)=>{
    expect(typeof options.readResident).toBe('function');
    expect(await options.readResident(AbortSignal.timeout(1000))).toBe(false);
    return null;
  });
  try {
    const session=await makeSession();
    global.fetch.mockClear();
    for(const text of ['Affiche la liste suivante : fil, clé, bol.', 'Recopie une liste avec un, deux, trois.']){
      const turnId=require('node:crypto').randomUUID();
      const response=await request(app).post(base+'/'+session.sessionId+'/turns/text').send({
        text,turnId,channel:'voice',stream:true,presentationCompanion:true}).expect(200);
      expect(response.text.trim().split('\n').map(s=>JSON.parse(s).type)).toContain('done');
    }
    const calls=global.fetch.mock.calls;
    expect(calls.filter(([url])=>url.endsWith('/health/detailed'))).toHaveLength(2);
    const bodies=calls.filter(([url])=>url.endsWith('/v1/runs')).map(([,init])=>JSON.parse(init.body));
    expect(bodies).toHaveLength(2);
    expect(bodies[0].model_options).toEqual({reasoning:{enabled:false}});
    expect(bodies[1].model_options).toBeUndefined();
  } finally {
    mockVoiceProbe.mockReset();
    for(const [key,v] of Object.entries(saved)) if(v===undefined)delete process.env[key];else process.env[key]=v;
  }
});

test('personal priority resolves a confirmed card from a real stored turn without enriching native input', async () => {
  const settings = {HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY:'true', HOUSEHOLD_CONVERSATION_RELAY_ENABLED:'true',
    HOUSEHOLD_HERMES_VOICE_PRIORITY:'true', HOUSEHOLD_SPOKEN_RELAY_HOST:'backup'};
  const saved = Object.fromEntries(Object.keys(settings).map(key=>[key,process.env[key]]));
  const oldText = fixtureText, dialogue = [];
  Object.assign(process.env,settings);
  mockVoiceProbe.mockReset().mockImplementation(async (request,options)=>{
    expect(request.messages).toHaveLength(1);
    dialogue.push(await options.readVoiceDialogue());
    if (dialogue.length === 1) return null;
    return { ok:true, body:{message:{content:'Jumelles'}}, metadata:{conversationContinuity:{
      state:'backup', reason:'primary_busy', hostKey:'backup', model:'pin'}} };
  });
  try {
    const session = await makeSession();
    const url = base + '/' + session.sessionId;
    const ask = async text => {
      const turnId = require('node:crypto').randomUUID();
      const result = await request(app).post(url+'/turns/text').send({text,turnId,channel:'voice',stream:true,
        presentationCompanion:true}).expect(200);
      const events = result.text.trim().split('\n').map(line=>JSON.parse(line));
      expect(events.map(e=>e.type)).toContain('done');
      return {turnId,...events.find(e=>e.type==='done').data};
    };
    global.fetch.mockClear();
    fixtureText='Voilà. <show kind="list" title="Sac">- Lampe\n- Jumelles</show>';
    const first=await ask('Affiche une liste fictive.');
    const screen = [{contract:'agentx.presentation/v1',kind:'list',id:'visible',revision:'a',status:'visible',text:first.display[0].body}];
    await request(app).post(url+'/companion/observations').send({turnId:first.turnId,sequence:1,screen}).expect(200);
    await ask('Le deuxième ?');
    expect(dialogue[0]).toBeNull();
    expect(dialogue[1]?.history[1].content).toContain('Carte sélectionnée (list)');
    expect(dialogue[1]?.history[1].content).toContain('Jumelles');
    await ask('Et le deuxième ?');
    expect(dialogue[2]?.keepLocal).toBe(true);
    expect(dialogue[2]?.history.at(-1).content).toBe('Jumelles');
    mockVoiceProbe.mockImplementation(async (request,options)=>{
      expect(request.messages).toHaveLength(1);
      const text=request.messages[0].content;
      const selected=await options.readVoiceDialogue(true);
      dialogue.push(selected);
      const answer = text.startsWith('Correction') || text.startsWith('Pis') ? 'Boussole' : 'Hors sujet';
      return {ok:true,body:{message:{content:answer}},metadata:{conversationContinuity:{
        state:'backup',reason:'primary_busy',hostKey:'backup',model:'pin'}}};
    });
    await ask('Correction pour le sac. Le deuxième objet devient une boussole.');
    for (let index=0;index<17;index++) await ask('Exemple sans rapport numéro '+index);
    await ask('Pis le deuxième, déjà ?');
    const selected=dialogue.at(-1);
    expect(selected.keepLocal).toBe(true);
    expect(selected.history.map(m=>m.content)).toEqual([
      'Correction pour le sac. Le deuxième objet devient une boussole.', 'Boussole']);
    expect(JSON.stringify(selected)).not.toContain('Hors sujet');
    expect(global.fetch.mock.calls.filter(([url])=>url.endsWith('/v1/runs'))).toHaveLength(1);
    expect(mockCompanionSearch).not.toHaveBeenCalled();
    expect(executeInference).not.toHaveBeenCalled();
  } finally {
    fixtureText=oldText;
    for (const [key,value] of Object.entries(saved)) {
      if (value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
  }
});
