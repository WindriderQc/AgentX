'use strict';

process.env.HOUSEHOLD_HERMES_URL = 'http://hermes.fixture';
process.env.HOUSEHOLD_HERMES_TOKEN = 'synthetic-private-server-token';
process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND = 'hermes';
const nativeCalls = [];
let toolEventFixture = "";
const originalFetch = global.fetch;
global.fetch = jest.fn(async (url, options = {}) => {
  const path = new URL(url).pathname;
  if (!['hermes.fixture', 'reader.fixture'].includes(new URL(url).host)) throw new Error('Unexpected external request in isolated Hermes test');
  nativeCalls.push({ path, host: new URL(url).host, ...options });
  if (path === '/v1/runs') return Response.json({ run_id: 'run_fixture' });
  if (path.endsWith('/events')) return new Response(toolEventFixture + 'data: {"event":"message.delta","run_id":"run_fixture","delta":"Bonjour, réponse synthétique."}\n\n');
  return Response.json({ run_id: 'run_fixture', status: 'completed', completed: true, partial: false,
    output: 'Bonjour, réponse synthétique.', runtime: { provider: 'openai-codex', model: 'synthetic-served-model' }, usage: { input_tokens: 10 } });
});
const request = require('supertest');
const { app } = require('../../src/app');
const Conversation = require('../../models/Conversation');
const base = '/api/voice-personas/private/sessions';

afterAll(() => { global.fetch = originalFetch; });

test('the personal surface persists Hermes, streams through its existing reply path and records native receipts', async () => {
  const catalog = (await request(app).get('/api/voice-personas/catalog').expect(200)).body.data;
  expect(catalog.runtime).toMatchObject({ hermesConfigured: true, defaultBackend: 'hermes' });
  expect(JSON.stringify(catalog)).not.toContain('synthetic-private-server-token');
  const session = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
  expect(session.backend).toBe('hermes');
  const turnId = require('node:crypto').randomUUID();
  const response = await request(app).post(`${base}/${session.sessionId}/turns/text`)
    .send({ text: 'Explique pourquoi les roues tournent.', turnId, stream: true }).expect(200);
  const events = response.text.trim().split('\n').map(line => JSON.parse(line));
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  expect(events.filter(event => event.type === 'delta').map(event => event.delta).join('')).toContain('réponse synthétique');
  const done = events.find(event => event.type === 'done').data;
  expect(done.routing).toMatchObject({ backend: 'hermes', source: 'hermes/nestor' });
  expect(done.model.model).toBe('synthetic-served-model');
  const saved = await Conversation.findOne({ 'surfaceSession.sessionId': session.sessionId }).lean();
  expect(saved.surfaceSession.hermesRuntime).toMatchObject({ runId: 'run_fixture', state: 'completed', receipt: { usage: { input_tokens: 10 } } });
  expect(saved.surfaceSession.agentSessionKey).toBe('agentx:personal:' + session.sessionId);
  const body = JSON.parse(nativeCalls.find(call => call.path === '/v1/runs').body);
  expect(body.instructions).toContain('Hermes owns its native agent loop');
  expect(body.instructions).not.toContain('This Household conversation uses the selected OpenClaw agent');
});

test('the private journal correlates native calls without saving tool payloads in the trace', async () => {
  const session = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
  const turnId = require('node:crypto').randomUUID();
  const call = { run_id: 'run_fixture', tool: 'lookup', tool_call_id: 'private-marker', output: 'private-result' };
  toolEventFixture = ['tool.started', 'tool.completed'].map(event =>
    'data: ' + JSON.stringify({ ...call, event }) + '\n\n').join('');
  try {
    await request(app).post(`${base}/${session.sessionId}/turns/text`)
      .send({ text: 'Inspect the synthetic fixture.', turnId, stream: true }).expect(200);
    const saved = await Conversation.findOne({ 'surfaceSession.sessionId': session.sessionId }).lean();
    const trace = saved.surfaceSession.hermesRuntime.toolTrace;
    expect(trace).toEqual([{ profile: 'nestor', channel: 'text', tool: 'lookup', outcome: 'returned',
      turn: expect.stringMatching(/^[a-f0-9]{64}$/), call: expect.stringMatching(/^[a-f0-9]{64}$/) }]);
    expect(JSON.stringify(trace)).not.toContain('private-');
  } finally {
    toolEventFixture = '';
  }
});

test('family and open-model sessions cannot select Hermes', async () => {
  const before = nativeCalls.length;
  await request(app).post('/api/voice-personas/sessions').send({ packId: 'kidx_nestor', backend: 'hermes' }).expect(403);
  await request(app).post(base).send({ packId: 'personal_operator', modeId: 'open', backend: 'hermes' }).expect(400);
  expect(nativeCalls.length).toBe(before);
});

test('Nestor capture tool, consent receipt and ordinary attachment reach Hermes as an image', async () => {
  const { randomUUID } = require('node:crypto');
  await require('../../models/ConversationAttachment').createIndexes();
  const session = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
  const requestId = randomUUID(), path = `${base}/${session.sessionId}`;
  const tool = await require('../../src/services/mcpOwnerTools').handleOwnerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'screen_capture', arguments: { action: 'request', requestId, sessionId: session.sessionId, purpose: 'Read this synthetic screen.' } } });
  expect(tool.result.structuredContent.request.status).toBe('awaiting_consent');
  expect((await request(app).get(path + '/screen-capture').expect(200)).body.data.request.requestId).toBe(requestId);
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0WQAAAAASUVORK5CYII=';
  const imageUrl = 'data:image/png;base64,' + png;
  const attachment = (await request(app).post(path + '/attachments').send({ name: 'screen-capture.png', dataUrl: imageUrl }).expect(201)).body.data.attachment;
  await request(app).post(path + '/screen-capture').send({ requestId, status: 'attached', attachmentId: attachment.id }).expect(200);
  const before = nativeCalls.length;
  const reply = await request(app).post(path + '/turns/text').send({ text: 'Explique cette capture synthétique.', turnId: randomUUID(),
    stream: true, attachmentIds: [attachment.id] }).expect(200);
  const events = reply.text.trim().split('\n').map(line => JSON.parse(line));
  expect(events.filter(event => event.type === 'error')).toEqual([]);
  const body = JSON.parse(nativeCalls.slice(before).find(call => call.path === '/v1/runs').body);
  expect(body.instructions).toContain('screen_capture'); expect(body.instructions).toContain(session.sessionId);
  expect(body.input.at(-1).content).toContainEqual({ type: 'image_url', image_url: { url: imageUrl } });
  const saved = await Conversation.findOne({ 'surfaceSession.sessionId': session.sessionId }).lean();
  expect(saved.messages.find(message => message.role === 'user').attachments[0].id).toBe(attachment.id);
  expect(saved.surfaceSession.screenCaptures[0].status).toBe('attached');
});

test('fresh private Hermes chat addresses a reader directly, keeps the principal for delegation and refuses Family', async () => {
  const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', AGENTX_NETWORK_READER: 'observer',
    HOUSEHOLD_PERSONA_VOICES: JSON.stringify({ observer: 'voxcpm|specialist', '*': 'voxcpm|principal' }),
    AGENTX_TEAM_HERMES_JSON: JSON.stringify({
    observer: { names: ['Observer', 'Test Reader'], expertise: 'inventory', profile: 'observer',
      access: 'read', token: 'reader-only', url: 'http://reader.fixture' }
  }) };
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const { randomUUID } = require('node:crypto');
    const start = nativeCalls.length;
    const session = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
    const turn = async (id, text) => {
      const response = await request(app).post(base + '/' + id + '/turns/text')
        .send({ text, channel: 'voice', stream: true, turnId: randomUUID() }).expect(200);
      const events = response.text.trim().split('\n').map(line => JSON.parse(line));
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      return { events, reply: events.find(event => event.type === 'done').data.reply };
    };
    const catalog = (await request(app).get('/api/voice-personas/private/agents').expect(200)).body.data;
    expect(catalog.readers[0]).toMatchObject({ id: 'observer', alias: 'Test Reader', network: true });
    expect(JSON.stringify(catalog)).not.toMatch(/reader-only|reader\.fixture/);
    expect(catalog.agents.some(agent => agent.id === 'observer')).toBe(false);
    const text = 'Test Reader, mon imprimante a changé d’IP ?';
    const direct = await turn(session.sessionId, text);
    expect(direct.reply.speaker).toMatchObject({ agentId: 'observer', name: 'Observer', personaId: 'observer' });
    expect(direct.reply.speech).toMatchObject({ provider: 'voxcpm', voice: 'specialist' });
    expect(direct.events.find(e => e.type === 'speaker').presentation).toMatchObject({ voice: { voices: { fr: 'specialist' } } });
    expect(direct.events.findIndex(e => e.type === 'speaker')).toBeLessThan(direct.events.findIndex(e => e.type === 'delta'));
    expect(direct.events.some(e => e.phase === 'consultation_requested')).toBe(false);
    const posts = () => nativeCalls.slice(start).filter(call => call.path === '/v1/runs');
    expect(posts()[0].host).toBe('reader.fixture');
    expect(JSON.parse(posts()[0].body)).toEqual({ input: [{ role: 'user', content: text }], instructions: '' });
    const fresh = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'hermes' }).expect(201)).body.data.session;
    const delegated = await turn(fresh.sessionId, 'Nestor, demande à Observer ce qui a changé depuis hier.');
    expect(delegated.events.filter(e => e.phase === 'consultation_requested').map(e => e.name)).toEqual(['Observer']);
    expect(delegated.events.findIndex(e => e.phase === 'consultation_requested')).toBeLessThan(delegated.events.findIndex(e => e.type === 'delta'));
    expect(delegated.events.some(e => e.type === 'speaker')).toBe(false);
    expect(delegated.reply.speech.voice).toBe('principal');
    expect(delegated.reply.speaker.agentId).toBe('main');
    expect(posts()[1].host).toBe('hermes.fixture');
    expect(posts()[1].body).not.toContain('imprimante');
    const family = '/api/voice-personas/family/sessions';
    const child = (await request(app).post(family).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session;
    await request(app).post(family + '/' + child.sessionId + '/turns/text').send({ text }).expect(403);
    expect(posts()).toHaveLength(2);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test('mounted network profile never inherits general, Household or owner tools', async () => {
  const previous = process.env.AGENTX_NETWORK_READ_TOKEN;
  const key = 'z'.repeat(40);
  process.env.AGENTX_NETWORK_READ_TOKEN = key;
  try {
    for (const path of ['/mcp/network', '/api/mcp/network']) {
      const list = () => request(app).post(path).send({ id: 1, jsonrpc: '2.0', method: 'tools/list' });
      await list().expect(403);
      const res = await list().set('Authorization', 'Bearer ' + key).expect(200);
      expect(res.body.result.tools.map(t => t.name).sort()).toEqual(['network_changes', 'network_collectors', 'network_history']);
      const blocked = await request(app).post(path).set('Authorization', 'Bearer ' + key)
        .send({ id: 2, jsonrpc: '2.0', method: 'tools/call', params: { name: 'network_devices', arguments: {} } });
      expect(blocked.body.error.code).toBe(-32602);
    }
  } finally {
    if (previous === undefined) delete process.env.AGENTX_NETWORK_READ_TOKEN;
    else process.env.AGENTX_NETWORK_READ_TOKEN = previous;
  }
});

test('Network Genius reads only the verified Hermes answer for its own device thread', async () => {
  const env = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
    AGENTX_NETWORK_READER: 'observer', AGENTX_NETWORK_READ_TOKEN: 'separate-fixture',
    AGENTX_TEAM_HERMES_JSON: JSON.stringify({ observer: { names: ['Observer'], expertise: 'inventory',
      profile: 'observer', access: 'read', token: 'reader-only', url: 'http://reader.fixture' } }) };
  const saved = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    const { randomUUID } = require('node:crypto');
    const id = { threadId: randomUUID(), requestId: randomUUID(), deviceId: 'a'.repeat(24) };
    const call = body => request(app).post('/api/network-genius/chat').send({ ...id, ...body });
    const start = nativeCalls.length;
    await call({ action: 'request', text: 'Dernier relevé ?' }).expect(202);
    let reply;
    for (let i = 0; i < 30; i++) {
      reply = await call({ action: 'status' });
      if (reply.status !== 202) break;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    expect(reply.body).toEqual({ state: 'completed', answer: 'Bonjour, réponse synthétique.' });
    await call({ action: 'status', deviceId: 'b'.repeat(24) }).expect(404);
    await call({ action: 'request', text: 'Dernier relevé ?' }).expect(200);
    const runs = nativeCalls.slice(start).filter(c => c.path === '/v1/runs');
    expect(runs).toHaveLength(1);
    expect(runs[0].host).toBe('reader.fixture');
    expect(runs[0].body).toContain(id.deviceId);
  } finally {
    for (const [k,v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
