'use strict';

const { createConversationExecutor } = require('../../surfaces/household/conversation-executor');
const { packById } = require('../../surfaces/household/packs');
const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
const { createRelayContinuation } = require('../../src/services/routing/conversationRelayContinuation');

const env = { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' };
const primary = 'http://127.0.0.1:11434', guardian = 'http://127.0.0.2:11434';
function setup() {
  const primaryPin = { model: 'main', hostUrl: primary, pinAligned: true, contextSize: 8192 };
  const w = { blocked: true, resident: { name: 'spare', context_length: 4096 }, backup: 'spare', primaryPin };
  const execute = jest.fn(async (body, options) => {
    if (w.blocked && body.model === 'main') throw Object.assign(new Error('busy'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure: { safeToRetry: true, cause: 'maintenance_active' }
    });
    return { ok: true, status: 200, body: { done: true, model: body.model, message: { content: 'Suite confirmée.' } },
      metadata: { model: body.model, conversationContinuity: options.conversationContinuity } };
  });
  const conversation = createConversationContinuity({
    readSnapshot: async () => ({ hosts: { backup: guardian }, tasks: {
      daily_operator: primaryPin, general_chat: primaryPin, voice_persona_chat: primaryPin, nestor_answer_light: primaryPin
    } }),
    readPolicy: () => '{"hosts":["backup"]}', readWork: async () => null, execute,
    deps: { hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: w.backup, contextSize: 4096 }] }) },
      assertHostAvailableForConsumer: async () => {}, modelsMatch: (a, b) => a === b,
      fetch: async () => ({ ok: true, json: async () => ({ models: [w.resident] }) }) }
  });
  const native = jest.fn(async request => ({ backend: request.backend, text: 'native' }));
  const inference = { execute: jest.fn(async () => ({ ok: true, body: { message: { content: 'strict' } } })),
    conversation: jest.fn(conversation) };
  const run = createConversationExecutor({ env, inference, consumerContract: 'household-v1',
    agentClient: native, hermesClient: native, opencodeClient: native });
  return Object.assign(w, { execute, inference, run, native });
}
function request(backend = 'agentx', family = false) {
  const pack = packById(family ? 'kidx_nestor' : 'personal_operator');
  return { backend, pack, channel: 'text', turnId: 'second-turn', session: {
    sessionId: 'fixture', packId: pack.id, modeId: pack.defaultMode, scopeId: family ? 'family' : 'personal'
  }, history: [{ role: 'user', content: 'Code 123' }, { role: 'assistant', content: 'Compris' }],
  text: 'Quel code ?', agentxInstructions: 'Scoped private policy', turnContext: 'Secret reference' };
}

test.each(['text', 'voice'])('Core personal %s can use the same bounded dialogue and return on the next turn', async channel => {
  const w = setup();
  const input = { ...request(), channel };
  const answer = await w.run(input);
  expect(answer.tools.conversationRelay).toMatchObject({ completed: true, role: 'relay' });
  expect(answer.metadata.conversationContinuity.state).toBe('backup');
  expect(w.execute.mock.calls[0][0].taskType).toBe(channel === 'text' ? 'general_chat' : 'voice_persona_chat');
  const [requestBody, options] = w.execute.mock.calls[1];
  expect(options.hostUrl).toBe(guardian);
  expect(requestBody.tools).toBeUndefined();
  expect(JSON.stringify(requestBody)).not.toMatch(/Secret reference|Scoped private policy/);
  expect(requestBody.messages.slice(1)).toEqual([...input.history, { role: 'user', content: input.text }]);
  w.blocked = false;
  const back = await w.run({ ...input, turnId: 'third-turn' });
  expect(back.metadata.conversationContinuity.state).toBe('primary');
  expect(w.execute).toHaveBeenCalledTimes(3);
  expect(w.inference.execute).not.toHaveBeenCalled();
});

test('family and personal keep different task selection and scoped instructions', async () => {
  const w = setup();
  const result = await w.run(request('agentx', true));
  expect(result.metadata.conversationContinuity.state).toBe('backup');
  expect(w.execute.mock.calls[0][0].taskType).toBe('nestor_answer_light');
  expect(w.execute.mock.calls[1][0].messages[0].content).toMatch(/adaptée aux enfants/);
  expect(w.execute.mock.calls[1][0].messages[0].content).not.toMatch(/Scoped private policy/);
});

test.each(['hermes', 'openclaw'])('only a proven active run on the %s adapter permits an independent follow-up', async backend => {
  const w = setup();
  const proof = { state: 'running', authority: backend, sessionKey: 'fixture', runId: 'exact', turnId: 'first-turn' };
  w.native.occupation = async () => proof;
  const result = await w.run(request(backend));
  expect(result.tools.conversationRelay.relayFor).toMatchObject({ authority: backend, runId: 'exact', turnId: 'first-turn' });
  expect(w.native).not.toHaveBeenCalled();
  expect(w.execute).toHaveBeenCalledTimes(1);
  expect(w.execute.mock.calls[0][1].hostUrl).toBe(guardian);
  w.native.occupation = async () => null;
  expect((await w.run(request(backend))).text).toBe('native');
});

test.each([undefined, 'second-turn'])('an unproven or repeated native turn (%s) cannot become its own follow-up', async turnId => {
  const w = setup();
  w.native.occupation = async () => ({ state: 'running', authority: 'openclaw', sessionKey: 'fixture', runId: 'exact', turnId });
  const result = await w.run(request('openclaw'));
  expect(result.metadata.conversationContinuity.state).toBe('status_only');
  expect(w.execute).not.toHaveBeenCalled();
  expect(w.native).not.toHaveBeenCalled();
});

test.each(['authority', 'sessionKey', 'runId', 'turnId'])('a changed %s cancels the relay before generation and before further reads', async field => {
  const w = setup();
  const proof = { state: 'running', authority: 'hermes', sessionKey: 'fixture', runId: 'exact', turnId: 'first-turn' };
  const changed = { ...proof, [field]: 'other' };
  w.native.occupation = jest.fn().mockResolvedValueOnce(proof).mockResolvedValueOnce(proof).mockResolvedValue(changed);
  const result = await w.run(request('hermes'));
  expect(result.metadata.conversationContinuity.state).toBe('status_only');
  expect(w.native).not.toHaveBeenCalled();
  expect(w.execute).not.toHaveBeenCalled();
  const continuation = createRelayContinuation({ options: { observeOccupation: async () => changed },
    reduced: { messages: [] }, occupation: proof });
  await expect(continuation.assertOccupied()).rejects.toMatchObject({ code: 'RELAY_OCCUPATION_CHANGED' });
});

test.each(['opencode', 'hermes', 'openclaw'])('a failed native %s turn cannot be replayed by Core', async backend => {
  const w = setup();
  w.native.mockRejectedValueOnce(Object.assign(new Error('unknown native execution'), { code: 'INFERENCE_TIMEOUT' }));
  await expect(w.run(request(backend))).rejects.toThrow('unknown native execution');
  expect(w.native).toHaveBeenCalledTimes(1);
  expect(w.inference.conversation).not.toHaveBeenCalled();
  expect(w.execute).not.toHaveBeenCalled();
});

test('no new continuity path for explicit, ephemeral, structured or attached turns', async () => {
  const w = setup();
  const input = request();
  for (const overrides of [{ model: 'specific' }, { session: { ...input.session, ephemeral: true } },
    { session: { ...input.session, llmx: true } }, { attachments: [{ id: 'asset' }] }, { applicationEvent: {} }]) {
    expect((await w.run({ ...input, ...overrides })).text).toBe('strict');
  }
  expect(w.inference.conversation).not.toHaveBeenCalled();
});

test('lost outcomes never fall through to the strict path', async () => {
  const w = setup();
  w.inference.conversation.mockResolvedValueOnce(undefined);
  await expect(w.run(request())).rejects.toMatchObject({ code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
  expect(w.inference.execute).not.toHaveBeenCalled();
});

test('a named cloud pin or remote proxy is not an automatic guardian', async () => {
  const w = setup();
  w.resident.remote_host = 'https://provider.invalid';
  expect((await w.run(request())).metadata.conversationContinuity.state).toBe('status_only');
  w.backup = 'spare:cloud';
  w.resident = { name: w.backup, context_length: 4096 };
  expect((await w.run(request())).metadata.conversationContinuity.state).toBe('status_only');
  expect(w.execute).toHaveBeenCalledTimes(2);
  w.primaryPin.model = 'openrouter/provider';
  await expect(w.run(request())).rejects.toMatchObject({ code: 'INFERENCE_HOST_INVALID' });
  expect(w.execute).toHaveBeenCalledTimes(2);
});

test.each(['agentx', 'hermes', 'openclaw'])('a repeated %s personal turn keeps the original receipt', async backend => {
  const { prepare } = require('../../surfaces/household/persona-relay-turn');
  const { session, text, turnId } = request(backend);
  const conversations = { acceptTurn: jest.fn().mockResolvedValueOnce({ duplicate: false }).mockResolvedValueOnce({ duplicate: true }) };
  const options = { session, backend, conversationEnv: env, clientTurnId: turnId, userText: text, channel: 'text', conversations };
  const first = {}, second = {};
  await prepare({ ...options, entry: first });
  await prepare({ ...options, entry: second });
  expect(conversations.acceptTurn.mock.calls[1]).toEqual(conversations.acceptTurn.mock.calls[0]);
  expect(first).toMatchObject({ relayIntake: true, relayDuplicate: false });
  expect(second).toMatchObject({ relayIntake: true, relayDuplicate: true, auditWritten: true });
});

test('reserved work, explicit selections and native OpenCode journals retain their own intake', async () => {
  const { prepare } = require('../../surfaces/household/persona-relay-turn');
  const { session, text, turnId } = request();
  const conversations = { acceptTurn: jest.fn() };
  for (const overrides of [{ entry: { workId: 'accepted' } }, { session: { ...session, modeId: 'open' } },
    { session: { ...session, ephemeral: true } }, { backend: 'opencode' }]) {
    await prepare({ entry: {}, session, backend: 'agentx', conversationEnv: env, clientTurnId: turnId,
      userText: text, channel: 'text', conversations, ...overrides });
  }
  expect(conversations.acceptTurn).not.toHaveBeenCalled();
});

it('uses precise limitations only for ticket writes and missing dialogue', () => {
  const { nativeRelayLimit } = require('../../src/services/routing/conversationIntent');
  const limit = (content, prior = []) => nativeRelayLimit([...prior, { role: 'user', content }]);
  expect(limit('Crée une issue sur GitHub.').text).toMatch(/aucun billet/i);
  expect(limit('Please file a GitHub issue for the tests.').text).toMatch(/no ticket/i);
  expect(limit('Can you resume our discussion?').text).toMatch(/which topic/i);
  expect(limit('Peux-tu poursuivre notre discussion ?').text).toMatch(/quel sujet/i);
  expect(limit('Relis notre échange.', [{ role: 'user', content: 'Les trains.' }])).toBeNull();
  for (const input of ['Comment créer une issue sur GitHub ?', 'Je parlais des billets du Pipeline.',
    'Reprenons la discussion sur les trains.', 'Don’t open a GitHub issue.', 'Can you draft a GitHub issue?']) {
    expect(limit(input)).toBeNull();
  }
});
