'use strict';

// Only inference is synthetic. HTTP mounts, persona resolution and Mongo
// persistence use the real app and the suite-owned disposable database.
jest.mock('../../src/extensions/trustedRuntimeServices', () => {
  const actual = jest.requireActual('../../src/extensions/trustedRuntimeServices');
  const execute = jest.fn(async () => ({ ok: true, body: { response: 'Synthetic response' }, metadata: { model: 'synthetic' } }));
  return { ...actual, executeForTest: execute,
    createTrustedRuntimeServices: (...args) => ({ ...actual.createTrustedRuntimeServices(...args), inference: require('../fixtures/local-model-offer.cjs').localInference(execute) }) };
});

jest.mock('../../surfaces/household/conversation-agent', () => {
  const actual = jest.requireActual('../../surfaces/household/conversation-agent');
  const agent = jest.fn(async request => {
    const sessionKey = actual.sessionKeyFor(request.session), runId = 'resp_22222222-2222-4222-8222-222222222222';
    await request.onStarted(sessionKey, runId); request.onDelta('Synthetic native reply.'); await request.onSettled();
    return { text: 'Synthetic native reply.', sessionKey, runId, metadata: { model: 'synthetic-native' },
      tools: { status: 'observed', receipts: [], run: { runId, sessionKey, model: 'synthetic-native' } } };
  });
  return { ...actual, createAgentClient: () => agent, agentForTest: agent };
});

// A native test has an explicit synthetic gateway. The default stays local.
const useNativeFixture = () => Object.assign(process.env, {
  OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:1', OPENCLAW_GATEWAY_TOKEN: 'fixture'
});
const originalGateway = [process.env.OPENCLAW_GATEWAY_URL, process.env.OPENCLAW_GATEWAY_TOKEN];
afterEach(() => {
  ['OPENCLAW_GATEWAY_URL', 'OPENCLAW_GATEWAY_TOKEN'].forEach((key, index) => {
    if (originalGateway[index] == null) delete process.env[key];
    else process.env[key] = originalGateway[index];
  });
});
const request = require('supertest');
const { app } = require('../../src/app');
const PipelineTask = require('../../models/PipelineTask');
const Conversation = require('../../models/Conversation');
const PlanningItem = require('../../models/PlanningItem');
const { executeForTest } = require('../../src/extensions/trustedRuntimeServices');
const { agentForTest } = require('../../surfaces/household/conversation-agent');
const { createServer } = require('node:http');
const { execFile, spawn } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const { listenLoopback } = require('../../../shared/testing/listenLoopback');
const { ageInYears, instanceToday } = require('../../src/domains/household/familyBirthDate');
// Super Dad says what the records hold and what they do not (#119 follow-up).
const KNOWN_UNKNOWN = 'dis simplement ce que tu ne sais pas; ne devine jamais un âge exact';

describe('built-in Household surface on Core', () => {
  test('Family Forge auto-selection sends the scene only to local inference and scopes the receipt', async () => {
    const env = { HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'false', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
      HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'agentx', HOUSEHOLD_CONVERSATION_BACKEND: 'auto',
      OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:1', OPENCLAW_GATEWAY_TOKEN: 'fixture' };
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const family = '/api/consumers/nestor/v1/llmx/family/sessions';
      const created = await request(app).post(family).send({ language: 'fr' }).expect(201);
      const session = created.body.data.session;
      expect(session).toMatchObject({ backend: 'agentx', packId: 'kidx_nestor', scopeId: 'family' });
      const turnId = 'synthetic-family-forge-box';
      const sceneContext = { schemaVersion: 1, environment: { id: 'fixture-room', name: 'Test room' }, revision: '1',
        capabilities: { commandsVersion: 2 }, buildZone: { center: [0, 0, 0], radius: 4 } };
      const scene = { schemaVersion: 1, intent: 'One box', commands: [{ op: 'spawn', entity: { id: 'test-box', type: 'box' } }] };
      executeForTest.mockResolvedValueOnce({ ok: true, body: { response: JSON.stringify({ reply: 'One box.', scene }) } });
      const body = { channel: 'text', text: 'Create one box.', turnId, sceneContext };
      const url = family + '/' + session.sessionId;
      const calls = agentForTest.mock.calls.length;
      const result = await request(app).post(url + '/turns/text').send(body).expect(200);
      expect(result.body.data.sceneProposal).toMatchObject({ commands: scene.commands, environmentId: 'fixture-room' });
      const receipt = { turnId, status: 'applied', entityIds: ['test-box'] };
      expect((await request(app).post(url + '/scene-receipts').send(receipt).expect(200)).body.data.receipt).toMatchObject(receipt);
      const privateUrl = url.replace('/llmx/family/', '/llmx/');
      const count = executeForTest.mock.calls.length;
      await request(app).post(privateUrl + '/turns/text').send(body).expect(404);
      await request(app).post(privateUrl + '/scene-receipts').send(receipt).expect(404);
      expect(executeForTest).toHaveBeenCalledTimes(count);
      expect(agentForTest).toHaveBeenCalledTimes(calls);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('Personal Forge auto opens on the scene-capable engine and an explicit native session keeps its source guard', async () => {
    const env = { HOUSEHOLD_CONVERSATION_BACKEND: 'auto', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
      HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'false', OPENCLAW_GATEWAY_URL: 'http://127.0.0.1:1', OPENCLAW_GATEWAY_TOKEN: 'fixture' };
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    try {
      const sessions = '/api/consumers/nestor/v1/llmx/sessions';
      const sceneContext = { schemaVersion: 1, environment: { id: 'fixture-room', name: 'Test room' } };
      const opening = { requestId: 'synthetic-personal-scene-opening', openingVersion: 1, channel: 'text', sceneContext };
      const create = async body => (await request(app).post(sessions).send(body).expect(201)).body.data.session;
      const nativeCalls = agentForTest.mock.calls.length, localCalls = executeForTest.mock.calls.length;
      const native = await create({ backend: 'openclaw' });
      expect(native.backend).toBe('openclaw');
      const blocked = await request(app).post(sessions + '/' + native.sessionId + '/opening').send(opening).expect(409);
      expect(blocked.body.code).toBe('HOUSEHOLD_NATIVE_SOURCE_TRANSFER_BLOCKED');
      expect(executeForTest).toHaveBeenCalledTimes(localCalls);
      expect(agentForTest).toHaveBeenCalledTimes(nativeCalls);

      const session = await create({ language: 'fr' });
      executeForTest.mockResolvedValueOnce({ ok: true, body: { response: 'Hello, synthetic visitor.' }, metadata: { model: 'synthetic' } });
      await request(app).post(sessions + '/' + session.sessionId + '/opening').send(opening).expect(200);
      expect(session).toMatchObject({ backend: 'agentx', packId: 'personal_operator', scopeId: 'personal' });
      expect(executeForTest).toHaveBeenCalledTimes(localCalls + 1);
      expect(agentForTest).toHaveBeenCalledTimes(nativeCalls);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test('a household with local-only sources admits ordinary Personal locally before preparing native data', async () => {
    const policy = process.env.HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY, engine = process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND;
    const workToken = process.env.PERSONAL_CONVERSATION_WORK_TOKEN;
    process.env.PERSONAL_CONVERSATION_WORK_TOKEN = 'synthetic-work-token';
    process.env.HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY = 'true';
    process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND = 'hermes';
    try {
      const catalog = await request(app).get('/api/voice-personas/catalog').expect(200);
      expect(catalog.body.data.runtime).toMatchObject({ defaultBackend: 'agentx', protectedSourcesLocalOnly: true });
      const read = await request(app).post('/api/voice-personas/native/work').set('authorization', 'Bearer synthetic-work-token')
        .send({ operation: 'native_context' }).expect(409);
      expect(read.body.code).toBe('HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY');
      const base = '/api/voice-personas/private/sessions';
      const input = { packId: 'personal_operator', modeId: 'operator' };
      const rejected = await request(app).post(base).send({ ...input, backend: 'hermes' }).expect(409);
      expect(rejected.body.code).toBe('HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY');
      const created = await request(app).post(base).send(input).expect(201);
      expect(created.body.data.session.backend).toBe('agentx');
      const runs = agentForTest.mock.calls.length;
      const url = base + '/' + created.body.data.session.sessionId + '/turns/text';
      const reply = await request(app).post(url).send({ text: 'Synthetic ordinary question', channel: 'text' }).expect(200);
      expect(reply.body.data.routing.backend).toBe('agentx');
      expect(agentForTest.mock.calls).toHaveLength(runs);
    } finally {
      if (workToken === undefined) delete process.env.PERSONAL_CONVERSATION_WORK_TOKEN;
      else process.env.PERSONAL_CONVERSATION_WORK_TOKEN = workToken;
      if (policy === undefined) delete process.env.HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY;
      else process.env.HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY = policy;
      if (engine === undefined) delete process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND;
      else process.env.HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND = engine;
    }
  });
  test('voice workshop is served from Workshop and old diagnostic bookmarks keep their destination', async () => {
    const page = await request(app).get('/voice-lab').expect(200);
    expect(page.text).toContain('/js/voice/voice-workshop.js');
    expect(page.text).toContain('Voice workshop');
    await request(app).get('/voice-lab/devices').expect(200);
    await request(app).get('/voice-lab/personas').expect(200);
    await request(app).get('/device-check').expect(302).expect('Location', '/voice-lab/devices');
    await request(app).get('/voice-personas/debug').expect(302).expect('Location', '/voice-lab/personas');
  });
  test('workshop service settings are read-only and exclude private speech configuration through HTTP', async () => {
    const original = process.env.VOIX_BASE_URL;
    process.env.VOIX_BASE_URL = 'http://speech.example.test';
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(Response.json({ static: {
      whisper_model: 'synthetic-model', whisper_device: 'cpu', whisper_vad_threshold: 0.85,
      whisper_hotwords: 'PRIVATE_FIXTURE', whisper_initial_prompt: 'PRIVATE_FIXTURE', model_path: '/PRIVATE_FIXTURE'
    } }));
    try {
      const response = await request(app).get('/api/voix/settings').expect(200);
      expect(response.body.data).toMatchObject({ editable: false, model: 'synthetic-model', device: 'cpu', vadThreshold: 0.85 });
      expect(JSON.stringify(response.body)).not.toContain('PRIVATE_FIXTURE');
      const calls = fetchMock.mock.calls.length;
      await request(app).post('/api/voix/settings').send({ model: 'replacement' }).expect(404);
      expect(fetchMock.mock.calls.length).toBe(calls);
    } finally { fetchMock.mockRestore(); if (original === undefined) delete process.env.VOIX_BASE_URL; else process.env.VOIX_BASE_URL = original; }
  });

  test('the family edit route persists a revision-bound routine and rejects stale or private-lane edits', async () => {
    const started = await request(app).post('/api/family/launch').send({ profile: { profileId: 'edit-child', displayName: 'Synthetic edit child' }, routines: [{ title: 'Original routine' }] }).expect(201);
    const original = started.body.data.routines[0];
    const changed = await request(app).post('/api/family/chores/update').send({ ref: original.id, expectedRevision: original.revision, title: 'Updated routine', dueAt: '2026-10-10' }).expect(200);
    expect(changed.body.data.chore).toMatchObject({ title: 'Updated routine', dueDay: '2026-10-10', revision: original.revision + 1 });
    await request(app).post('/api/family/chores/update').send({ ref: original.id, expectedRevision: original.revision, title: 'Stale routine' }).expect(409);
    await request(app).post('/api/family/chores/update').send({ ref: original.id, expectedRevision: changed.body.data.chore.revision, status: 'done' }).expect(400);
    const privateTask = await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic private' }).expect(201);
    await request(app).post('/api/family/chores/update').send({ ref: privateTask.body.data.task.id, expectedRevision: 0, title: 'Forbidden' }).expect(404);
  });
  test('Household refuses excess input before inference or audit and keeps a complete boundary-sized request', async () => {
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const calls = executeForTest.mock.calls.length;
    const rejected = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'é'.repeat(3999) + '🦉' }).expect(413);
    expect(rejected.body.code).toBe('VOICE_PERSONA_TEXT_TOO_LARGE');
    const scene = await request(app).post(`/api/consumers/nestor/v1/llmx/sessions/${id}/turns/text`)
      .send({ text: 'é'.repeat(3999) + '🦉', turnId: '11111111-1111-4111-8111-111111111111' }).expect(413);
    expect(scene.body.code).toBe('VOICE_PERSONA_TEXT_TOO_LARGE');
    expect(executeForTest.mock.calls.length).toBe(calls);
    const untouched = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
    expect(untouched.messages).toEqual([]);
    expect(untouched.surfaceSession.turnCount).toBe(0);
    const text = 'é'.repeat(3998) + '🦉';
    await request(app).post(`${base}/${id}/turns/text`).send({ text }).expect(200);
    const saved = await Conversation.findById(untouched._id).lean();
    expect(saved.messages[0].content).toBe(text);
    expect(executeForTest.mock.calls.at(-1)[0].messages.at(-1).content).toContain(text);
    expect(saved.surfaceSession.turnCount).toBe(1);
  });
  test('the server selects a bound personality’s agent and refuses conflicting choices without creating a session', async () => {
    const base = '/api/voice-personas/private/sessions';
    const create = body => request(app).post(base).send({ packId: 'personal_operator', backend: 'agentx', ...body });
    const secretary = (await create({ personaId: 'secretary' }).expect(201)).body.data.session;
    expect(secretary).toMatchObject({ agentId: 'secretary', persona: { id: 'secretary' }, scopeId: 'personal' });
    const overlay = (await create({ personaId: 'jarvis', agentId: 'secretary' }).expect(201)).body.data.session;
    expect(overlay).toMatchObject({ agentId: 'secretary', persona: { id: 'jarvis' } });
    expect((await Conversation.findOne({ 'surfaceSession.sessionId': secretary.sessionId }).lean()).surfaceSession.persona.agentId).toBe('secretary');
    const before = await Conversation.countDocuments({});
    expect((await create({ personaId: 'secretary', agentId: 'main' }).expect(400)).body.code).toBe('VOICE_PERSONA_AGENT_MISMATCH');
    expect(await Conversation.countDocuments({})).toBe(before);
    await request(app).post(`${base}/${secretary.sessionId}/turns/text`).send({ text: 'Bonjour.' }).expect(200);
    expect(executeForTest.mock.calls.at(-1)[0].messages.map(message => message.content).join(' ')).toContain('No native agent tools');
    await request(app).post(`/api/voice-personas/family/sessions/${secretary.sessionId}/turns/text`).send({ text: 'Bonjour.' }).expect(403);
  });

  test('Family creation keeps its family isolation boundary even when Nestor declares main', async () => {
    const base = '/api/voice-personas/family/sessions';
    const create = body => request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx', agentId: 'secretary', ...body });
    expect((await create({ personaId: 'nestor' }).expect(201)).body.data.session).toMatchObject({ agentId: 'family', persona: { id: 'nestor' } });
    expect((await create({}).expect(201)).body.data.session).toMatchObject({ agentId: 'family', persona: null });
    for (const personaId of ['secretary', 'jarvis']) {
      expect((await create({ personaId }).expect(400)).body.code).toBe('VOICE_PERSONA_FAMILY_PERSONA_REQUIRED');
    }
  });
  test('the panel stays ready when optional OpenClaw evidence is absent', async () => {
    const previousEvidence = app.locals.aioOpsRuntimeEvidence;
    const previousVoixUrl = process.env.VOIX_BASE_URL;
    const previousCoreUrl = process.env.CORE_INTERNAL_URL;
    const originalFetch = global.fetch;
    delete app.locals.aioOpsRuntimeEvidence;
    process.env.VOIX_BASE_URL = 'http://voix.example.test';
    process.env.CORE_INTERNAL_URL = 'http://core.example.test';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const pathname = new URL(String(url)).pathname;
      if (pathname === '/api/nerve-center/ecosystem') {
        return new Response(JSON.stringify({ data: { health: { status: 'ok', configuredHosts: 1, onlineHosts: 1 },
          cluster: [{ hostKey: 'primary', status: 'online' }], operationalAttention: { issues: [] } } }),
        { headers: { 'Content-Type': 'application/json' } });
      }
      if (pathname === '/health') {
        return new Response(JSON.stringify({ status: 'ok' }), { headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url);
    });
    try {
      const response = await request(app).get('/api/panel/status').expect(200);
      expect(response.body.data.crew.find(member => member.id === 'openclaw')).toMatchObject({
        status: 'unknown', detail: 'agent status unavailable'
      });
      expect(response.body.data.status).toBe('ok');
    } finally {
      fetchMock.mockRestore();
      app.locals.aioOpsRuntimeEvidence = previousEvidence;
      if (previousVoixUrl === undefined) delete process.env.VOIX_BASE_URL;
      else process.env.VOIX_BASE_URL = previousVoixUrl;
      if (previousCoreUrl === undefined) delete process.env.CORE_INTERNAL_URL;
      else process.env.CORE_INTERNAL_URL = previousCoreUrl;
    }
  });
  test('optional Data down degrades AgentX without marking AgentX or Nestor down', async () => {
    const previous = { voix: process.env.VOIX_BASE_URL, data: process.env.DATAAPI_BASE_URL, core: process.env.CORE_INTERNAL_URL };
    process.env.VOIX_BASE_URL = 'http://voix.example.test';
    process.env.DATAAPI_BASE_URL = 'http://data.example.test';
    process.env.CORE_INTERNAL_URL = 'http://core.example.test';
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async url => {
      const { hostname, pathname } = new URL(String(url));
      if (hostname === 'data.example.test') throw new Error('fetch failed');
      if (pathname === '/api/nerve-center/ecosystem') {
        return new Response(JSON.stringify({ data: { health: { status: 'ok', configuredHosts: 1, onlineHosts: 1 },
          cluster: [{ hostKey: 'primary', status: 'online' }], operationalAttention: { issues: [] } } }),
        { headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ status: 'ok' }), { headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const { data } = (await request(app).get('/api/panel/status').expect(200)).body;
      expect(data.services.map(service => [service.id, service.status, service.optional === true])).toEqual([
        ['core', 'ok', false], ['benchmark', 'ok', false], ['rag', 'ok', false], ['data', 'down', true]
      ]);
      expect(data.crew.find(member => member.id === 'agentx')).toMatchObject({
        status: 'degraded', detail: '3/3 platform services ready · optional Data unavailable'
      });
      expect(data.crew.find(member => member.id === 'nestor').status).toBe('ok');
      expect(data.status).toBe('degraded');
    } finally {
      fetchMock.mockRestore();
      for (const [name, value] of [['VOIX_BASE_URL', previous.voix], ['DATAAPI_BASE_URL', previous.data], ['CORE_INTERNAL_URL', previous.core]]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
  test('personal native turns carry the selected Core notes as turn context, spoken or typed, never in the instructions', async () => {
    useNativeFixture();
    const note = 'Synthetic observatory voice context remains available.';
    await request(app).post('/api/voice-personas/private/notes').send({ operation: 'remember', text: note, kind: 'preference' }).expect(200);
    const staleSchedule = 'Synthetic archived son prochain quand schedule.';
    await request(app).post('/api/voice-personas/private/notes').send({ operation: 'remember', text: staleSchedule, kind: 'fact' }).expect(200);
    const staleDiscussion = 'Synthetic archived déjà tout mais pendant travail.';
    await request(app).post('/api/voice-personas/private/notes').send({ operation: 'remember', text: staleDiscussion, kind: 'fact' }).expect(200);
    const creativeNote = 'Synthetic Samuel hockey preference.';
    await request(app).post('/api/voice-personas/private/notes').send({ operation: 'remember', text: creativeNote, kind: 'preference' }).expect(200);
    const created = await request(app).post('/api/voice-personas/private/sessions')
      .send({ packId: 'personal_operator', scopeId: 'personal', backend: 'openclaw', agentId: 'main' }).expect(201);
    const id = created.body.data.session.sessionId;
    await request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`)
      .send({ text: 'observatory', channel: 'voice' }).expect(200);
    expect(agentForTest.mock.calls.at(-1)[0].turnContext || '').not.toContain(note);
    await request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`)
      .send({ text: 'Quand joue son prochain match l’équipe des Comètes ?', channel: 'voice' }).expect(200);
    expect(agentForTest.mock.calls.at(-1)[0].turnContext || '').not.toContain(staleSchedule);
    await request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`)
      .send({ text: 'Déjà tout prêt, mais pendant la pause le travail avance', channel: 'voice' }).expect(200);
    expect(agentForTest.mock.calls.at(-1)[0].turnContext || '').not.toContain(staleDiscussion);
    await request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`)
      .send({ text: 'Invente une blague sur Samuel et le hockey', channel: 'voice' }).expect(200);
    expect(agentForTest.mock.calls.at(-1)[0].turnContext || '').toContain(creativeNote);
    for (const channel of ['voice', 'text']) {
      await request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`)
        .send({ text: channel === 'voice' ? 'Rappelle-moi observatory' : 'observatory', channel }).expect(200);
      const native = agentForTest.mock.calls.at(-1)[0];
      expect(native.session.sessionId).toBe(id);
      expect(native.instructions).toContain(KNOWN_UNKNOWN);
      expect(native.turnContext).toContain(note);
      expect(native.instructions).not.toContain(note);
      if (channel === 'text') expect(native.session.agentSessionKey).toContain(id);
    }
  });
  test('a turn that names a team member runs in its own session and voice, then the conversation agent hears about it (#41)', async () => {
    const names = ['HOUSEHOLD_TEAM_MEMBERS', 'OPENCLAW_GATEWAY_URL', 'OPENCLAW_GATEWAY_TOKEN'];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    Object.assign(process.env, { HOUSEHOLD_TEAM_MEMBERS: JSON.stringify({ secretary: ['secrétaire', 'secretary'] }),
      OPENCLAW_GATEWAY_URL: 'http://openclaw.example.test', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' });
    const originalFetch = global.fetch;
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).startsWith('http://openclaw.example.test/')) return originalFetch(url, options);
      return new Response(JSON.stringify({ ok: true, authority: 'openclaw.nestor', operation: 'agents',
        agents: [{ id: 'main', name: 'Main' }, { id: 'secretary', name: 'Secrétaire' }] }), { headers: { 'Content-Type': 'application/json' } });
    });
    try {
      const created = await request(app).post('/api/voice-personas/private/sessions')
        .send({ packId: 'personal_operator', scopeId: 'personal', backend: 'openclaw', agentId: 'main' }).expect(201);
      const id = created.body.data.session.sessionId;
      const turn = text => request(app).post(`/api/voice-personas/private/sessions/${id}/turns/text`).send({ text, channel: 'voice' }).expect(200);
      await turn('Bonjour Nestor');
      await turn('Ne demande absolument rien à la secrétaire.');
      expect(agentForTest.mock.calls.at(-1)[0].session.agentId).toBe('main');
      await turn("Bonjour Nestor, est-ce que tu peux demander à secrétaire si j'ai des factures à payer?");
      expect(agentForTest.mock.calls.at(-1)[0].session.agentId).toBe('main');
      const direct = await turn("Secrétaire, ai-je des factures à payer?");
      const member = agentForTest.mock.calls.at(-1)[0];
      expect(member.session).toMatchObject({ agentId: 'secretary', agentSessionKey: `agent:secretary:household:direct:${id}` });
      expect(member.instructions).toContain('addressed you (Secretary) directly');
      expect(direct.body.data.reply.speaker).toEqual({ agentId: 'secretary', name: 'Secretary', personaId: 'secretary', personaVersion: 1 });
      expect(direct.body.data.reply.speech).toMatchObject({ provider: 'kokoro', voice: 'ff_siwis' });
      const back = (await turn('Merci, et toi Nestor?'), agentForTest.mock.calls.at(-1)[0]);
      expect(back.session).toMatchObject({ agentId: 'main', agentSessionKey: `agent:main:household:direct:${id}` });
      // The exchange is reference data beside that one request; the agent's instructions never change (#261).
      expect(back.turnContext).toContain('just asked Secretary directly');
      expect(back.instructions).not.toContain('just asked Secretary directly');
      await turn('Est-ce que la secrétaire a trié mes courriels hier?');
      const passing = agentForTest.mock.calls.at(-1)[0];
      expect(passing.session.agentId).toBe('main');
      expect(passing.turnContext || '').not.toContain('just asked Secretary directly');
      expect(passing.instructions).toBe(back.instructions);
      const audit = (await request(app).get(`/api/voice-personas/audit/recent?sessionId=${id}`).expect(200)).body.data.audit;
      expect(audit.map(row => row.speakerAgentId).filter(Boolean)).toEqual(['secretary']);
    } finally {
      fetchMock.mockRestore();
      for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
    }
  });
  test('a voice whose engine fails before its first sound is reported unavailable so the browser falls back', async () => {
    const originalFetch = global.fetch, previousUrl = process.env.VOIX_BASE_URL;
    process.env.VOIX_BASE_URL = 'http://voix.example.test';
    let body = '{"type":"error","message":"Local speech synthesis failed"}\n';
    const upstream = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).endsWith('/api/tts/stream')) return originalFetch(url, options);
      return new Response(body, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    try {
      const failed = await request(app).post('/api/voix/synthesize/stream')
        .send({ text: 'Bonjour', language: 'fr', tts_provider: 'voxcpm', voice: 'example' }).expect(503);
      expect(failed.body.code).toBe('VOIX_SYNTHESIS_FAILED');
      body = '{"type":"meta","protocol":"voix-pcm-v1"}\n{"type":"done","frames":1,"samples":1}\n';
      const spoken = await request(app).post('/api/voix/synthesize/stream')
        .send({ text: 'Bonjour', language: 'fr', tts_provider: 'voxcpm', voice: 'example' })
        .buffer(true).parse((res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', d => { text += d; }); res.on('end', () => done(null, text)); })
        .expect(200);
      expect(spoken.body).toBe(body);
    } finally {
      upstream.mockRestore();
      if (previousUrl === undefined) delete process.env.VOIX_BASE_URL; else process.env.VOIX_BASE_URL = previousUrl;
    }
  });
  test('the PCM proxy removes Kokoro quote-only fragments without changing other providers', async () => {
    const quoted = 'Le hibou dit : « Tu gagnes. »';
    const upstreamBody = '{"type":"done","frames":1,"samples":1}\n';
    const requests = [], originalFetch = global.fetch, previousUrl = process.env.VOIX_BASE_URL;
    process.env.VOIX_BASE_URL = 'http://voix.example.test';
    const upstream = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).endsWith('/api/tts/stream')) return originalFetch(url, options);
      requests.push(JSON.parse(options.body));
      return new Response(upstreamBody, { headers: { 'Content-Type': 'application/x-ndjson' } });
    });
    const ndjson = (res, done) => {
      let body = ''; res.setEncoding('utf8');
      res.on('data', data => { body += data; }); res.on('end', () => done(null, body));
    };
    try {
      for (const provider of ['kokoro', 'voxcpm']) {
        const response = await request(app).post('/api/voix/synthesize/stream')
          .send({ text: quoted, language: 'fr', tts_provider: provider }).buffer(true).parse(ndjson).expect(200);
        expect(response.body).toBe(upstreamBody);
      }
      expect(requests[0]).toMatchObject({ text: 'Le hibou dit : « Tu gagnes.', tts_provider: 'kokoro', save: false });
      expect(requests[1]).toMatchObject({ text: quoted, tts_provider: 'voxcpm', save: false });
    } finally {
      upstream.mockRestore();
      if (previousUrl === undefined) delete process.env.VOIX_BASE_URL;
      else process.env.VOIX_BASE_URL = previousUrl;
    }
  });
  test('spoken controls select the optional adapter without changing ordinary uploads', async () => {
    const previousUrl = process.env.VOIX_BASE_URL, previousControls = process.env.VOIX_SPOKEN_CONTROLS_ENABLED;
    const requests = [];
    process.env.VOIX_BASE_URL = 'http://voix.example.test';
    const upstream = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      requests.push({ url: String(url), body: options.body });
      return new Response(JSON.stringify({ text: '', control: 'stop' }), { headers: { 'Content-Type': 'application/json' } });
    });
    try {
      for (const enabled of ['false', 'true']) {
        process.env.VOIX_SPOKEN_CONTROLS_ENABLED = enabled;
        const response = await request(app).post('/api/voix/transcribe')
          .set('Content-Type', 'audio/wav').send(Buffer.from('synthetic-audio')).expect(200);
        expect(response.body).toEqual({ text: '', control: 'stop' });
      }
      expect(requests.map(row => row.url)).toEqual(['http://voix.example.test/v1/audio/transcriptions',
        'http://voix.example.test/v1/audio/transcriptions/controls']);
      expect(requests.every(row => row.body.equals(Buffer.from('synthetic-audio')))).toBe(true);
    } finally {
      upstream.mockRestore();
      if (previousUrl === undefined) delete process.env.VOIX_BASE_URL; else process.env.VOIX_BASE_URL = previousUrl;
      if (previousControls === undefined) delete process.env.VOIX_SPOKEN_CONTROLS_ENABLED;
      else process.env.VOIX_SPOKEN_CONTROLS_ENABLED = previousControls;
    }
  });
  test('Secretary mail routes use the native owner and preserve errors', async () => {
    const previous = app.locals.aioOpsSecretaryMail;
    const handled = jest.fn(async input => ({ ...input, removed: true, verified: true }));
    try {
      app.locals.aioOpsSecretaryMail = { contractVersion: 1,
        threads: async label => ({ label, threads: [{ threadId: 'abcdef123456' }] }), handled };
      expect((await request(app).get('/api/secretary/mail?label=urgent').expect(200)).body.data.label).toBe('urgent');
      await request(app).post('/api/secretary/mail/handled').send({ threadId: 'abcdef123456', label: 'urgent', ignored: true }).expect(200);
      expect(handled).toHaveBeenCalledWith({ threadId: 'abcdef123456', label: 'urgent' });
      delete app.locals.aioOpsSecretaryMail;
      expect((await request(app).get('/api/secretary/mail?label=urgent').expect(503)).body.code).toBe('SECRETARY_MAIL_UNAVAILABLE');
    } finally { app.locals.aioOpsSecretaryMail = previous; }
  });
  test('the original of a personal photo goes to the image archive, never through Famille', async () => {
    const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0WQAAAAASUVORK5CYII=';
    const attached = (await request(app).post(`${base}/${id}/attachments`).send({ name: 'photo.png', dataUrl: `data:image/png;base64,${png}` }).expect(201)).body.data.attachment;
    const original = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.alloc(3 * 1024 * 1024, 5)]);
    const post = () => request(app).post(`${base}/${id}/attachments/${attached.id}/original`)
      .set('Content-Type', 'image/jpeg').set('X-Original-Name', encodeURIComponent('IMG_0042.jpg')).send(original);
    const previous = process.env.IMAGE_ARCHIVE_DIR;
    delete process.env.IMAGE_ARCHIVE_DIR;
    expect((await post().expect(404)).body.message).toMatch(/archive/);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'household-archive-'));
    process.env.IMAGE_ARCHIVE_DIR = dir;
    try {
      const archived = (await post().expect(201)).body.data.attachment;
      expect(archived).toMatchObject({ id: attached.id, original: { mimeType: 'image/jpeg', size: original.length } });
      const [year] = fs.readdirSync(path.join(dir, 'uploaded'));
      const [month] = fs.readdirSync(path.join(dir, 'uploaded', year));
      expect(fs.readdirSync(path.join(dir, 'uploaded', year, month)).sort()).toEqual([`${archived.original.sha256}.jpg`, `${archived.original.sha256}.json`]);
      await request(app).post(`/api/voice-personas/family/sessions/${id}/attachments/${attached.id}/original`).set('Content-Type', 'image/jpeg').send(original.subarray(0, 64)).expect(404);
    } finally {
      if (previous === undefined) delete process.env.IMAGE_ARCHIVE_DIR; else process.env.IMAGE_ARCHIVE_DIR = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  test('the latest Super Dad conversation is offered with its preview to any device (#120)', async () => {
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Synthetic phone question about the garden' }).expect(200);
    // A second device holds no browser state: it only asks Core for the latest conversation.
    const [latest] = (await request(app).get(`${base}/recent?limit=1&preview=true`).expect(200)).body.data.sessions;
    expect(latest).toMatchObject({ sessionId: id, lastTurn: { inputPreview: 'Synthetic phone question about the garden' } });
    expect(Date.parse(latest.lastTurnAt)).toBeGreaterThan(Date.now() - 60_000);
    const history = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    expect(history.turns.at(-1).inputText).toBe('Synthetic phone question about the garden');
  });
  test('personal attachments survive HTTP resume and stay outside family and other conversations', async () => {
    const base = '/api/voice-personas/private/sessions';
    const create = async () => (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const id = await create(), other = await create();
    const payload = { name: 'synthetic.txt', dataUrl: `data:text/plain;base64,${Buffer.from('Observatoire bleu').toString('base64')}` };
    const attached = (await request(app).post(`${base}/${id}/attachments`).send(payload).expect(201)).body.data.attachment;
    const download = await request(app).get(`${base}/${id}/attachments/${attached.id}`).expect(200);
    expect(download.text).toBe('Observatoire bleu');
    expect(download.headers['cache-control']).toBe('private, no-store');
    await request(app).get(`${base}/${other}/attachments/${attached.id}`).expect(404);
    await request(app).post(`${base}/${other}/turns/text`).send({ text: 'Read', attachmentIds: [attached.id] }).expect(404);
    await request(app).get(`/api/voice-personas/family/sessions/${id}/attachments/${attached.id}`).expect(404);
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Lis mon document.', attachmentIds: [attached.id] }).expect(200);
    expect(executeForTest.mock.calls.at(-1)[0].messages.at(-1).content).toContain('Observatoire bleu');
    const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    expect(resumed.turns[0].attachments).toEqual([attached]);
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Quelle couleur?' }).expect(200);
    expect(executeForTest.mock.calls.at(-1)[0].messages.some(message => message.content.includes('Observatoire bleu'))).toBe(true);
    const family = (await request(app).post('/api/voice-personas/family/sessions').send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    await request(app).post(`/api/voice-personas/family/sessions/${family}/turns/text`).send({ text: 'Read', attachmentIds: [attached.id] }).expect(400);
    await request(app).post(`${base}/${family}/attachments`).send(payload).expect(404);
    const exported = (await request(app).get(`${base}/${id}/export`).expect(200)).body;
    expect(exported.schema).toBe('agentx.conversation-export/v1');
    expect(exported.conversation.messages[0].content).toBe('Lis mon document.');
    expect(exported.attachments).toEqual([expect.objectContaining({ id: attached.id, dataUrl: payload.dataUrl })]);
    await request(app).get(`${base}/${family}/export`).expect(404);
    await request(app).delete(`${base}/${id}`).send({}).expect(400);
    await request(app).delete(`${base}/${family}`).send({ confirmation: 'DELETE CONVERSATION' }).expect(404);
    await request(app).delete(`${base}/${id}`).send({ confirmation: 'DELETE CONVERSATION' }).expect(200);
    await request(app).delete(`${base}/${id}`).send({ confirmation: 'DELETE CONVERSATION' }).expect(200);
    await request(app).get(`${base}/${id}/history`).expect(404);
    await request(app).get(`${base}/${id}/attachments/${attached.id}`).expect(404);
    await request(app).get(`${base}/${id}/export`).expect(404);
    await request(app).post(`${base}/${id}/attachments`).send(payload).expect(404);
    const tombstone = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
    expect(tombstone.messages).toHaveLength(0);
    expect(tombstone.surfaceSession.deletedAt).toBeInstanceOf(Date);
    expect(JSON.stringify(tombstone)).not.toContain('Observatoire');
    expect(await require('../../models/ConversationAttachment').countDocuments({ conversationId: tombstone._id })).toBe(0);
  });
  test('a parent erases a family conversation through its own scope only', async () => {
    const familyBase = '/api/voice-personas/family/sessions', privateBase = '/api/voice-personas/private/sessions';
    const family = (await request(app).post(familyBase).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const personal = (await request(app).post(privateBase).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    await request(app).post(`${familyBase}/${family}/turns/text`).send({ text: 'Synthetic family question about pancakes' }).expect(200);
    const confirmation = { confirmation: 'DELETE CONVERSATION' };
    await request(app).delete(`${familyBase}/${family}`).send({}).expect(400);
    // Each space erases only its own conversations.
    await request(app).delete(`${familyBase}/${personal}`).send(confirmation).expect(404);
    await request(app).delete(`${privateBase}/${family}`).send(confirmation).expect(404);
    await request(app).delete(`${familyBase}/${family}`).send(confirmation).expect(200);
    await request(app).get(`${familyBase}/${family}/history`).expect(404);
    const recent = (await request(app).get(`${familyBase}/recent?limit=5`).expect(200)).body.data.sessions;
    expect(recent.some(session => session.sessionId === family)).toBe(false);
    const tombstone = await Conversation.findOne({ 'surfaceSession.sessionId': family }).lean();
    expect(tombstone.messages).toHaveLength(0);
    expect(JSON.stringify(tombstone)).not.toContain('pancakes');
    await request(app).get(`${privateBase}/${personal}/history`).expect(200);
  });
  test('a parent pages through older family conversations with a before cursor', async () => {
    const familyBase = '/api/voice-personas/family/sessions';
    for (let index = 0; index < 7; index++) {
      const id = (await request(app).post(familyBase).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
      await request(app).post(`${familyBase}/${id}/turns/text`).send({ text: `Synthetic page question ${index}` }).expect(200);
    }
    // Previews without narrowing: a family conversation with no persona must still be listed to be erased.
    const first = (await request(app).get(`${familyBase}/recent?limit=5&preview=true`).expect(200)).body.data.sessions;
    expect(first).toHaveLength(5);
    expect(first[0].lastTurn.inputPreview).toMatch(/^Synthetic page question/);
    const oldest = first.at(-1).lastTurnAt;
    const second = (await request(app).get(`${familyBase}/recent?limit=5&preview=true&before=${encodeURIComponent(oldest)}`).expect(200)).body.data.sessions;
    expect(second.length).toBeGreaterThanOrEqual(2);
    expect(second.some(session => first.some(seen => seen.sessionId === session.sessionId))).toBe(false);
    expect(second.every(session => new Date(session.lastTurnAt) < new Date(oldest))).toBe(true);
    // An unreadable cursor is ignored rather than hiding every conversation.
    expect((await request(app).get(`${familyBase}/recent?limit=5&before=not-a-date`).expect(200)).body.data.sessions).toHaveLength(5);
  });
  test('native voice replies use Core speech cleanup while canonical history keeps the original prose', async () => {
    const original = 'Bonjour 🦉. **Tout va bien.** 911 et 811 restent disponibles.';
    executeForTest.mockImplementationOnce(async () => ({ ok: true, body: { response: original }, metadata: { model: 'synthetic' } }));
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const response = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Comment ça va?', channel: 'voice' }).expect(200);
    expect(response.body.data.reply.text).toBe('Bonjour . Tout va bien. 911 et 811 restent disponibles.');
    const record = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
    expect(record.messages.at(-1).content).toContain('🦉');
    expect(record.messages.at(-1).content).toContain('911 et 811');
  });
  test('a second LLMx opening request while the first is generating reports it pending', async () => {
    const base = '/api/consumers/nestor/v1/llmx';
    const id = (await request(app).post(`${base}/sessions`).send({ backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    let release;
    const calls = executeForTest.mock.calls.length;
    executeForTest.mockImplementationOnce(() => new Promise(resolve => {
      release = () => resolve({ ok: true, body: { response: 'Hello, synthetic visitor.' }, metadata: { model: 'synthetic' } });
    }));
    const opening = { requestId: 'synthetic-pending-opening', openingVersion: 1, channel: 'text' };
    const first = request(app).post(`${base}/sessions/${id}/opening`).send(opening).then(response => response);
    for (let attempt = 0; attempt < 200 && executeForTest.mock.calls.length === calls; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(executeForTest.mock.calls.length).toBe(calls + 1);
    const pending = await request(app).post(`${base}/sessions/${id}/opening`).send(opening).expect(202);
    expect(pending.body.data.opening.status).toBe('pending');
    release();
    expect((await first).status).toBe(200);
  });

  test('a reply without streaming channels returns every canonical written block over HTTP', async () => {
    const written = require('../../public/js/conversation-written');
    const base = '/api/consumers/nestor/v1/llmx';
    const created = await request(app).post(`${base}/sessions`).send({ backend: 'agentx' }).expect(201);
    const id = created.body.data.session.sessionId;
    const original = 'Hello, synthetic visitor. Reference https://example.test/docs.';
    executeForTest.mockResolvedValueOnce({ ok: true, body: { response: original }, metadata: { model: 'synthetic' } });
    const response = await request(app).post(`${base}/sessions/${id}/opening`)
      .send({ requestId: 'synthetic-written-opening', openingVersion: 1, channel: 'text' }).expect(200);
    const result = response.body.data;
    expect(result.reply.text).toBe(original);
    expect(result.display).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'link', body: 'https://example.test/docs' })]));
    expect(written.text(result)).toContain('https://example.test/docs');
    expect(written.text(result)).not.toContain('Contenu indisponible');
    const history = await request(app).get(`${base}/sessions/${id}/history`).expect(200);
    expect(written.text(history.body.data.turns[0])).toBe(written.text(result));
  });

  test('LLMx opening and rejected scene result resume from the same canonical messages', async () => {
    const base = '/api/consumers/nestor/v1/llmx';
    const created = await request(app).post(`${base}/sessions`).send({ backend: 'agentx' }).expect(201);
    const id = created.body.data.session.sessionId;
    executeForTest.mockResolvedValueOnce({ ok: true, body: { response: 'Hello, synthetic visitor.' }, metadata: { model: 'synthetic' } });
    await request(app).post(`${base}/sessions/${id}/opening`).send({ requestId: 'synthetic-opening-1', openingVersion: 1, channel: 'text' }).expect(200);
    const calls = executeForTest.mock.calls.length;
    await request(app).post(`${base}/sessions/${id}/opening`).send({ requestId: 'synthetic-opening-1', openingVersion: 1, channel: 'text' }).expect(200);
    expect(executeForTest).toHaveBeenCalledTimes(calls);
    const sceneContext = { schemaVersion: 1, environment: { id: 'synthetic-world', name: 'Synthetic world' }, revision: '1',
      capabilities: { commandsVersion: 2 }, buildZone: { center: [0, 0, 0], radius: 4 }, entities: [{ id: 'box', type: 'box' }] };
    executeForTest.mockResolvedValueOnce({ ok: true, body: { response: JSON.stringify({ reply: 'Synthetic proposed scene.',
      scene: { schemaVersion: 1, intent: 'Move a synthetic box', commands: [{ op: 'update', id: 'box', patch: { transform: { position: [1, 1, 1] } } }] } }) }, metadata: { model: 'synthetic' } });
    const turnId = 'synthetic-scene-turn-1';
    await request(app).post(`${base}/sessions/${id}/turns/text`).send({ turnId, text: 'Move the box', sceneContext }).expect(200);
    const receipt = { turnId, status: 'rejected', entityIds: [], message: 'Synthetic browser rejection.' };
    await request(app).post(`${base}/sessions/${id}/scene-receipts`).send(receipt).expect(200);
    expect((await request(app).post(`${base}/sessions/${id}/scene-receipts`).send(receipt).expect(200)).body.data.duplicate).toBe(true);
    const history = await request(app).get(`${base}/sessions/${id}/history`).expect(200);
    expect(history.body.data.history).toEqual([
      expect.objectContaining({ role: 'assistant', content: 'Hello, synthetic visitor.' }),
      expect.objectContaining({ role: 'user', content: 'Move the box' }),
      expect.objectContaining({ role: 'assistant', content: 'Synthetic browser rejection.' })
    ]);
    expect(history.body.data.session.turnCount).toBe(2);
    expect(history.body.data.turns[1].sceneReceipt.status).toBe('rejected');
    await request(app).post(`${base}/sessions/${id}/turns/text`).send({ turnId, text: 'Move the box', sceneContext }).expect(409);
    await request(app).get(`${base}/family/sessions/${id}/history`).expect(404);
    const row = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
    expect(row.messages).toHaveLength(3);
    expect(row.messages.at(-1).content).toBe(receipt.message);
  });

  test('the shipped native OpenClaw adapter changes the same real Mongo note as Nestor UI', async () => {
    const server = createServer(app);
    const address = await listenLoopback(server);
    try {
      const adapterUrl = pathToFileURL(path.resolve(__dirname, '../../../integrations/openclaw/super-dad-memory/core-notes.js')).href;
      const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        const { createCoreNotesClient } = await import(process.argv[2]);
        const client = createCoreNotesClient({ baseUrl: process.argv[1] });
        const note = await client({ action: 'remember', text: 'Synthetic native adapter note' });
        const corrected = await client({ action: 'remember', id: note.id, text: 'Synthetic corrected native note' });
        console.log(JSON.stringify(corrected));
      `, `http://127.0.0.1:${address.port}`, adapterUrl], { windowsHide: true, timeout: 15000 });
      const note = JSON.parse(stdout);
      expect(note.authority).toBe('agentx.core');
      const listed = await request(app).post('/api/voice-personas/private/notes').send({ operation: 'list' }).expect(200);
      expect(listed.body.data.notes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: note.id, text: 'Synthetic corrected native note' })
      ]));
      await request(app).post('/api/voice-personas/private/notes').send({ operation: 'forget', id: note.id }).expect(200);
    } finally {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections?.(); });
    }
  });

  test('Core and Nestor UI share notes without an OpenClaw dependency', async () => {
    const base = '/api/voice-personas';
    const created = await request(app).post(`${base}/private/notes`).send({ operation: 'remember',
      text: 'Synthetic observatory preference', kind: 'preference' }).expect(200);
    const id = created.body.data.id;
    expect(created.body.data.authority).toBe('agentx.core');
    const native = await request(app).post('/api/consumers/nestor/v1/memory/notes').send({ action: 'search', query: 'observatory' }).expect(200);
    expect(native.body.data.notes).toEqual(expect.arrayContaining([expect.objectContaining({ id })]));
    const journal = '/api/consumers/nestor/v1/mail-journal';
    const filed = await request(app).post(journal).send({ action: 'record', threadId: 'synthetic-thread',
      occurredAt: new Date().toISOString(), summary: 'Synthetic observatory newsletter arrived' }).expect(200);
    expect(filed.body.data).toMatchObject({ authority: 'agentx.core', action: 'record', recorded: true });
    const recalled = await request(app).post(journal).send({ action: 'search', query: 'observatory' }).expect(200);
    expect(recalled.body.data.entries.map(entry => entry.threadId)).toEqual(['synthetic-thread']);
    // Mail digests never surface as memory notes.
    const notesAfter = await request(app).post('/api/consumers/nestor/v1/memory/notes').send({ action: 'search', query: 'newsletter' }).expect(200);
    expect(notesAfter.body.data.notes).toEqual([]);
    await request(app).post(journal).send({ action: 'delete' }).expect(400);
    const session = await request(app).post(`${base}/private/sessions`).send({ packId: 'personal_operator', backend: 'agentx' }).expect(201);
    // Selected context travels in the final user message; the system message is the same on every turn (#261).
    const sentMessages = () => executeForTest.mock.calls.at(-1)[0].messages;
    const selected = () => sentMessages().at(-1).content, wholePrompt = () => sentMessages().map(message => message.content).join('\n');
    await request(app).post(`${base}/private/sessions/${session.body.data.session.sessionId}/turns/text`).send({ text: 'observatory' }).expect(200);
    expect(selected()).toContain('Synthetic observatory preference');
    const personalSystem = sentMessages()[0].content;
    expect(personalSystem).not.toContain('Synthetic observatory preference');
    const family = await request(app).post(`${base}/sessions`).send({ packId: 'kidx_nestor', backend: 'agentx' }).expect(201);
    await request(app).post(`${base}/sessions/${family.body.data.session.sessionId}/turns/text`).send({ text: 'observatory' }).expect(200);
    expect(wholePrompt()).not.toContain('Synthetic observatory preference');
    const HouseholdProfile = require('../../models/HouseholdProfile');
    await HouseholdProfile.create([{ profileId: 'synthetic-a', displayName: 'Synthetic Alex', ageBand: 'school' },
      { profileId: 'synthetic-b', displayName: 'Synthetic Sam', ageBand: 'little' }]);
    try {
      await request(app).post(`${base}/private/sessions/${session.body.data.session.sessionId}/turns/text`).send({ text: 'Comment s’appellent mes enfants?' }).expect(200);
      const personal = selected();
      expect(personal).toContain('Synthetic Alex (âge scolaire)');
      expect(personal).toContain('Synthetic Sam (petite enfance)');
      expect(sentMessages()[0].content).toContain(KNOWN_UNKNOWN);
      expect(sentMessages()[0].content).toBe(personalSystem);
      await request(app).post(`${base}/sessions/${family.body.data.session.sessionId}/turns/text`).send({ text: 'Comment s’appellent les enfants?' }).expect(200);
      expect(wholePrompt()).not.toContain('Enfants de la maison');
      expect(wholePrompt()).not.toContain(KNOWN_UNKNOWN);
      // A parent-set birth date gives Super Dad the age and birthday; Famille and child projections keep the band only.
      const set = await request(app).post('/api/family/profiles/birth-date').send({ profileId: 'synthetic-a', birthDate: '2016-03-14' }).expect(200);
      expect(set.body.data.profile.birthDate).toBe('2016-03-14');
      expect((await request(app).post('/api/family/profiles/birth-date').send({ profileId: 'synthetic-a', birthDate: '2016-02-30' }).expect(400)).body.code)
        .toBe('FAMILY_PROFILE_BAD_BIRTH_DATE');
      const details = (await request(app).get('/api/family/profiles/details').expect(200)).body.data.profiles;
      expect(details.find(profile => profile.id === 'synthetic-a').birthDate).toBe('2016-03-14');
      const childProfiles = (await request(app).get('/api/family/profiles').expect(200)).body.data.profiles;
      expect(JSON.stringify(childProfiles)).not.toMatch(/birthDate|2016-03-14/);
      expect(JSON.stringify((await request(app).get('/api/family/room?profileId=synthetic-a').expect(200)).body.data)).not.toMatch(/birthDate|2016/);
      const age = ageInYears('2016-03-14', instanceToday());
      await request(app).post(`${base}/private/sessions/${session.body.data.session.sessionId}/turns/text`).send({ text: 'Quel âge a Synthetic Alex?' }).expect(200);
      const aged = wholePrompt();
      expect(aged).toContain(`Synthetic Alex (${age} ans, anniversaire le 14 mars)`);
      expect(aged).not.toContain('2016');
      await request(app).post(`${base}/sessions/${family.body.data.session.sessionId}/turns/text`).send({ text: 'Quel âge a Synthetic Alex?' }).expect(200);
      const familyPrompt = wholePrompt();
      expect(familyPrompt).not.toContain('anniversaire le 14 mars');
      expect(familyPrompt).not.toContain('2016');
      await request(app).post('/api/family/profiles/birth-date').send({ profileId: 'synthetic-a', birthDate: null }).expect(200);
      await request(app).post(`${base}/private/sessions/${session.body.data.session.sessionId}/turns/text`).send({ text: 'Quel âge a Synthetic Alex?' }).expect(200);
      expect(selected()).toContain('Synthetic Alex (âge scolaire)');
      expect(sentMessages()[0].content).toBe(personalSystem);
    } finally { await HouseholdProfile.deleteMany({ profileId: { $in: ['synthetic-a', 'synthetic-b'] } }); }
    await request(app).post(`${base}/private/notes`).send({ operation: 'forget', id }).expect(200);
    expect((await request(app).post(`${base}/private/notes`).send({ operation: 'list' })).body.data.notes.some(note => note.id === id)).toBe(false);
  });

  test('Nestor keeps one shopping list through MCP', async () => {
    const call = (id, args) => request(app).post('/mcp').send({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'shopping_list', arguments: args } }).expect(200);
    const tools = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' }).expect(200);
    expect(tools.body.result.tools.map(tool => tool.name)).toContain('shopping_list');
    await call(2, { action: 'add', items: ['Synthetic avocado', 'Synthetic lime'] });
    await call(3, { action: 'add', items: ['synthetic avocado'] });
    const listed = await call(4, { action: 'list' });
    expect(listed.body.result.structuredContent.items).toEqual(['Synthetic avocado', 'Synthetic lime']);
    const refused = await call(5, { action: 'add', items: [] });
    expect(refused.body.result.isError).toBe(true);
    // The desk and the Kids Room share the same list over HTTP.
    await request(app).post('/api/family/shopping/add').send({ items: ['Synthetic bread'] }).expect(200);
    const bought = await request(app).post('/api/family/shopping/bought').send({ items: ['synthetic lime'] }).expect(200);
    expect(bought.body.data.items).toEqual(['Synthetic avocado', 'Synthetic bread']);
    await request(app).post('/api/family/shopping/add').send({ items: [] }).expect(400);
  });

  test('mail capture stays a proposal over MCP until revision-bound human review accepts its wording and date', async () => {
    await PipelineTask.deleteMany({});
    const call = (name, args) => request(app).post('/mcp').send({ jsonrpc: '2.0', id: 84, method: 'tools/call', params: { name, arguments: args } });
    const captured = await call('add_personal_task', { title: 'A correspondent requested a call', origin: 'email', dueAt: '2030-01-02', note: 'Source: https://mail.google.com/mail/#all/synthetic' }).expect(200);
    const proposed = captured.body.result.structuredContent;
    expect(proposed).toMatchObject({ needsReview: true, lane: 'review' });
    expect((await call('list_personal_tasks', {})).body.result.structuredContent).toMatchObject({ count: 1, reviewCount: 1, categoryCounts: { email: 1 } });
    expect((await call('list_personal_tasks', { scope: 'active' })).body.result.structuredContent).toMatchObject({ count: 0, reviewCount: 1 });
    expect((await call('list_personal_tasks', { scope: 'review' })).body.result.structuredContent.tasks).toMatchObject([{ id: proposed.id }]);
    await request(app).post('/api/secretary/tasks/review').send({ ref: proposed.id, revision: proposed.revision, decision: 'accept', title: 'Arrange a call' }).expect(400);
    const accepted = await request(app).post('/api/secretary/tasks/review').send({ ref: proposed.id, revision: proposed.revision, decision: 'accept', title: 'Arrange a call', dueAt: null }).expect(200);
    expect(accepted.body.data.task).toMatchObject({ title: 'Arrange a call', dueAt: null, needsReview: false });
    await request(app).post('/api/secretary/tasks/review').send({ ref: proposed.id, revision: proposed.revision, decision: 'dismiss' }).expect(409);
    expect((await call('list_personal_tasks', {})).body.result.structuredContent.tasks).toMatchObject([{ id: proposed.id, title: 'Arrange a call' }]);
    await request(app).post('/api/family/chores/update').send({ ref: proposed.id, expectedRevision: 0, title: 'Forbidden' }).expect(404);
  });

  test('HTTP and MCP share personal tasks, while family approval uses the same canonical store', async () => {
    const created = await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic personal task' }).expect(201);
    const task = created.body.data.task;
    const listed = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'list_personal_tasks', arguments: {} } }).expect(200);
    expect(listed.body.result.structuredContent.tasks).toEqual(expect.arrayContaining([expect.objectContaining({ id: task.id })]));
    // Weekdays come from the server in the household zone, never from the model (#43):
    // 02:30Z on the 25th is still Thursday the 24th in America/Toronto.
    await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 5, method: 'tools/call',
      params: { name: 'update_personal_task', arguments: { ref: task.id, dueAt: '2026-09-25T02:30:00.000Z' } } }).expect(200);
    const dated = (await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 6, method: 'tools/call',
      params: { name: 'list_personal_tasks', arguments: {} } }).expect(200)).body.result.structuredContent;
    expect(dated.tasks.find(item => item.id === task.id)).toMatchObject({ dueLocal: 'jeudi 24 septembre', relevantUntilLocal: null });
    expect(dated.todayLocal).toMatch(/^[a-zé]+ \d{1,2} [a-zéû]+$/);
    const updated = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'update_personal_task', arguments: { ref: task.id, relevantUntil: '2020-01-01' } } }).expect(200);
    expect(updated.body.result.structuredContent).toMatchObject({ id: task.id, lane: 'expired' });
    const briefed = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'personal_briefing', arguments: {} } }).expect(200);
    expect(briefed.body.result.structuredContent.text).toContain('Activité passée : 1 dossier à vérifier');
    expect(briefed.body.result.structuredContent.sourceCoverage.mail).toBe('not_checked');
    await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'complete_personal_task', arguments: { ref: task.id } } }).expect(200);
    expect((await PipelineTask.findOne({ pipelineId: task.id })).status).toBe('done');

    const launched = await request(app).post('/api/family/launch').send({
      profile: { profileId: 'synthetic-child', displayName: 'Example child' },
      routines: [{ title: 'Synthetic family task' }]
    }).expect(201);
    const chore = launched.body.data.routines[0];
    expect(Number(chore.id)).toBe(Number(task.id) + 1);
    await request(app).post('/api/secretary/tasks/complete').send({ ref: chore.id }).expect(404);
    await request(app).post('/api/family/chores/check-in').send({ ref: chore.id, profileId: 'synthetic-child' }).expect(200);
    expect((await PipelineTask.findOne({ pipelineId: chore.id })).status).toBe('review');
    await request(app).post('/api/family/chores/approve').send({ ref: chore.id }).expect(200);
    expect((await PipelineTask.findOne({ pipelineId: chore.id })).status).toBe('done');
  });

  test('a date-only deadline stays on its household day through HTTP and MCP (#287)', async () => {
    const previousZone = process.env.PLANNING_TIME_ZONE;
    process.env.PLANNING_TIME_ZONE = 'America/Toronto';
    const mcp = (id, name, args) => request(app).post('/mcp').send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }).expect(200);
    const createdIds = [];
    try {
      // Date-only create through HTTP: stored as the end of the household day,
      // not midnight of the UTC day.
      const created = await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic date-only', dueAt: '2026-10-04' }).expect(201);
      const httpTask = created.body.data.task;
      createdIds.push(httpTask.id);
      expect(httpTask.dueAt).toBe('2026-10-05T03:59:59.999Z'); // 23:59:59.999 EDT.
      // Date-only create through MCP: the same instant, with the local weekday.
      const mcpCreated = await mcp(1, 'add_personal_task', { title: 'Synthetic mcp date-only', dueAt: '2026-10-04' });
      const mcpTaskId = mcpCreated.body.result.structuredContent.id;
      createdIds.push(mcpTaskId);
      expect(mcpCreated.body.result.structuredContent.dueAt).toBe('2026-10-05T03:59:59.999Z');
      const listed = (await mcp(2, 'list_personal_tasks', { limit: 100 })).body.result.structuredContent;
      const mcpRow = listed.tasks.find(item => item.id === mcpTaskId);
      expect(mcpRow.dueLocal).toBe('dimanche 4 octobre');
      // Date-only update through HTTP moves the same task to another household day.
      const updated = await request(app).post('/api/secretary/tasks/update').send({ ref: httpTask.id, dueAt: '2026-11-01' }).expect(200);
      expect(updated.body.data.task.dueAt).toBe('2026-11-02T04:59:59.999Z'); // 23:59:59.999 EST.
      // Date-only update through MCP lands on the spring-forward boundary day.
      const mcpUpdated = await mcp(3, 'update_personal_task', { ref: mcpTaskId, dueAt: '2026-03-08' });
      expect(mcpUpdated.body.result.structuredContent.dueAt).toBe('2026-03-09T03:59:59.999Z');
      // A full ISO datetime with an explicit offset keeps its exact instant.
      const offsetTask = (await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic offset', dueAt: '2026-10-03T23:59:00-04:00' }).expect(201)).body.data.task;
      createdIds.push(offsetTask.id);
      expect(offsetTask.dueAt).toBe('2026-10-04T03:59:00.000Z');
      const offsetMcp = await mcp(4, 'update_personal_task', { ref: offsetTask.id, dueAt: '2026-10-04T05:00:00.000Z' });
      expect(offsetMcp.body.result.structuredContent.dueAt).toBe('2026-10-04T05:00:00.000Z');
      // An invalid date-only deadline is rejected on both paths, never stored.
      const badHttp = await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic bad date', dueAt: '2026-13-40' }).expect(400);
      expect(badHttp.body.code).toBe('SECRETARY_BAD_DUE_DATE');
      const badMcp = await mcp(5, 'add_personal_task', { title: 'Synthetic bad date mcp', dueAt: '2026-13-40' });
      expect(badMcp.body.result.isError).toBe(true);
      expect(badMcp.body.result.structuredContent.error).toBe('SECRETARY_BAD_DUE_DATE');
      const badUpdate = await request(app).post('/api/secretary/tasks/update').send({ ref: httpTask.id, dueAt: 'soon' }).expect(400);
      expect(badUpdate.body.code).toBe('SECRETARY_BAD_DUE_DATE');
      // The date-only deadline still projects onto its own household day in the list.
      const relisted = (await mcp(6, 'list_personal_tasks', { limit: 100 })).body.result.structuredContent;
      expect(relisted.tasks.find(item => item.id === httpTask.id).dueLocal).toBe('dimanche 1 novembre');
    } finally {
      if (previousZone === undefined) delete process.env.PLANNING_TIME_ZONE;
      else process.env.PLANNING_TIME_ZONE = previousZone;
      await PipelineTask.deleteMany({ pipelineId: { $in: createdIds } });
    }
  });

  test('a completed native stream with open HTTP persists its answer and permits a same-session follow-up', async () => {
    const { createAgentClient } = jest.requireActual('../../surfaces/household/conversation-agent');
    const runIds = ['resp_22222222-2222-4222-8222-222222222222', 'resp_33333333-3333-4333-8333-333333333333'];
    const replies = ['Une tâche reçue.', 'Dans la même conversation.'];
    const requests = [], releases = [];
    const row = data => Buffer.from('data: ' + JSON.stringify(data) + '\n\n');
    const native = createAgentClient({
      env: { OPENCLAW_GATEWAY_URL: 'http://openclaw.example.test', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' },
      settleMs: 0, progressMs: 25, streamGraceMs: 5, streamDrainMs: 20,
      continuity: async ({ runId }) => ({
        answer: { status: 'ready', runId, text: replies[runIds.indexOf(runId)] },
        run: { runId, model: 'synthetic-native' }, receipts: [{ runId, tool: 'list_personal_tasks', status: 'verified', observed: true }]
      }),
      fetchImpl: async (_url, options) => {
        const runId = runIds[requests.length];
        requests.push(JSON.parse(options.body));
        return { ok: true, body: (async function* () {
          yield row({ type: 'response.created', response: { id: runId } });
          yield row({ type: 'response.completed', response: { id: runId } });
          await new Promise(resolve => {
            releases.push(resolve);
            options.signal.addEventListener('abort', resolve, { once: true });
          });
        })() };
      }
    });
    useNativeFixture();
    agentForTest.mockImplementationOnce(native).mockImplementationOnce(native);
    try {
      const base = '/api/voice-personas/private/sessions';
      const id = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'openclaw' }).expect(201)).body.data.session.sessionId;
      const first = (await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Regarde mes tâches.' }).expect(200)).body.data;
      expect(first.reply.text).toBe(replies[0]);
      expect(first.tools.receipts).toEqual([{ runId: runIds[0], tool: 'list_personal_tasks', status: 'verified', observed: true }]);
      const history = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      expect(history.history.map(message => message.content)).toEqual(['Regarde mes tâches.', replies[0]]);
      expect(requests).toHaveLength(1);
      await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Et ensuite ?' }).expect(200);
      const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      expect(resumed.session.turnCount).toBe(2);
      expect(resumed.history.map(message => message.content)).toEqual(['Regarde mes tâches.', replies[0], 'Et ensuite ?', replies[1]]);
      expect(requests).toHaveLength(2);
      expect(requests[1].input).toHaveLength(1);
    } finally { releases.forEach(release => release()); }
  });

  test('a previously observed answer persists through HTTP when the final native observation fails', async () => {
    const { createAgentClient } = jest.requireActual('../../surfaces/household/conversation-agent');
    const runId = 'resp_44444444-4444-4444-8444-444444444444';
    const reply = 'Trois tâches reçues.';
    let reads = 0, requests = 0, release;
    const native = createAgentClient({
      env: { OPENCLAW_GATEWAY_URL: 'http://openclaw.example.test', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' },
      settleMs: 0, progressMs: 5, streamGraceMs: 20, streamDrainMs: 20,
      continuity: async () => {
        if (++reads > 1) throw new Error('Synthetic continuity unavailable');
        return { answer: { status: 'ready', runId, text: reply },
          run: { runId, model: 'old-attempt', provider: 'old-provider' },
          receipts: [{ runId, tool: 'list_personal_tasks', status: 'verified', observed: true }] };
      },
      fetchImpl: async (_url, options) => {
        requests++;
        return { ok: true, body: (async function* () {
          yield Buffer.from('data: ' + JSON.stringify({ type: 'response.created', response: { id: runId } }) + '\n\n');
          await new Promise(resolve => { release = resolve; options.signal.addEventListener('abort', resolve, { once: true }); });
        })() };
      }
    });
    useNativeFixture();
    agentForTest.mockImplementationOnce(native);
    try {
      const base = '/api/voice-personas/private/sessions';
      const id = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'openclaw' }).expect(201)).body.data.session.sessionId;
      const turn = (await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Regarde mes tâches.' }).expect(200)).body.data;
      expect(turn.reply.text).toBe(reply);
      expect(turn.tools).toMatchObject({ status: 'unavailable', run: null, receipts: [] });
      expect(turn.model).toEqual({ model: '', hostKey: '' });
      const canonical = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
      expect(canonical.messages[1].turn.model).toBe('');
      const history = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      expect(history.history.map(message => message.content)).toEqual(['Regarde mes tâches.', reply]);
      expect(history.session.turnCount).toBe(1);
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(requests).toBe(1);
    } finally { release?.(); }
  });

  test('a real partial native projection preserves verified text and fresh capsules through HTTP and Mongo', async () => {
    const { createAgentClient } = jest.requireActual('../../surfaces/household/conversation-agent');
    const { createNestorClient } = jest.requireActual('../../surfaces/household/personal-continuity');
    const fixture = spawn(process.execPath, [path.resolve(__dirname, '../helpers/native-continuity-server.mjs')],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let release, stderr = '';
    fixture.stderr.on('data', chunk => { stderr += chunk; });
    try {
      const port = await new Promise((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => reject(new Error('Native fixture did not start: ' + stderr)), 5000);
        fixture.once('exit', code => { clearTimeout(timer); reject(new Error(`Native fixture exited ${code}: ${stderr}`)); });
        fixture.stdout.on('data', chunk => {
          output += chunk;
          if (output.includes('\n')) { clearTimeout(timer); resolve(JSON.parse(output.split('\n')[0]).port); }
        });
      });
      const env = { OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${port}`, OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' };
      const read = createNestorClient({ env });
      const projections = [];
      let requests = 0;
      const runId = 'resp_66666666-6666-4666-8666-666666666666';
      const native = createAgentClient({ env, settleMs: 0, progressMs: 5, streamGraceMs: 120, streamDrainMs: 30,
        continuity: async (...args) => { const projection = await read(...args); projections.push(projection); return projection; },
        fetchImpl: async (_url, options) => {
          requests++;
          return { ok: true, body: (async function* () {
            yield Buffer.from('data: ' + JSON.stringify({ type: 'response.created', response: { id: runId } }) + '\n\n');
            // The fallback bounds a deliberately held stream even on the red baseline.
            await new Promise(resolve => {
              const timer = setTimeout(resolve, 500);
              release = () => { clearTimeout(timer); resolve(); };
              options.signal.addEventListener('abort', release, { once: true });
            });
            yield Buffer.from('data: ' + JSON.stringify({ type: 'response.completed', response: { id: runId } }) + '\n\n');
          })() };
        }
      });
      useNativeFixture();
      agentForTest.mockImplementationOnce(native);
      const base = '/api/voice-personas/private/sessions';
      const id = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'openclaw' }).expect(201)).body.data.session.sessionId;
      const response = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Regarde mes tâches.' }).expect(200);
      const turn = response.body.data;
      expect(turn.reply.text).toBe('Trois tâches vérifiées.');
      expect(turn.model).toEqual({ model: '', hostKey: '' });
      expect(turn.tools.status).toBe('observed');
      expect(turn.tools.run).toEqual(projections.at(-1).run);
      expect(turn.tools.receipts).toEqual(projections.at(-1).receipts);
      expect(turn.tools.receipts[0].tool).toBe('personal_memory');
      expect(projections[0].answer.status).toBe('ready');
      expect(projections.at(-1).answerObservation).toMatchObject({ reason: 'read_failed', runId });
      expect(projections.at(-1).answer.status).toBe('unavailable');
      const history = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      expect(history.history.map(message => message.content)).toEqual(['Regarde mes tâches.', 'Trois tâches vérifiées.']);
      expect(history.session.turnCount).toBe(1);
      const canonical = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
      expect(canonical.messages).toHaveLength(2);
      expect(canonical.messages[1].turn.model).toBe('');
      expect(requests).toBe(1);
      expect(projections.length).toBeGreaterThanOrEqual(2);
    } finally {
      release?.();
      if (fixture.exitCode === null) {
        const exited = once(fixture, 'exit'); fixture.kill('SIGTERM'); await exited;
      }
    }
  });

  test('an invalidated final-answer grace keeps the HTTP turn open until real completion', async () => {
    const { createAgentClient } = jest.requireActual('../../surfaces/household/conversation-agent');
    const runId = 'resp_55555555-5555-4555-8555-555555555555';
    const reply = 'Réponse finale vérifiée.';
    let finish, invalidated, reads = 0, requests = 0, released = false, aborted = false;
    const held = new Promise(resolve => { finish = resolve; });
    const invalidSeen = new Promise(resolve => { invalidated = resolve; });
    const row = data => Buffer.from('data: ' + JSON.stringify(data) + '\n\n');
    const native = createAgentClient({
      env: { OPENCLAW_GATEWAY_URL: 'http://openclaw.example.test', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' },
      settleMs: 0, progressMs: 3, streamGraceMs: 30, streamDrainMs: 20,
      continuity: async () => {
        if (released) return { answer: { status: 'ready', runId, text: reply }, run: { runId, model: 'synthetic-native' },
          receipts: [{ runId, tool: 'list_personal_tasks', status: 'verified', observed: true }] };
        if (++reads === 1) return { answer: { status: 'ready', runId, text: 'Réponse périmée.' } };
        invalidated();
        return { answer: { status: 'unavailable', runId } };
      },
      fetchImpl: async (_url, options) => {
        requests++;
        options.signal.addEventListener('abort', () => { aborted = true; finish(); }, { once: true });
        return { ok: true, body: (async function* () {
          yield row({ type: 'response.created', response: { id: runId } });
          await held;
          yield row({ type: 'response.completed', response: { id: runId } });
        })() };
      }
    });
    useNativeFixture();
    agentForTest.mockImplementationOnce(native);
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', backend: 'openclaw' }).expect(201)).body.data.session.sessionId;
    let response;
    const turn = request(app).post(`${base}/${id}/turns/text`).send({ text: 'Regarde mes tâches.' }).then(value => { response = value; });
    try {
      await invalidSeen;
      await new Promise(resolve => setTimeout(resolve, 220));
      expect(response).toBeUndefined();
      expect(aborted).toBe(false);
      released = true; finish(); await turn;
      expect(response.status).toBe(200);
      expect(response.body.data.reply.text).toBe(reply);
      const history = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      expect(history.history.map(message => message.content)).toEqual(['Regarde mes tâches.', reply]);
      expect(history.session.turnCount).toBe(1);
      expect(requests).toBe(1);
      const canonical = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
      expect(canonical.messages).toHaveLength(2);
      expect(canonical.messages[1].content).toBe(reply);
    } finally { released = true; finish(); await turn; }
  });

  test('an opened personal conversation shows every saved turn, not only the model window', async () => {
    const base = '/api/voice-personas';
    const created = await request(app).post(`${base}/private/sessions`).send({ packId: 'personal_operator', backend: 'agentx' }).expect(201);
    const id = created.body.data.session.sessionId;
    const inputs = Array.from({ length: 6 }, (_, index) => `Synthetic input ${index + 1}`);
    for (const text of inputs) await request(app).post(`${base}/private/sessions/${id}/turns/text`).send({ text }).expect(200);
    const { data } = (await request(app).get(`${base}/private/sessions/${id}/history`).expect(200)).body;
    expect(data.turns.map(turn => turn.inputText)).toEqual(inputs);
    expect(data.history.filter(message => message.role === 'user').map(message => message.content)).toEqual(inputs.slice(-4));
    expect(data.policy).toMatchObject({ maximumMessages: 8, maximumDisplayedTurns: 500 });
  });

  test('persists and resumes a personal conversation without exposing it through child routes', async () => {
    const base = '/api/voice-personas';
    const created = await request(app).post(`${base}/private/sessions`).send({
      packId: 'personal_operator', backend: 'agentx', label: 'Synthetic private conversation'
    }).expect(201);
    const id = created.body.data.session.sessionId;
    const turn = await request(app).post(`${base}/private/sessions/${id}/turns/text`).send({ text: 'Synthetic private input' }).expect(200);
    expect(turn.body.data.reply.text).toBe('Synthetic response');
    expect(turn.body.data.speaker).toMatchObject({ agentId: 'main', personaId: 'nestor', personaVersion: 1, name: 'Nestor · Majordome' });
    expect(turn.body.data.reply.speaker).toEqual(turn.body.data.speaker);
    // The weather reader is available even on an unrelated turn. No
    // service should be called merely because the tool is offered.
    expect(turn.body.data.tools).toMatchObject({
      status: 'observed', authority: 'agentx/core', offered: ['source_read'], receipts: []
    });
    const canonical = await Conversation.findOne({ 'surfaceSession.sessionId': id }).lean();
    expect(canonical.messages.map(message => message.content)).toEqual(['Synthetic private input', 'Synthetic response']);
    expect(canonical.surfaceSession.turnCount).toBe(1);
    expect(canonical.messages[1].turn.speaker).toEqual(turn.body.data.speaker);
    expect(canonical.messages[1].turn.performedBy).toEqual([{ agentId: 'main', runId: null }]);
    expect(canonical.messages[1].turn.voice).toEqual({ provider: turn.body.data.reply.speech.provider, voice: turn.body.data.reply.speech.voice });
    await request(app).get(`/api/history/${canonical._id}`).expect(404);
    const history = await request(app).get(`${base}/private/sessions/${id}/history`).expect(200);
    expect(history.body.data.policy.historyAuthority).toBe('agentx.core.conversations');
    expect(history.body.data.turns[0]).toMatchObject({ speaker: turn.body.data.speaker,
      performedBy: [{ agentId: 'main', runId: null }], voice: canonical.messages[1].turn.voice });
    expect(history.body.data.history).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'Synthetic private input' }),
      expect.objectContaining({ role: 'assistant', content: 'Synthetic response' })
    ]));
    const recent = await request(app).get(`${base}/private/sessions/recent`).expect(200);
    expect(recent.body.data.sessions.some(session => session.sessionId === id)).toBe(true);
    await request(app).post(`${base}/private/sessions/${id}/turns/text`).send({ text: 'Synthetic follow-up' }).expect(200);
    expect(executeForTest.mock.calls.at(-1)[0].messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'user', content: 'Synthetic private input' })
    ]));
    const calls = executeForTest.mock.calls.length;
    await request(app).get(`${base}/family/sessions/${id}/history`).expect(404);
    await request(app).post(`${base}/sessions/${id}/turns/text`).send({ text: 'Synthetic child attempt' }).expect(403);
    await request(app).post(`${base}/sessions`).send({ packId: 'personal_operator' }).expect(403);
    expect(executeForTest).toHaveBeenCalledTimes(calls);
  });

  test('family Nestor reads the Kids Room routines and keeps a child idea for the parent (#41, #13)', async () => {
    await request(app).post('/api/family/launch').send({
      profile: { profileId: 'idea-child', displayName: 'Synthetic idea child' },
      routines: [{ title: 'Synthetic feed the fish', cadence: 'daily' }]
    }).expect(201);
    await request(app).post('/api/secretary/tasks').send({ title: 'Synthetic adult-only errand' });
    const base = '/api/voice-personas/family/sessions';
    const id = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    await request(app).post(`${base}/${id}/turns/text`).send({ text: "Qu'est-ce que je dois faire aujourd'hui?" }).expect(200);
    const prompt = executeForTest.mock.calls.at(-1)[0].messages.map(message => message.content).join('\n');
    expect(prompt).toContain('Synthetic idea child : à faire : Synthetic feed the fish');
    expect(prompt).not.toContain('Synthetic adult-only errand');
    expect(prompt).not.toContain('has been saved for Dad');
    // Routines and the capture receipt are this turn's reference data; the family system message never changes (#261).
    const familySystem = executeForTest.mock.calls.at(-1)[0].messages[0].content;
    expect(familySystem).not.toContain('Synthetic feed the fish');
    expect(executeForTest.mock.calls.at(-1)[0].messages.at(-1).content).toContain('Synthetic idea child : à faire : Synthetic feed the fish');

    const personalBefore = await PipelineTask.countDocuments({ service: 'personal' });
    await request(app).post(`${base}/${id}/turns/text`).send({ text: "J'ai une idée : une cabane dans l'arbre" }).expect(200);
    expect(executeForTest.mock.calls.at(-1)[0].messages.at(-1).content).toContain('an idea and it has been saved in the parent review inbox');
    expect(executeForTest.mock.calls.at(-1)[0].messages[0].content).toBe(familySystem);
    const idea = await PlanningItem.findOne({ type: 'idea', tags: 'origin:family' }).lean();
    expect(idea).toMatchObject({ status: 'inbox', summary: "J'ai une idée : une cabane dans l'arbre" });
    expect(idea.tags).toEqual(expect.arrayContaining(['origin:family', 'kind:idea']));
    expect(await PipelineTask.countDocuments({ service: 'personal' })).toBe(personalBefore);

    const listed = (await request(app).get('/api/family/ideas').expect(200)).body.data.ideas;
    expect(listed.find(entry => entry.id === String(idea._id))).toMatchObject({ origin: 'family', kind: 'idea', status: 'inbox' });
    const promoted = (await request(app).post(`/api/family/ideas/${idea._id}/promote`).send({ targetType: 'personal' }).expect(201)).body.data;
    expect(await PipelineTask.findOne({ pipelineId: promoted.task.pipelineId }).lean()).toMatchObject({ service: 'personal', source: 'planning-idea' });
    expect((await request(app).post(`/api/family/ideas/${idea._id}/promote`).send({ targetType: 'personal' }).expect(409)).body.code).toBe('IDEA_ALREADY_REVIEWED');
    expect((await PlanningItem.findById(idea._id).lean()).promotedTask).toEqual({ kind: 'personal', pipelineId: promoted.task.pipelineId });
  });

  test('a current finding from the archive catch-up lands once in the idea inbox for Dad (#130)', async () => {
    const finding = { kind: 'action', text: 'Synthetic: return the signed form', due: '2026-10-09',
      gmailUrl: 'https://mail.google.com/mail/u/0/#all/abcdef1234567890', key: 'a'.repeat(32) };
    const first = await request(app).post('/api/secretary/catchup/proposals').send(finding).expect(201);
    expect(first.body.data.idea).toMatchObject({ origin: 'secretary', kind: 'reminder', status: 'inbox' });
    expect(first.body.data.idea.text).toBe('Action : Synthetic: return the signed form (échéance : 2026-10-09) — https://mail.google.com/mail/u/0/#all/abcdef1234567890');
    const again = await request(app).post('/api/secretary/catchup/proposals').send(finding).expect(200);
    expect(again.body.data).toMatchObject({ duplicate: true, idea: { id: first.body.data.idea.id } });
    expect(await PlanningItem.countDocuments({ type: 'idea', tags: `source:catchup-${'a'.repeat(32)}` })).toBe(1);
    const fact = await request(app).post('/api/secretary/catchup/proposals')
      .send({ kind: 'memory', text: 'Synthetic dated fact', key: 'b'.repeat(32), gmailUrl: 'javascript:alert(1)' }).expect(201);
    expect(fact.body.data.idea).toMatchObject({ kind: 'idea', text: 'À retenir : Synthetic dated fact' });
    expect(fact.body.data.idea.memory).toBe(true);
    expect((await request(app).post(`/api/family/ideas/${first.body.data.idea.id}/promote`).send({ targetType: 'memory' }).expect(400)).body.code).toBe('IDEA_NOT_A_FACT');
    const remembered = (await request(app).post(`/api/family/ideas/${fact.body.data.idea.id}/promote`).send({ targetType: 'memory' }).expect(201)).body.data;
    expect(remembered.idea).toMatchObject({ status: 'promoted', promotedTask: { kind: 'memory' } });
    const notes = (await request(app).post('/api/voice-personas/private/notes').send({ operation: 'list' }).expect(200)).body.data.notes;
    expect(notes.map(note => note.text)).toContain('Synthetic dated fact');
    expect((await request(app).post('/api/secretary/catchup/proposals').send({ ...finding, kind: 'send' }).expect(400)).body.code).toBe('CATCHUP_PROPOSAL_BAD_KIND');
    expect((await request(app).post('/api/secretary/catchup/proposals').send({ ...finding, key: 'x' }).expect(400)).body.code).toBe('CATCHUP_PROPOSAL_BAD_KEY');
  });

  test('a family math question streams its picture first and Nestor answers without waiting for inference (#131)', async () => {
    const base = '/api/voice-personas/family/sessions';
    const id = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    const inferencesBefore = executeForTest.mock.calls.length;
    const streamed = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Nestor, combien font 8 + 5 ?', stream: true })
      .buffer(true).parse(ndjson).expect(200);
    const events = streamed.body.split('\n').filter(Boolean).map(line => JSON.parse(line));
    expect(events[0]).toEqual({ type: 'scene', scene: { schema: 'agentx.math-scene.v1', kind: 'add', a: 8, b: 5 } });
    expect(events.at(-1).type).toBe('done');
    expect(events.at(-1).data.reply.text).toBe('8 plus 5, ça fait 13 ! Regarde : 2 cubes orange complètent la dizaine, et il en reste 3.');
    expect(events.at(-1).data.reply.language).toBe('fr');
    expect(events.at(-1).data.routing.tier).toBe('deterministic');
    expect(executeForTest.mock.calls.length).toBe(inferencesBefore);

    const plain = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Raconte une histoire', stream: true })
      .buffer(true).parse(ndjson).expect(200);
    expect(plain.body).not.toContain('"type":"scene"');

    // The mask's receipt is kept once on that turn; the picture is recomputed from the recorded question.
    const traceId = events.at(-1).data.traceId;
    const receipt = (await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId, status: 'applied' }).expect(200)).body.data;
    expect(receipt).toMatchObject({ duplicate: false, receipt: { schema: 'agentx.math-scene.v1', kind: 'add', a: 8, b: 5, status: 'applied' } });
    expect((await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId, status: 'applied' }).expect(200)).body.data.duplicate).toBe(true);
    expect((await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId, status: 'rejected', reason: 'no-face' }).expect(409)).body.code).toBe('MATH_RECEIPT_CONFLICT');
    const plainTrace = plain.body.split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1).data.traceId;
    expect((await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId: plainTrace, status: 'applied' }).expect(409)).body.code).toBe('MATH_RECEIPT_NO_PICTURE');
    expect((await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId, status: 'shown' }).expect(400)).body.code).toBe('MATH_RECEIPT_INVALID');
    // The parent journal sees which picture was drawn on the child's screen (#168).
    const journal = (await request(app).get('/api/voice-personas/audit/recent?childSafe=true&limit=10').expect(200)).body.data.audit;
    expect(journal.find(row => row.traceId === traceId).sceneReceipt).toMatchObject({ kind: 'add', a: 8, b: 5, status: 'applied' });
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Explique les cubes orange.' }).expect(200);
    const followUp = executeForTest.mock.calls.at(-1)[0].messages.at(-1).content;
    expect(followUp).toContain('Earlier math picture in this Family conversation');
    expect(followUp).toContain('"kind":"add","a":8,"b":5');
    expect(followUp).toContain('browser reported that the renderer applied this picture');
  });

  test('Family subtraction voice transcripts use a same-session follow-up and retain the renderer receipt', async () => {
    const base = '/api/voice-personas/family/sessions';
    const create = async () => (await request(app).post(base).send({
      packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx'
    }).expect(201)).body.data.session.sessionId;
    const id = await create();
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    const ask = async (sessionId, text) => {
      const response = await request(app).post(base + '/' + sessionId + '/turns/text').send({ text, stream: true, channel: 'voice' })
        .buffer(true).parse(ndjson).expect(200);
      return response.body.split('\n').filter(Boolean).map(JSON.parse);
    };
    const inferencesBefore = executeForTest.mock.calls.length;
    const first = await ask(id, 'Montre-moi 10 moins 7');
    const follow = await ask(id, 'Et avec 9?');
    const scene = { schema: 'agentx.math-scene.v1', kind: 'subtract', a: 9, b: 7 };
    expect(first[0]).toEqual({ type: 'scene', scene: { ...scene, a: 10 } });
    expect(follow[0]).toEqual({ type: 'scene', scene });
    expect(follow.at(-1).data.reply.text).toMatch(/^9 moins 7, ça fait 2/);
    expect(follow.at(-1).data.routing.tier).toBe('deterministic');
    expect(executeForTest.mock.calls.length).toBe(inferencesBefore);
    const traceId = follow.at(-1).data.traceId;
    const receipt = (await request(app).post('/api/family/math-receipts').send({ sessionId: id, traceId, status: 'applied' }).expect(200)).body.data;
    expect(receipt.receipt).toMatchObject({ ...scene, status: 'applied' });
    expect((await ask(await create(), 'Et avec 9?')).some(row => row.type === 'scene')).toBe(false);
    await ask(id, 'Raconte une histoire');
    expect((await ask(id, 'Et avec 9?')).some(row => row.type === 'scene')).toBe(false);
  });

  test('the family lane runs new Family conversations on Core inference with their Core features; spoken turns use the voice task (#261)', async () => {
    const names = ['HOUSEHOLD_FAMILY_TOOLS', 'HOUSEHOLD_FAMILY_CONVERSATION_BACKEND', 'HOUSEHOLD_VOICE_TASK', 'OPENCLAW_GATEWAY_URL', 'OPENCLAW_GATEWAY_TOKEN'];
    const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
    for (const name of names) delete process.env[name];
    Object.assign(process.env, { OPENCLAW_GATEWAY_URL: 'http://openclaw.example.test', OPENCLAW_GATEWAY_TOKEN: 'synthetic-token' });
    const originalFetch = global.fetch;
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).startsWith('http://openclaw.example.test/')) return originalFetch(url, options);
      return new Response(JSON.stringify({ ok: true, authority: 'openclaw.nestor', operation: 'agents',
        agents: [{ id: 'main', name: 'Main' }, { id: 'family', name: 'Family' }] }), { headers: { 'Content-Type': 'application/json' } });
    });
    const base = '/api/voice-personas/sessions', family = { packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' };
    const create = async (path, body) => (await request(app).post(path).send(body).expect(201)).body.data.session;
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    const lastInference = () => executeForTest.mock.calls.at(-1)[0];
    try {
      // Unset: the general engine, as before.
      const native = await create(base, family);
      expect(native.backend).toBe('openclaw');
      process.env.HOUSEHOLD_FAMILY_CONVERSATION_BACKEND = 'agentx';
      // New family conversations take the lane, whatever the page asked for; Super Dad does not.
      const direct = await create(base, { ...family, backend: 'openclaw' });
      expect(direct).toMatchObject({ backend: 'agentx', agentId: 'family' });
      expect((await create(base, { packId: 'kidx_reader' })).backend).toBe('agentx');
      expect((await create('/api/voice-personas/family/sessions', family)).backend).toBe('agentx');
      expect((await create('/api/voice-personas/private/sessions', { packId: 'personal_operator', scopeId: 'personal' })).backend).toBe('openclaw');

      // A conversation that already exists keeps its backend: no turn is replayed on the other one.
      const nativeRuns = agentForTest.mock.calls.length;
      let inferences = executeForTest.mock.calls.length;
      await request(app).post(`${base}/${native.sessionId}/turns/text`).send({ text: 'Raconte une histoire', channel: 'voice' }).expect(200);
      expect(agentForTest.mock.calls.length).toBe(nativeRuns + 1);
      expect(executeForTest.mock.calls.length).toBe(inferences);

      const turn = body => request(app).post(`${base}/${direct.sessionId}/turns/text`).send(body);
      const spoken = await turn({ text: 'Pourquoi le ciel est bleu?', channel: 'voice', stream: true }).buffer(true).parse(ndjson).expect(200);
      expect(lastInference()).toMatchObject({ taskType: 'voice_persona_chat', think: false, stream: true, callerDetail: 'agentx-household/kidx_nestor/family' });
      expect(spoken.body.split('\n').filter(Boolean).map(line => JSON.parse(line)).at(-1).data)
        .toMatchObject({ routing: { tier: 'router' }, tools: { status: 'observed', offered: ['family_kitchen_timer', 'family_open_view'], receipts: [] }, session: { backend: 'agentx' } });
      await turn({ text: 'Pourquoi la mer est salée?' }).expect(200);
      expect(lastInference()).toMatchObject({ taskType: 'nestor_answer_light', think: false, stream: false });
      process.env.HOUSEHOLD_VOICE_TASK = 'quick_chat';
      await turn({ text: 'Et la pluie?', channel: 'voice' }).expect(200);
      expect(lastInference().taskType).toBe('quick_chat');
      delete process.env.HOUSEHOLD_VOICE_TASK;

      // Core owns the family features, so they work without the native agent: routines, idea and
      // reminder capture, the math picture and animal sounds.
      await request(app).post('/api/family/launch').send({ profile: { profileId: 'lane-child', displayName: 'Synthetic lane child' },
        routines: [{ title: 'Synthetic water the plant', cadence: 'daily' }] }).expect(201);
      await turn({ text: "Qu'est-ce que je dois faire aujourd'hui?", channel: 'voice' }).expect(200);
      expect(lastInference().messages.at(-1).content).toContain('Synthetic lane child : à faire : Synthetic water the plant');
      await turn({ text: "J'ai une idée : un potager sur le balcon", channel: 'voice' }).expect(200);
      expect(lastInference().messages.at(-1).content).toContain('an idea and it has been saved in the parent review inbox');
      expect((await PlanningItem.findOne({ type: 'idea', summary: "J'ai une idée : un potager sur le balcon" }).lean()).tags)
        .toEqual(expect.arrayContaining(['origin:family', 'kind:idea']));
      await turn({ text: 'Rappelle-moi de nourrir le poisson demain', channel: 'voice' }).expect(200);
      expect(lastInference().messages.at(-1).content).toContain('a reminder and it has been saved in the parent review inbox');
      expect((await PlanningItem.findOne({ type: 'idea', summary: 'Rappelle-moi de nourrir le poisson demain' }).lean()).tags)
        .toEqual(expect.arrayContaining(['origin:family', 'kind:reminder']));
      inferences = executeForTest.mock.calls.length;
      const math = await turn({ text: 'Nestor, combien font 8 + 5 ?', channel: 'voice', stream: true }).buffer(true).parse(ndjson).expect(200);
      expect(JSON.parse(math.body.split('\n')[0])).toEqual({ type: 'scene', scene: { schema: 'agentx.math-scene.v1', kind: 'add', a: 8, b: 5 } });
      expect(executeForTest.mock.calls.length).toBe(inferences);
      process.env.HOUSEHOLD_FAMILY_TOOLS = 'get_sound';
      const beforeSound = executeForTest.mock.calls.length;
      const soundTurn = { text: 'Quel bruit fait la vache?', channel: 'voice', soundPlayback: true, turnId: require('node:crypto').randomUUID() };
      executeForTest.mockResolvedValueOnce({ ok: true, body: { message: { tool_calls: [{ function: { name: 'get_sound', arguments: { query: 'cow', play: true } } }] } }, metadata: {} })
        .mockResolvedValueOnce({ ok: true, body: { response: 'Écoute la vache.' }, metadata: {} });
      const cow = (await turn(soundTurn).expect(200)).body.data;
      expect(cow.sound).toMatchObject({ id: 'cow', play: 'after-reply' });
      expect(cow.reply.text).toBe('Écoute la vache.');
      expect(cow.tools.receipts).toEqual([expect.objectContaining({ tool: 'get_sound', soundId: 'cow', turnId: soundTurn.turnId })]);
      const duplicate = (await turn(soundTurn).expect(202)).body.data;
      expect(duplicate.replayed).toBe(false);
      expect(duplicate.sound).toBeUndefined();
      expect(executeForTest.mock.calls.length).toBe(beforeSound + 2);
      expect(agentForTest.mock.calls.length).toBe(nativeRuns + 1);
    } finally {
      fetchMock.mockRestore();
      for (const name of names) { if (previous[name] === undefined) delete process.env[name]; else process.env[name] = previous[name]; }
    }
  });

  test('Kids Room and Lecture conversations carry the Nestor personality, so his instance voice reads the reply (#261)', async () => {
    const previous = process.env.HOUSEHOLD_PERSONA_VOICES;
    process.env.HOUSEHOLD_PERSONA_VOICES = JSON.stringify({ nestor: 'voxcpm|synthetic_voice' });
    const base = '/api/voice-personas/sessions';
    try {
      for (const packId of ['kidx_nestor', 'kidx_reader']) {
        // The request both pages send.
        const session = (await request(app).post(base).send({ packId, scopeId: 'family', modeId: '', personaId: 'nestor' }).expect(201)).body.data.session;
        expect(session.persona).toMatchObject({ id: 'nestor', voice: { provider: 'voxcpm', source: 'instance',
          voices: { fr: 'synthetic_voice', en: 'synthetic_voice' }, fallback: { provider: 'kokoro' } } });
        const turn = (await request(app).post(`${base}/${session.sessionId}/turns/text`)
          .send({ text: 'Que veut dire le mot curieux?', channel: 'voice' }).expect(200)).body.data;
        expect(turn.reply.speech).toMatchObject({ provider: 'voxcpm', voice: 'synthetic_voice' });
        expect(turn.session.persona.voice.source).toBe('instance');
      }
      // Without an instance voice the same request reads with Nestor's catalog voice.
      delete process.env.HOUSEHOLD_PERSONA_VOICES;
      const catalog = (await request(app).post(base).send({ packId: 'kidx_nestor', scopeId: 'family', modeId: '', personaId: 'nestor' }).expect(201)).body.data.session;
      expect(catalog.persona.voice).toMatchObject({ provider: 'kokoro', presentation: 'masculine' });
      // A family conversation accepts no other personality.
      await request(app).post(base).send({ packId: 'kidx_nestor', personaId: 'secretary' }).expect(400);
    } finally {
      if (previous === undefined) delete process.env.HOUSEHOLD_PERSONA_VOICES; else process.env.HOUSEHOLD_PERSONA_VOICES = previous;
    }
  });

  test('screen blocks stream as show events, never as speech, and secrets are not retained (#167)', async () => {
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response:
      'Je t’ai mis les étapes à l’écran.\n<show kind="list" title="Étapes">\n1. Ouvrir\n2. Brancher\n3. Tester\n4. Fermer\n</show>\n'
      + '<show kind="secret" title="Clé">sk-synthetic-secret-value</show>\nOn commence?' } });
    const streamed = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Montre-moi les étapes', channel: 'voice', stream: true })
      .buffer(true).parse(ndjson).expect(200);
    const events = streamed.body.split('\n').filter(Boolean).map(line => JSON.parse(line));
    const spoken = events.filter(event => event.type === 'delta').map(event => event.delta).join('');
    expect(spoken).not.toMatch(/Brancher|sk-synthetic|show/);
    // `say_end` follows the last spoken word and precedes the turn's closing work, so a voice page flushes early.
    const types = events.map(event => event.type), sayEnd = types.indexOf('say_end');
    expect(types.filter(type => type === 'say_end')).toHaveLength(1);
    expect(sayEnd).toBeGreaterThan(types.lastIndexOf('delta'));
    expect(sayEnd).toBeLessThan(types.indexOf('tools'));
    expect(types.indexOf('tools')).toBeLessThan(types.indexOf('done'));
    expect(events.filter(event => event.type === 'show').map(event => event.block.kind)).toEqual(['list', 'secret']);
    const done = events.at(-1).data;
    expect(done.reply.text).toBe('Je t’ai mis les étapes à l’écran.\n\nOn commence?');
    expect(done.display[1]).toMatchObject({ kind: 'secret', body: 'sk-synthetic-secret-value' });

    const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    expect(resumed.turns[0].display[0]).toMatchObject({ kind: 'list', title: 'Étapes' });
    expect(resumed.turns[0].display[1]).toMatchObject({ kind: 'secret', body: '', redacted: true });
    expect(JSON.stringify(await Conversation.findOne({ 'messages.turn.sessionId': id }).lean())).not.toContain('sk-synthetic-secret-value');

    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Lis-moi la troisième étape' }).expect(200);
    const prompt = executeForTest.mock.calls.at(-1)[0];
    const history = prompt.messages.map(message => message.content).join('\n');
    expect(history).toContain('3. Tester');
    expect(history).not.toContain('sk-synthetic-secret-value');
    expect(prompt.messages[0].content).toContain('kind="secret"');
  });

  test('a family voice turn keeps the browser’s timeline on its record, and the parent journal reads it (#9)', async () => {
    const base = '/api/voice-personas/family/sessions';
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    const id = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    const turnId = '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f', other = '9f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e60';
    executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response: 'Une girafe mange des feuilles.' } });
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Que mange une girafe ?', channel: 'voice', stream: true, turnId })
      .buffer(true).parse(ndjson).expect(200);
    const recognition = { schema: 1, recognitionId: '19b98eab-7a12-4a31-8d40-8802ec82da11', mode: 'early',
      submittedBytes: 64044, captureBytes: 96044, requestedLanguage: 'fr', decodedLanguage: 'fr',
      languageSource: 'requested', queueMs: 0, decodeMs: 400, audioSeconds: 2, speechSeconds: 1.6 };
    const wake = { mode: 'separate', onsetToRecognitionMs: 1500, onsetToAckSignalScheduledMs: 2000, onsetToEndpointMs: 4500 };
    const timings = { sttDone: 640, requestSent: 655.4, firstDelta: 4200, firstAudio: 5100, firstSignalOutput: 5500, wake: { ...wake, text: 'never stored' }, interrupted: false, note: 'never stored',
      recognition: { ...recognition, text: 'never stored', audio: 'never stored', model: '/private/model', confidence: 1 } };
    const stored = (await request(app).post(`${base}/${id}/voice-timings`).send({ turnId, timings }).expect(200)).body.data;
    expect(stored.voiceTimings).toEqual({ sttDone: 640, requestSent: 655, firstDelta: 4200, firstAudio: 5100, firstSignalOutput: 5500, wake, interrupted: false, recognition });
    // Another space, another turn and unbounded values never reach the record.
    expect((await request(app).post(`/api/voice-personas/private/sessions/${id}/voice-timings`).send({ turnId, timings }).expect(404)).body.code).toBe('VOICE_TIMINGS_TURN_NOT_RECORDED');
    expect((await request(app).post(`${base}/${id}/voice-timings`).send({ turnId: other, timings }).expect(404)).body.code).toBe('VOICE_TIMINGS_TURN_NOT_RECORDED');
    expect((await request(app).post(`${base}/${id}/voice-timings`).send({ turnId, timings: { firstAudio: 1e12 } }).expect(400)).body.code).toBe('VOICE_TIMINGS_INVALID');
    const journal = (await request(app).get('/api/voice-personas/audit/recent?childSafe=true&limit=10').expect(200)).body.data.audit;
    const projected = { ...stored.voiceTimings, wakeReply: {
      origin: 'browser_vad_onset', end: 'browser_first_signal_output_estimate', status: 'estimated', ms: 10000 } };
    expect(journal.find(row => row.clientTurnId === turnId).voiceTimings).toEqual(projected);
    const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    expect(resumed.turns[0].voiceTimings).toEqual(projected);
    expect((await Conversation.findOne({ 'messages.turn.clientTurnId': turnId }).lean()).messages.at(-1).turn.voiceTimings).toEqual(stored.voiceTimings);
  });

  test('a math card keeps its released slider positions with its turn, checked by Core (#1270)', async () => {
    const base = '/api/voice-personas/private/sessions';
    const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response:
      'Comparons. <show kind="math" title="Parabole et droite">f(x) = x^2\ng(x) = a*x + 1\na = 2 in [-3, 3]\nx in [-3, 3]</show> <show kind="text" title="Note">Bouge a.</show>' } });
    const turnId = '22222222-2222-4222-8222-222222222222';
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Compare une parabole et une droite', turnId, channel: 'text' }).expect(200);
    const save = body => request(app).post(`${base}/${id}/math-values`).send({ turnId, blockId: 'b1', ...body });
    const stored = (await save({ values: { a: -1.5 } }).expect(200)).body.data;
    expect(stored).toEqual({ turnId, blockId: 'b1', values: { a: -1.5 } });
    // A later release replaces the earlier one.
    expect((await save({ values: { a: 2.5 } }).expect(200)).body.data.values).toEqual({ a: 2.5 });
    // Out of range, unknown or missing sliders are refused, never clamped.
    for (const values of [{ a: 3.5 }, { a: 1, b: 2 }, {}, { a: '1' }]) {
      expect((await save({ values }).expect(400)).body.code).toBe('MATH_VALUES_INVALID');
    }
    expect((await save({ blockId: 'b2', values: { a: 1 } }).expect(404)).body.code).toBe('MATH_VALUES_BLOCK_NOT_FOUND');
    expect((await save({ blockId: 'b1; drop', values: { a: 1 } }).expect(400)).body.code).toBe('MATH_VALUES_INVALID');
    expect((await request(app).post(`${base}/${id}/math-values`).send({ turnId: '33333333-3333-4333-8333-333333333333', blockId: 'b1', values: { a: 1 } })
      .expect(404)).body.code).toBe('MATH_VALUES_TURN_NOT_RECORDED');
    expect((await request(app).post(`/api/voice-personas/family/sessions/${id}/math-values`).send({ turnId, blockId: 'b1', values: { a: 1 } })
      .expect(404)).body.code).toBe('MATH_VALUES_TURN_NOT_RECORDED');
    // Reopening the conversation on any device returns the block and where its slider was left.
    const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    const turn = resumed.turns.find(row => row.clientTurnId === turnId);
    expect(turn.display.map(block => [block.id, block.kind])).toEqual([['b1', 'math'], ['b2', 'text']]);
    expect(turn.mathValues).toEqual({ b1: { a: 2.5 } });
    expect(turn.display[0].body).toContain('a = 2 in [-3, 3]');
  });

  test('a Famille math card is drawn and keeps its slider positions under the family routes (#1270)', async () => {
    const base = '/api/voice-personas/family/sessions';
    const id = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
    executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response:
      'Une droite qui monte! <show kind="math" title="Une droite">y = a*x + 1\na = 2 in [-3, 3]\nx in [-5, 5]</show> Bouge a pour la pencher.' } });
    const turnId = '44444444-4444-4444-8444-444444444444';
    await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Montre-moi une droite', turnId, channel: 'text' }).expect(200);
    const prompt = executeForTest.mock.calls.at(-1)[0].messages[0].content;
    expect(prompt).toContain('<show kind="math"');
    expect(prompt).not.toContain('kind="secret"');
    const save = body => request(app).post(`${base}/${id}/math-values`).send({ turnId, blockId: 'b1', ...body });
    expect((await save({ values: { a: -1.5 } }).expect(200)).body.data).toEqual({ turnId, blockId: 'b1', values: { a: -1.5 } });
    // The same checks as Super Dad: out of range, unknown or missing sliders are refused, never clamped.
    for (const values of [{ a: 3.5 }, { a: 1, b: 2 }, {}]) {
      expect((await save({ values }).expect(400)).body.code).toBe('MATH_VALUES_INVALID');
    }
    // The personal route cannot write a family turn.
    expect((await request(app).post(`/api/voice-personas/private/sessions/${id}/math-values`).send({ turnId, blockId: 'b1', values: { a: 1 } })
      .expect(404)).body.code).toBe('MATH_VALUES_TURN_NOT_RECORDED');
    const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
    const turn = resumed.turns.find(row => row.clientTurnId === turnId);
    expect(turn.display.map(block => [block.id, block.kind])).toEqual([['b1', 'math']]);
    expect(turn.mathValues).toEqual({ b1: { a: -1.5 } });
  });

  test('an image block is resolved by Core, streamed to the visual zone and kept with the turn (#168)', async () => {
    const base = '/api/voice-personas/family/sessions';
    const previous = process.env.SEARXNG_URL, originalFetch = global.fetch, searches = [];
    process.env.SEARXNG_URL = 'http://searxng.example.test';
    const upstream = jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
      if (!String(url).startsWith('http://searxng.example.test/')) return originalFetch(url, options);
      searches.push(new URL(url));
      return new Response(JSON.stringify({ results: [{ img_src: 'https://images.example.test/giraffe.jpg',
        url: 'https://zoo.example.test/giraffe', title: 'Girafe' }] }), { headers: { 'Content-Type': 'application/json' } });
    });
    const ndjson = (res, done) => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; }); res.on('end', () => done(null, text)); };
    try {
      const id = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
      const ambiguous = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Montre-moi une girafe' }).expect(200);
      expect(ambiguous.body.data.reply.text).toContain('Dans nos photos ou sur le Web');
      expect(searches).toHaveLength(0);
      const chosen = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Sur le Web' }).expect(200);
      expect(chosen.body.data.display[0]).toMatchObject({ source: 'web', status: 'found' });
      expect(searches).toHaveLength(1);
      expect(searches[0].searchParams.get('q')).toContain('girafe');

      // A combined explanatory request still exercises model-authored display blocks.
      executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response:
        'Je te montre une girafe! <show kind="image" source="web" title="Une girafe">girafe savane</show> Elle mange des feuilles.' } });
      const streamed = await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Explique-moi la vie des girafes avec une image du Web.', stream: true })
        .buffer(true).parse(ndjson).expect(200);
      const events = streamed.body.split('\n').filter(Boolean).map(line => JSON.parse(line));
      expect(executeForTest.mock.calls.at(-1)[0].messages[0].content).toContain('<show kind="image" source="web"');
      expect(events.filter(event => event.type === 'delta').map(event => event.delta).join('')).not.toMatch(/savane|show/);
      const image = events.find(event => event.type === 'show').block;
      expect(image).toMatchObject({ kind: 'image', source: 'web', status: 'found',
        image: { url: 'https://images.example.test/giraffe.jpg', sourceLabel: 'Internet' } });
      expect(searches).toHaveLength(2);
      expect(searches[1].searchParams.get('safesearch')).toBe('2');
      expect(events.at(-1).data.display[0].status).toBe('found');
      const resumed = (await request(app).get(`${base}/${id}/history`).expect(200)).body.data;
      const imageTurn = resumed.turns.find(turn => turn.traceId === events.at(-1).data.traceId);
      expect(imageTurn?.display?.[0]).toMatchObject({ kind: 'image', status: 'found', image: { url: 'https://images.example.test/giraffe.jpg' } });
      await request(app).get('/api/voice-personas/family/visuals/file?source=photos&path=a.jpg').expect(404);
    } finally {
      upstream.mockRestore();
      if (previous === undefined) delete process.env.SEARXNG_URL; else process.env.SEARXNG_URL = previous;
    }
  });

  test('the background brain reviews a recorded turn, the page receives it, and the next turn can correct itself (#169)', async () => {
    const base = '/api/voice-personas/private/sessions';
    const previous = process.env.HOUSEHOLD_BRAIN_ENABLED;
    process.env.HOUSEHOLD_BRAIN_ENABLED = 'true';
    try {
      const id = (await request(app).post(base).send({ packId: 'personal_operator', scopeId: 'personal', backend: 'agentx' }).expect(201)).body.data.session.sessionId;
      executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic' }, body: { response: 'Une araignée a six pattes.' } });
      executeForTest.mockResolvedValueOnce({ ok: true, metadata: { model: 'synthetic-brain' }, body: { response: JSON.stringify({
        suggestions: ['Et un scorpion?'], corrections: ['Une araignée a huit pattes, pas six.'], interjection: { text: 'Petite correction : huit pattes.', urgent: false } }) } });
      const turn = (await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Combien de pattes a une araignée?' }).expect(200)).body.data;
      const review = (await request(app).get(`${base}/${id}/brain?after=${turn.traceId}`).expect(200)).body.data.review;
      expect(review).toMatchObject({ traceId: turn.traceId, suggestions: ['Et un scorpion?'], interjection: { text: 'Petite correction : huit pattes.' } });
      const reviewer = executeForTest.mock.calls.at(-1)[0];
      expect(reviewer).toMatchObject({ taskType: 'master_brain', think: false, callerDetail: 'agentx-household/brain/private' });
      expect(reviewer.messages[1].content).toContain('Nestor (spoken): Une araignée a six pattes.');
      await request(app).get(`/api/voice-personas/family/sessions/${id}/brain`).expect(404);

      process.env.HOUSEHOLD_BRAIN_ENABLED = 'false';
      await request(app).post(`${base}/${id}/turns/text`).send({ text: 'Tu es sûr?' }).expect(200);
      // The reviewer's advice is reference data beside the request, never part of the system message (#261).
      const corrected = executeForTest.mock.calls.at(-1)[0].messages;
      expect(corrected.at(-1).content).toContain('Possible corrections: Une araignée a huit pattes, pas six.');
      expect(corrected[0].content).not.toContain('Possible corrections');
    } finally {
      if (previous === undefined) delete process.env.HOUSEHOLD_BRAIN_ENABLED; else process.env.HOUSEHOLD_BRAIN_ENABLED = previous;
    }
  });

  test('Nestor keeps an idea through add_idea and a parent promotes it once to a pipeline task (#13)', async () => {
    const kept = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 9, method: 'tools/call',
      params: { name: 'add_idea', arguments: { text: 'Synthetic idea: a weekly family game night', tags: ['maison'] } } }).expect(200);
    const idea = kept.body.result.structuredContent.idea;
    expect(idea).toMatchObject({ origin: 'nestor', kind: 'idea', status: 'inbox' });
    expect(await PipelineTask.countDocuments({ sourceKey: `idea:${idea.id}` })).toBe(0);
    // Planning targets still require a shaped idea; execution targets are the parent's review.
    expect((await request(app).post(`/api/planning/ideas/${idea.id}/promote`).send({ targetType: 'workstream' }).expect(409)).body.code).toBe('PLANNING_IDEA_NOT_SHAPED');
    const promoted = (await request(app).post(`/api/planning/ideas/${idea.id}/promote`).send({ targetType: 'task' }).expect(201)).body.data;
    expect(await PipelineTask.find({ source: 'planning-idea', sourceKey: `idea:${idea.id}` }).lean()).toHaveLength(1);
    expect(promoted.idea.status).toBe('promoted');
    const setAside = await request(app).post(`/api/family/ideas/${idea.id}/set-aside`).send({ action: 'reject' }).expect(409);
    expect(setAside.body.code).toBe('IDEA_ALREADY_REVIEWED');
  });

  test('Nestor proposes a Kids Room chore; the parent creates it once from the idea inbox (#864)', async () => {
    await request(app).post('/api/family/profiles').send({ profileId: 'synthetic-plant-child', displayName: 'Synthetic child' }).expect(201);
    const call = (id, args) => request(app).post('/mcp').send({ jsonrpc: '2.0', id, method: 'tools/call',
      params: { name: 'propose_family_chore', arguments: args } }).expect(200);
    const listed = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 20, method: 'tools/list' }).expect(200);
    expect(listed.body.result.tools.map(tool => tool.name)).toContain('propose_family_chore');
    const args = { title: 'Water the synthetic plant', note: 'Only when the soil is dry.', cadence: 'interval', intervalDays: 7,
      winterIntervalDays: 14, stars: 2, reason: 'Synthetic care plan', subjectRef: 'plant:synthetic-1', sourceKey: 'synthetic-plant-water' };
    const proposed = (await call(21, args)).body.result.structuredContent;
    expect(proposed.idea).toMatchObject({ origin: 'nestor', kind: 'family_chore', status: 'inbox',
      familyChore: { title: 'Water the synthetic plant', cadence: 'interval', intervalDays: 7, winterIntervalDays: 14, stars: 2, profileId: null, subjectRef: 'plant:synthetic-1' } });
    expect((await call(22, args)).body.result.structuredContent).toMatchObject({ duplicate: true, idea: { id: proposed.idea.id } });
    const invalid = (await call(23, { title: 'Bad interval', cadence: 'interval' })).body.result;
    expect(invalid).toMatchObject({ isError: true, structuredContent: { error: 'FAMILY_CHORE_BAD_INTERVAL' } });
    // Proposing creates nothing in the Kids Room.
    expect(await PipelineTask.countDocuments({ service: 'family', title: 'Water the synthetic plant' })).toBe(0);

    const id = proposed.idea.id;
    const inbox = (await request(app).get('/api/family/ideas').expect(200)).body.data.ideas;
    expect(inbox.find(idea => idea.id === id).familyChore.title).toBe('Water the synthetic plant');
    // The child is the parent's choice, and only a proposed chore becomes a family chore.
    expect((await request(app).post(`/api/family/ideas/${id}/promote`).send({ targetType: 'family_chore' }).expect(400)).body.code).toBe('FAMILY_PROFILE_ID_REQUIRED');
    const plain = (await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 24, method: 'tools/call',
      params: { name: 'add_idea', arguments: { text: 'Synthetic plain idea' } } }).expect(200)).body.result.structuredContent.idea;
    expect((await request(app).post(`/api/family/ideas/${plain.id}/promote`).send({ targetType: 'family_chore', profileId: 'synthetic-plant-child' }).expect(400)).body.code).toBe('IDEA_NOT_A_CHORE');

    const promoted = (await request(app).post(`/api/family/ideas/${id}/promote`)
      .send({ targetType: 'family_chore', profileId: 'synthetic-plant-child', stars: 3 }).expect(201)).body.data;
    expect(promoted.idea).toMatchObject({ status: 'promoted', promotedTask: { kind: 'family_chore' } });
    const chores = await PipelineTask.find({ service: 'family', title: 'Water the synthetic plant' }).lean();
    expect(chores).toHaveLength(1);
    expect(chores[0]).toMatchObject({ pipelineId: promoted.task.pipelineId, title: 'Water the synthetic plant', profileId: 'synthetic-plant-child',
      cadence: 'interval', intervalDays: 7, winterIntervalDays: 14, stars: 3, source: 'planning-idea', sourceKey: `idea:${id}` });
    const room = (await request(app).get('/api/family/room?profileId=synthetic-plant-child').expect(200)).body.data.room;
    expect(room.available.map(chore => chore.title)).toContain('Water the synthetic plant');
    expect((await request(app).post(`/api/family/ideas/${id}/promote`).send({ targetType: 'family_chore', profileId: 'synthetic-plant-child' }).expect(409)).body.code).toBe('IDEA_ALREADY_REVIEWED');
    expect(await PipelineTask.countDocuments({ service: 'family', title: 'Water the synthetic plant' })).toBe(1);
  });

  test('plant cards go from a parent draft to a published child card over HTTP (#866)', async () => {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    const created = (await request(app).post('/api/family/plants').send({ nickname: 'Synthetic HTTP plant', room: 'Salon' }).expect(201)).body.data.plant;
    expect(created).toMatchObject({ status: 'draft', revision: 0 });
    const withPhoto = (await request(app).post(`/api/family/plants/${created.id}/photos`)
      .send({ expectedRevision: 0, dataUrl: `data:image/png;base64,${png.toString('base64')}` }).expect(201)).body.data.plant;
    const notReady = await request(app).post(`/api/family/plants/${created.id}/publish`).send({ expectedRevision: 1 }).expect(409);
    expect(notReady.body).toMatchObject({ code: 'PLANT_NOT_READY', details: { problems: ['species', 'toxicity', 'care_plan'] } });
    // Drafts and their photos stay out of the children's view.
    expect((await request(app).get('/api/family/plants').expect(200)).body.data.plants.map(plant => plant.id)).not.toContain(created.id);
    await request(app).get(withPhoto.photos[0].url).expect(404);
    expect((await request(app).get('/api/family/plants?view=manage').expect(200)).body.data.plants.map(plant => plant.id)).toContain(created.id);

    const toxic = { level: 'toxic', sources: ['https://example.org/toxicity'] };
    await request(app).post(`/api/family/plants/${created.id}/update`).send({ expectedRevision: 1,
      identification: { commonName: 'Pothos', latinName: 'Epipremnum aureum' }, careSheet: { water: { text: 'When the top is dry' } },
      toxicity: { children: toxic, cats: toxic, dogs: toxic, reviewed: true },
      carePlan: [{ title: 'Water the synthetic plant', cadence: 'interval', intervalDays: 7 }] }).expect(200);
    expect((await request(app).post(`/api/family/plants/${created.id}/update`).send({ expectedRevision: 1, funFact: 'Stale' }).expect(409)).body.code).toBe('PLANT_EDIT_CONFLICT');
    await request(app).post(`/api/family/plants/${created.id}/publish`).send({ expectedRevision: 2 }).expect(200);

    const child = (await request(app).get(`/api/family/plants/${created.id}`).expect(200)).body.data.plant;
    expect(child).toMatchObject({ nickname: 'Synthetic HTTP plant', commonName: 'Pothos', doNotEat: true, needs: { water: 'When the top is dry' } });
    expect(child).not.toHaveProperty('carePlan'); expect(child).not.toHaveProperty('revision');
    const photo = await request(app).get(child.photos[0].url).expect(200);
    expect(photo.headers['content-type']).toBe('image/png');
    expect(photo.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(photo.body, png)).toBe(0);
    expect((await request(app).get('/api/family/plants/not-an-id').expect(400)).body.code).toBe('PLANT_BAD_ID');
  });

  test('a child proposes a plant over HTTP; only the parent opens, publishes or declines it (#876)', async () => {
    const HouseholdProfile = require('../../models/HouseholdProfile');
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    const photo = bytes => `data:image/png;base64,${bytes.toString('base64')}`;
    const child = 'synthetic-proposal-child';
    await HouseholdProfile.create({ profileId: child, displayName: 'Synthetic Proposer', ageBand: 'school' });
    try {
      expect((await request(app).get(`/api/family/plant-proposals?profileId=${child}`).expect(200)).body.data).toMatchObject({ proposal: null, rooms: expect.arrayContaining(['Salon']) });
      const big = Buffer.concat([png, Buffer.alloc(2 * 1024 * 1024)]);
      expect((await request(app).post('/api/family/plant-proposals').send({ profileId: child, dataUrl: photo(big) }).expect(413)).body.code).toBe('PLANT_PHOTO_TOO_LARGE');
      expect((await request(app).post('/api/family/plant-proposals').send({ profileId: child, dataUrl: photo(png), nickname: 'Free text' }).expect(400)).body.code).toBe('PLANT_PROPOSAL_INVALID');
      const proposal = (await request(app).post('/api/family/plant-proposals').send({ profileId: child, room: 'Cuisine', dataUrl: photo(png) }).expect(201)).body.data.proposal;
      expect(proposal).toMatchObject({ state: 'pending', room: 'Cuisine' });
      expect((await request(app).post('/api/family/plant-proposals').send({ profileId: child, dataUrl: photo(png) }).expect(409)).body.code).toBe('PLANT_PROPOSAL_PENDING');
      const own = await request(app).get(proposal.photoUrl).expect(200);
      expect(own.headers['content-type']).toBe('image/png');
      expect(own.headers['cache-control']).toBe('private, no-store');
      await request(app).get(`/api/family/plant-proposals/${proposal.id}/photo?profileId=someone-else`).expect(404);
      expect((await request(app).get('/api/family/plants').expect(200)).body.data.plants.map(plant => plant.id)).not.toContain(proposal.id);

      // Identification waits for the parent to open the draft; opening starts it once.
      expect((await request(app).post(`/api/family/plants/${proposal.id}/identify`).send({}).expect(409)).body.code).toBe('PLANT_PROPOSAL_UNOPENED');
      const listed = (await request(app).get('/api/family/plants?view=manage').expect(200)).body.data.plants;
      expect(listed[0]).toMatchObject({ id: proposal.id, proposal: { proposedBy: child, state: 'pending', open: true } });
      const opened = (await request(app).post(`/api/family/plants/${proposal.id}/proposal/open`).send({}).expect(200)).body.data;
      expect(opened).toMatchObject({ opened: true, plant: { proposal: { state: 'opened' } } });
      expect(['running', 'completed', 'failed']).toContain(opened.plant.assistant.identify?.state);
      expect((await request(app).post(`/api/family/plants/${proposal.id}/proposal/open`).send({}).expect(200)).body.data.opened).toBe(false);
      expect((await request(app).get(`/api/family/plant-proposals?profileId=${child}`).expect(200)).body.data.proposal.state).toBe('opened');

      const current = (await request(app).get(`/api/family/plants/${proposal.id}?view=manage`).expect(200)).body.data.plant;
      const declined = (await request(app).post(`/api/family/plants/${proposal.id}/decline`)
        .send({ expectedRevision: current.revision, reply: 'Papa a vu ta plante. Merci !' }).expect(200)).body.data.plant;
      expect(declined).toMatchObject({ status: 'retired', proposal: { state: 'declined' } });
      const answer = (await request(app).get(`/api/family/plant-proposals?profileId=${child}`).expect(200)).body.data.proposal;
      expect(answer).toMatchObject({ state: 'declined', reply: 'Papa a vu ta plante. Merci !' });
      expect((await request(app).post(`/api/family/plant-proposals/${proposal.id}/seen`).send({ profileId: child }).expect(200)).body.data.proposal).toBeNull();
    } finally {
      await HouseholdProfile.deleteMany({ profileId: child });
    }
  });

  test('plant model help starts over HTTP and Nestor is offered draft_plant_card (#867)', async () => {
    const created = (await request(app).post('/api/family/plants').send({ nickname: 'Synthetic assisted plant' }).expect(201)).body.data.plant;
    expect((await request(app).post(`/api/family/plants/${created.id}/care-draft`).send({}).expect(409)).body.code).toBe('PLANT_SPECIES_REQUIRED');
    const started = (await request(app).post(`/api/family/plants/${created.id}/identify`).send({}).expect(202)).body.data.plant;
    // Missing-photo validation can finish before the HTTP response reads the card.
    expect(['running', 'failed']).toContain(started.assistant.identify.state);
    let identify = started.assistant.identify;
    for (let attempt = 0; attempt < 50 && identify?.state !== 'failed'; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
      identify = (await request(app).get(`/api/family/plants/${created.id}?view=manage`).expect(200)).body.data.plant.assistant.identify;
    }
    // No photo yet: the step fails visibly instead of guessing.
    expect(identify).toMatchObject({ state: 'failed', error: expect.stringContaining('PLANT_PHOTO_REQUIRED') });
    const listed = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 30, method: 'tools/list' }).expect(200);
    expect(listed.body.result.tools.map(tool => tool.name)).toContain('draft_plant_card');
  });

  test('plant illustrations report their availability and refuse cleanly without local images (#1707)', async () => {
    expect((await request(app).get('/api/family/plants/illustrations/status').expect(200)).body.data).toEqual({ available: false });
    const created = (await request(app).post('/api/family/plants').send({ nickname: 'Synthetic drawn plant' }).expect(201)).body.data.plant;
    expect(created.illustration).toBeNull();
    expect((await request(app).post(`/api/family/plants/${created.id}/illustration`).send({}).expect(503)).body.code).toBe('PLANT_ILLUSTRATION_UNAVAILABLE');
    expect((await request(app).get(`/api/family/plants/${created.id}/illustration?view=manage`).expect(404)).body.code).toBe('PLANT_ILLUSTRATION_NOT_READY');
    expect((await request(app).post(`/api/family/plants/${created.id}/illustration/remove`).send({}).expect(200)).body.data.plant.illustration).toBeNull();
  });
});
