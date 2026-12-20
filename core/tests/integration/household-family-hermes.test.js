'use strict';

const { randomUUID } = require('node:crypto');
const request = require('supertest');

const origin = 'http://127.0.0.1:8648';
const base = '/api/voice-personas/family';
const providerKey = 'synthetic-family-provider-token-32-bytes';
const nativeKey = 'synthetic-family-hermes-token-32-bytes';
Object.assign(process.env, {
  HOUSEHOLD_FAMILY_HERMES_URL: origin, HOUSEHOLD_FAMILY_HERMES_TOKEN: nativeKey,
  HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: providerKey,
  HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true',
  HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'hermes', HOUSEHOLD_VOICE_TASK: 'voice_persona_chat',
  HOUSEHOLD_SPOKEN_HOST: 'agentx-primary', HOUSEHOLD_THINKER_HOST: 'primary', HOUSEHOLD_SPOKEN_RELAY_HOST: 'guardian'
});

jest.mock('../../src/extensions/trustedRuntimeServices', () => {
  const actual = jest.requireActual('../../src/extensions/trustedRuntimeServices');
  const { localInference } = require('../fixtures/local-model-offer.cjs');
  const { call } = require('../../surfaces/household/test/fixtures/kitchen-timer-model.cjs');
  const { qualifierInstruction } = require('../../surfaces/household/family-picture-intent');
  const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
  const hosts = { primary: 'http://127.0.0.1:11434', guardian: 'http://127.0.0.2:11434' };
  const primary = { model: 'synthetic-primary', hostUrl: hosts.primary, hostKey: 'primary', pinAligned: true, contextSize: 32768 };
  const executeForTest = jest.fn(async (body, options) => {
    const last = body.messages.at(-1);
    let result;
    if (body.model === 'synthetic-guardian') result = { response: 'Qui a des aiguilles et ne pique pas ?' };
    else if (last.content.endsWith('Et le lendemain ?')) result = { response: 'Samedi.' };
    else if (last.content.endsWith('Quel jour avant samedi ?')) result = { response: 'Vendredi.' };
    else if (last.content.endsWith('Combien de temps reste-t-il sur la minuterie de cuisine ?')) result = { response: 'Incorrect guess: no timer.' };
    else if (last.role === 'tool') result = { response: JSON.parse(last.content).text || 'Voici la vue demandée.' };
    else if (last.content.endsWith('Propose une devinette.')) throw Object.assign(new Error('busy'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED',
      failure: { safeToRetry: true, cause: 'workload_reserved', holder: { type: 'workload', kind: 'benchmark' } }
    });
    else if (last.content.endsWith('Mets deux minutes sur la minuterie.')) result = call('start', 120);
    else if (body.messages[0].content.includes(qualifierInstruction)) {
      result = { response: '<show kind="image" source="draw" title="Patinoire">Une patinoire sur un lac gelé avec des sapins et un chalet.</show>' };
    } else result = { message: { tool_calls: [{ function: { name: 'family_open_view', arguments: { view: 'ecosystem' } } }] } };
    if (body.model === 'agentx-primary') throw new Error('Gateway alias reached the raw executor');
    const wrong = result.response?.startsWith('Incorrect guess');
    return { ok: true, body: result,
      ...((wrong || body.stream) && { stream: [Buffer.from(JSON.stringify({ ...result, done: true }))], completion: Promise.resolve({}) }),
      metadata: { model: body.model || primary.model, conversationContinuity: options.conversationContinuity,
      hostKey: body.model === 'synthetic-guardian' ? 'guardian' : primary.hostKey } };
  });
  const { execute } = localInference(executeForTest);
  const readSnapshot = async () => ({ hosts, tasks: { voice_persona_chat: primary, nestor_answer_light: primary } });
  const conversation = createConversationContinuity({
    execute, readSnapshot,
    readPolicy: () => JSON.stringify({ hosts: ['guardian'] }), readWork: async () => null, readActivity: async () => null,
    deps: {
      hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: 'synthetic-guardian', contextSize: 32768 }] }) },
      modelsMatch: (a, b) => a === b, assertHostAvailableForConsumer: async () => null,
      fetch: async () => Response.json({ models: [{ name: 'synthetic-guardian', context_length: 32768 }] })
    }
  });
  return { ...actual, executeForTest, createTrustedRuntimeServices: (...args) =>
    ({ ...actual.createTrustedRuntimeServices(...args), routing: { getEffectiveSnapshot: readSnapshot }, inference: { execute, conversation } }) };
});

// The fake native runtime must obtain its answer through the real Family provider.
const originalFetch = global.fetch;
const runs = new Map();
const nativePost = jest.fn();
const complete = payload => request(app).post(base + '/inference/v1/chat/completions')
  .set('Authorization', 'Bearer ' + providerKey).send(payload);
global.fetch = async (url, options = {}) => {
  const { origin: target, pathname } = new URL(url);
  if (target !== origin || options.headers?.Authorization !== 'Bearer ' + nativeKey) throw new Error('Unexpected native request');
  if (pathname === '/v1/runs' && options.method === 'POST') {
    const body = JSON.parse(options.body);
    nativePost(body);
    const payload = { model: 'agentx-primary', stream: false, messages: [
      { role: 'system', content: '<family-persona>Famille locale</family-persona>\n' + body.instructions },
      { role: 'user', content: body.input[0].content }
    ] };
    const response = await complete(payload);
    const runId = 'run_' + randomUUID();
    runs.set(runId, { payload, status: response.status, output: response.body.choices?.[0]?.message?.content });
    return Response.json({ run_id: runId });
  }
  const [, runId, events] = /^\/v1\/runs\/(run_[\w-]+)(\/events)?$/.exec(pathname) || [];
  if (options.method !== 'GET' || !runs.has(runId)) throw new Error('Unknown native request');
  const { output } = runs.get(runId);
  if (events) return new Response(['message.delta', 'run.completed'].map(event =>
    'data: ' + JSON.stringify({ event, run_id: runId, ...(event === 'message.delta' && { delta: output }) }) + '\n\n').join(''));
  return Response.json({ run_id: runId, status: 'completed', completed: true, partial: false,
    output, runtime: { provider: 'custom', model: 'agentx-primary' } });
};
afterAll(() => { global.fetch = originalFetch; });

const recallModule = require('../../surfaces/household/turn-recall');
const originalRecall = recallModule.readTurnRecall;
const recall = jest.spyOn(recallModule, 'readTurnRecall');
// Observe the real provider only after it has checked and consumed the grant.
const providerModule = require('../../src/services/conversations/hermesTurnProvider');
const createProvider = providerModule.createHermesTurnProvider;
const providerCalled = jest.fn();
jest.spyOn(providerModule, 'createHermesTurnProvider').mockImplementation(options => {
  const provider = createProvider(options);
  return { ...provider, bind: (text, execute) => provider.bind(text, (...args) => {
    const pending = execute(...args);
    providerCalled();
    return pending;
  }) };
});
const { app } = require('../../src/app');
const { executeForTest } = require('../../src/extensions/trustedRuntimeServices');
beforeEach(() => { runs.clear(); executeForTest.mockClear(); });

test('Family voice through Hermes preserves the timer across a guardian handoff and returns to primary for a view', async () => {
  const { session } = (await request(app).post(base + '/sessions')
    .send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' }).expect(201)).body.data;
  expect(session).toMatchObject({ backend: 'hermes', agentId: 'family' });
  const path = base + '/sessions/' + session.sessionId;
  const turn = async (text, channel = 'voice') => {
    const response = await request(app).post(path + '/turns/text')
      .send({ text, turnId: randomUUID(), channel, language: 'fr', stream: false });
    expect([...runs.values()].at(-1)).toMatchObject({ status: 200, output: expect.any(String) });
    expect(response.status).toBe(200);
    expect(response.body.data.routing.backend).toBe('hermes');
    return response.body.data;
  };
  const timer = await turn('Mets deux minutes sur la minuterie.');
  expect(timer.tools.receipts).toMatchObject([{ tool: 'family_kitchen_timer', status: 'completed', outcome: 'started' }]);
  await complete([...runs.values()][0].payload).expect(409);
  const readTimer = async () => (await request(app).get('/api/family/kitchen-timer').expect(200)).body.data;
  const running = await readTimer();
  expect(running).toMatchObject({ state: 'running', durationSeconds: 120, alertPriority: { surface: 'family' } });

  const status = await turn('Combien de temps reste-t-il sur la minuterie de cuisine ?');
  expect(status.tools.receipts).toMatchObject([{ tool: 'family_kitchen_timer', status: 'completed', outcome: 'status' }]);
  expect(status.reply.text).not.toContain('Incorrect guess');
  expect(await readTimer()).toMatchObject({ id: running.id, endsAt: running.endsAt });
  const guardian = await turn('Propose une devinette.');
  expect(guardian.reply.text).toBe('Qui a des aiguilles et ne pique pas ?');
  expect(guardian.model.hostKey).toBe('guardian');
  expect(guardian.tools).toMatchObject({ runtime: 'hermes', profile: 'family', runId: [...runs.keys()].at(-1),
    conversationRelay: { authority: 'core.conversation-continuity', role: 'relay', hostKey: 'guardian', completed: true,
      primaryRefusal: { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', cause: 'workload_reserved' } } });
  const [backup] = executeForTest.mock.calls.at(-1);
  expect(backup.model).toBe('synthetic-guardian');
  expect((backup.tools || []).map(tool => tool.function.name)).not.toContain('family_kitchen_timer');

  const view = await turn('Je veux voir l’écosystème.', 'text');
  expect(view.model.hostKey).toBe('primary');
  const system = executeForTest.mock.calls.at(-2)[0].messages[0].content;
  expect(system).toContain(require('../../src/services/voice/presentation').VOICE_PRESENTATION_INSTRUCTION);
  expect(system).toContain('private information');
  expect(system).not.toMatch(/<show kind="(?:page|secret)"/);
  expect(executeForTest.mock.calls.at(-2)).toMatchObject([{ model: 'synthetic-primary' },
    { requireIdleHost: true, conversationContinuity: { state: 'primary' } }]);
  expect(executeForTest.mock.calls.at(-1)).toMatchObject([
    { model: 'synthetic-primary', options: { num_ctx: 32768 } },
    { hostUrl: 'http://127.0.0.1:11434', sourcePolicy: 'local-only' }]);
  expect(view.tools).not.toHaveProperty('conversationRelay');
  expect(view.tools.receipts).toMatchObject([{ tool: 'family_open_view', view: 'ecosystem', status: 'completed', browserApplied: false }]);
  expect(view.display).toMatchObject([{ kind: 'page', body: 'ecosystem' }]);
  expect(await readTimer()).toMatchObject({ id: running.id, endsAt: running.endsAt });
  expect(runs.size).toBe(4);
  expect(executeForTest).toHaveBeenCalledTimes(7);
  const history = (await request(app).get(path + '/history').expect(200)).body.data;
  expect(history.turns).toHaveLength(4);
  expect(history.turns.flatMap(turn => turn.toolEvidence.receipts).map(row => row.tool).sort())
    .toEqual(['family_kitchen_timer', 'family_kitchen_timer', 'family_open_view']);
  expect(history.turns.find(turn => turn.traceId === guardian.traceId).toolEvidence.conversationRelay)
    .toEqual(guardian.tools.conversationRelay);
  const exposed = JSON.stringify([timer, guardian, view, history]);
  for (const key of [providerKey, nativeKey, 'AgentX-Turn ']) expect(exposed).not.toContain(key);
});

test('an explicit Family text drawing through Hermes queues one image without offering navigation', async () => {
  const images = require('../../src/services/images/imageService');
  const operation = { id: randomUUID(), state: 'queued', runtimeRestored: false };
  const status = jest.spyOn(images, 'status').mockReturnValue({
    configured: true, conversationProfile: { id: 'fixture', width: 1024, height: 1024 }
  });
  const accept = jest.spyOn(images, 'accept').mockResolvedValue(operation);
  try {
    const { session } = (await request(app).post(base + '/sessions')
      .send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' }).expect(201)).body.data;
    const text = 'Dessine une patinoire de hockey sur un lac gelé, avec des sapins enneigés et un petit chalet. Style affiche de voyage vintage, sans texte.';
    const response = await request(app).post(base + '/sessions/' + session.sessionId + '/turns/text')
      .send({ text, turnId: randomUUID(), channel: 'text', language: 'fr', stream: true }).expect(200);
    const frames = response.text.trim().split('\n').map(JSON.parse);
    const done = frames.find(frame => frame.type === 'done').data;
    expect(runs.size).toBe(1);
    const [runId, run] = [...runs][0];
    expect(run.status).toBe(200);
    expect(run.payload.messages.at(-1).content).toBe(text);
    expect(executeForTest).toHaveBeenCalledTimes(1);
    const [body] = executeForTest.mock.calls[0];
    expect(body.messages.at(-1).content).toContain(text);
    expect((body.tools || []).map(tool => tool.function.name)).not.toContain('family_open_view');
    expect(done).toMatchObject({ familyDrawing: true, routing: { backend: 'hermes' }, model: { hostKey: 'primary' },
      tools: { runtime: 'hermes', profile: 'family', runId } });
    expect(done.handoff).toBeUndefined();
    const card = { kind: 'image', source: 'local', operation };
    expect(frames.filter(frame => frame.type === 'show')).toMatchObject([{ block: card }]);
    expect(done.display).toMatchObject([card]);
    await complete(run.payload).expect(409);
    expect(accept).toHaveBeenCalledTimes(1);
    expect(accept.mock.calls[0]).toMatchObject([{ prompt: expect.stringContaining('Une patinoire sur un lac gelé') },
      { conversation: { surface: 'household', sessionId: session.sessionId, packId: 'kidx_nestor', scopeId: 'family' } }]);
  } finally {
    status.mockRestore();
    accept.mockRestore();
  }
});

test('a streamed Family follow-up opens Hermes during note recall but waits for both sources before generation', async () => {
  const { session } = (await request(app).post(base + '/sessions')
    .send({ packId: 'kidx_nestor', modeId: 'family', scopeId: 'family' }).expect(201)).body.data;
  const path = base + '/sessions/' + session.sessionId;
  async function turn(text) {
    const reply = await request(app).post(path + '/turns/text')
      .send({ text, turnId: randomUUID(), channel: 'voice', language: 'fr', stream: true }).expect(200);
    const events = reply.text.trim().split('\n').map(JSON.parse);
    return events.find(e => e.type === 'done')?.data;
  }
  expect((await turn('Quel jour avant samedi ?')).reply.text).toBe('Vendredi.');
  const text = 'Et le lendemain ?';
  const order = [], notes = Promise.withResolvers();
  nativePost.mockImplementationOnce(() => order.push('native POST'));
  providerCalled.mockImplementationOnce(() => {
    order.push('provider');
    setImmediate(notes.resolve);
  });
  const execute = executeForTest.getMockImplementation();
  executeForTest.mockImplementationOnce((...args) => {
    order.push('generation');
    return execute(...args);
  });
  recall.mockImplementationOnce(options => originalRecall({ ...options,
    notes: { search: async () => {
      order.push('notes pending');
      await notes.promise;
      order.push('notes ready');
      return { notes: [{ text: 'Synthetic family note.' }] };
    } },
    readKnowledge: async () => {
      order.push('documents pending');
      await new Promise(resolve => setImmediate(resolve));
      order.push('documents ready');
      return { context: 'Synthetic approved document.', enabled: true, used: true, sourceCount: 1, status: 'ready' };
    }
  }));
  // If a regression waits for notes before the POST, drain the request so
  // the ordering assertion fails without leaving a pending HTTP connection.
  const guard = setTimeout(notes.resolve, 3000);
  const result = await turn(text).finally(() => clearTimeout(guard));
  expect(order).toEqual(['notes pending', 'native POST', 'provider', 'notes ready',
    'documents pending', 'documents ready', 'generation']);
  expect(executeForTest).toHaveBeenCalledTimes(2);
  expect(nativePost.mock.calls.at(-1)[0]).toEqual({
    instructions: expect.stringMatching(/^AgentX-Turn [0-9a-f-]{36}$/), input: [{ role: 'user', content: text }]
  });
  expect(result).toMatchObject({ reply: { text: 'Samedi.' }, routing: { source: 'hermes/family' },
    knowledge: { status: 'ready', used: true, sourceCount: 1 },
    serverTimings: { agent: { accepted: expect.any(Number), firstDelta: expect.any(Number) } } });
  expect(runs.size).toBe(2);
  expect([...runs.values()].at(-1).payload.messages.at(-1)).toEqual({ role: 'user', content: text });
  const [{ messages }] = executeForTest.mock.calls.at(-1);
  expect(messages.at(-2)).toMatchObject({ role: 'assistant', content: 'Vendredi.' });
  const content = messages.at(-1).content;
  const selected = content.match(/<selected_context>\n([\s\S]+?)\n<\/selected_context>/)?.[1];
  expect(selected).toContain('Saved notes:\n- Synthetic family note.\n\nApproved knowledge:\nSynthetic approved document.');
  expect(content.endsWith('Current user request:\n' + text)).toBe(true);
  const history = (await request(app).get(path + '/history').expect(200)).body.data;
  const saved = history.turns.find(t => t.traceId === result.traceId);
  expect(saved).toMatchObject({ inputText: text, knowledgeStatus: 'ready', knowledgeSourceCount: 1 });
  expect(saved.serverTimings.agent).toEqual(result.serverTimings.agent);
});
