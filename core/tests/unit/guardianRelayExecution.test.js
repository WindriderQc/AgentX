'use strict';
const { runLocalConversation } = require('../../surfaces/household/conversation-inference');
const { guardianReadTools } = require('../../surfaces/household/guardian-read-tools');
const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
const packs = require('../../surfaces/household/packs');
const { withInferenceRetry } = require('../../src/services/routing/inferenceRetry');
const { inferenceConflict } = require('../../src/services/runtimeInferenceConflict');
const priority = require('../../src/services/interactivePriorityService');
function fixture({ hermes = false, iss = false, failure = null, resident = true } = {}) {
  const pack = packs.packById(hermes ? 'personal_operator' : 'kidx_nestor');
  let busy = true;
  const execute = jest.fn(async (body, options) => {
    if (body.model === 'synthetic-main') throw Object.assign(Error('busy'), { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED',
      failure: failure || { safeToRetry: true, cause: 'inference_active', holder: { type: 'inference' } } });
    const final = body.messages.some(message => message.role === 'tool');
    return { ok: true, body: { message: { content: final ? 'Le résultat est 13.' : '', ...(!final && { tool_calls: [
      { function: iss ? { name: 'iss_passes', arguments: { hours: 24, visible_only: true, max_passes: 1 } } : { name: 'math', arguments: { operation: 'add', a: 8, b: 5 } } }
    ] }) } }, metadata: { model: body.model, conversationContinuity: options.conversationContinuity } };
  });
  const continuation = createConversationContinuity({ execute, readPolicy: () => '{"hosts":["guardian"]}',
    readSnapshot: async () => ({ hosts: { guardian: 'http://127.0.0.2:11434' }, tasks: {
      [pack.taskType]: { model: 'synthetic-main', hostUrl: 'http://127.0.0.1:11434', pinAligned: true, contextSize: 8192 },
      daily_operator: { model: 'synthetic-main', hostUrl: 'http://127.0.0.1:11434', pinAligned: true, contextSize: 8192 },
      voice_persona_chat: { model: 'synthetic-main', hostUrl: 'http://127.0.0.1:11434', pinAligned: true, contextSize: 8192 }
    } }), observeFamilyOccupation: async () => busy,
    deps: { hostPreferenceService: { getByHost: async () => ({ pinnedModels: [{ model: 'synthetic-guardian', contextSize: 8192 }] }) },
      assertHostAvailableForConsumer: async () => {}, modelsMatch: (a, b) => a === b,
      fetch: async () => ({ ok: true, json: async () => ({ models: resident ? [{ name: 'synthetic-guardian', context_length: 8192 }] : [] }) }) }, log: { warn() {} } });
  const request = { backend: hermes ? 'hermes' : 'agentx', session: { packId: pack.id, modeId: pack.defaultMode, persona: { name: 'Nestor' } },
    pack, text: 'Explique avec un calcul.', channel: 'voice', streaming: false, agentxInstructions: 'Original main instructions',
    guardianTools: guardianReadTools({ HOUSEHOLD_GUARDIAN_TOOLS: iss ? 'iss_passes,weather,math' : 'weather,math' }, {
      readIss: args => require('../../src/services/mcpIssTools').issPasses(args, { now: () => new Date('2026-10-24T22:30:00Z'),
        fetchData: async path => path.endsWith('/tle') ? { response: { ok: false, status: 404 } } : { response: { ok: true, status: 200 }, body: { status: 'success', data: path.includes('satellites')
          ? [{ ts: '2026-10-24T17:03:41.618Z', payload: { noradId: '25544', tle1: '1 25544U 98067A   26297.20915682  .00007800  00000+0  14938-3 0  9991', tle2: '2 25544  51.6335  21.6229 0006884 302.9098  57.1228 15.49030149591752' } }]
          : [{ timeStamp: '2026-10-24T22:18:41.733Z', lat: 30, lon: 0 }] } } }) }),
    ...(hermes && { relayOccupation: async () => ({ authority: 'hermes', state: busy ? 'running' : 'completed', runId: 'original', sessionKey: 'original-session' }) }) };
  return { execute, request, run: () => runLocalConversation({ request, prepared: [{ role: 'user', content: request.text }],
    inference: { conversation: continuation, execute }, consumerContract: {}, env: { HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true' } }),
    clear: () => { busy = false; } };
}
test.each([false, true])('actual relay dispatch executes bounded tools on the same host, no primary replay (Hermes=%s)', async hermes => {
  const w = fixture({ hermes }); const result = await w.run();
  expect(result.text).toBe('Le résultat est 13.');
  const prompt = w.execute.mock.calls.at(-1)[0].messages[0].content;
  expect(prompt).toContain('sans annoncer de relais');
  expect(prompt).toContain('Si une limite');
  expect(prompt.includes('adaptée aux enfants')).toBe(!hermes);
  expect(result.tools).toMatchObject({ status: 'observed', authority: 'agentx/core', receipts: [expect.objectContaining({ tool: 'math', status: 'completed' })],
    conversationRelay: { role: 'relay', completed: true } });
  expect(w.execute.mock.calls.map(([body]) => body.model)).toEqual(hermes
    ? ['synthetic-guardian', 'synthetic-guardian'] : ['synthetic-main', 'synthetic-guardian', 'synthetic-guardian']);
  expect(w.execute.mock.calls.at(-1)[1]).toMatchObject({ hostUrl: 'http://127.0.0.2:11434', retry: { enabled: false } });
});
test('occupation ending after the first model reply stops before any read or additional model request', async () => {
  const w = fixture(); const execute = w.request.guardianTools.execute;
  w.request.guardianTools.execute = jest.fn(execute);
  const native = w.execute.getMockImplementation();
  w.execute.mockImplementation(async (...args) => { const result = await native(...args); w.clear(); return result; });
  await expect(w.run()).rejects.toMatchObject({ code: 'RELAY_OCCUPATION_CHANGED' });
  expect(w.request.guardianTools.execute).not.toHaveBeenCalled();
  expect(w.execute).toHaveBeenCalledTimes(2);
});

test('an unavailable Family principal permits the same read-only guardian to finish without claiming occupation', async () => {
  const w = fixture({ failure: { safeToRetry: true, cause: 'admission_conflict_unclassified', holder: null } });
  w.clear();
  const result = await w.run();
  expect(result.text).toBe('Le résultat est 13.');
  expect(result.tools.conversationRelay.handoffCategory).toBe('unknown');
  expect(result.tools).toMatchObject({ status: 'observed', receipts: [expect.objectContaining({ tool: 'math', status: 'completed' })] });
  expect(w.execute.mock.calls.map(([body]) => body.model)).toEqual(['synthetic-main', 'synthetic-guardian', 'synthetic-guardian']);
});

test('Family receives a real canonical ISS computation within its unchanged relay budget, with no observer coordinates', async () => {
  const w = fixture({ iss: true }); const result = await w.run();
  expect(result.tools.receipts).toEqual([expect.objectContaining({ tool: 'iss_passes', status: 'completed' })]);
  const content = w.execute.mock.calls.at(-1)[0].messages.find(message => message.role === 'tool').content;
  expect(JSON.parse(content)).toMatchObject({ status: 'ok', visiblePassesComplete: true });
  expect(content).not.toContain('observer=v1:');
});


test('Hermes with no principal toolset can recover a native tool refusal only on the same verified guardian', async () => {
  const w = fixture({ hermes: true });
  expect(w.request.familyTools).toBeUndefined();
  w.execute.mockImplementation(async (body, options) => body.tools?.length
    ? { ok: false, body: { error: 'does not support tools' }, metadata: { model: body.model, conversationContinuity: options.conversationContinuity } }
    : { ok: true, body: { message: { content: 'Réponse du même gardien sans outils.' } }, metadata: { model: body.model, conversationContinuity: options.conversationContinuity } });
  const read = w.request.guardianTools.execute = jest.fn();
  const result = await w.run();
  expect(result.text).toBe('Réponse du même gardien sans outils.');
  expect(w.execute.mock.calls.map(([body]) => body.model)).toEqual(['synthetic-guardian', 'synthetic-guardian']);
  expect(w.execute.mock.calls.map(([, options]) => options.hostUrl)).toEqual(['http://127.0.0.2:11434', 'http://127.0.0.2:11434']);
  expect(w.execute.mock.calls[1][0].tools).toBeUndefined();
  expect(w.execute.mock.calls[1][0].messages[0].content).toContain('No tools are available for this answer');
  expect(w.execute.mock.calls[1][0].options.num_ctx).toBe(8192);
  expect(result.tools).toMatchObject({ status: 'not_supported', receipts: [], conversationRelay: { role: 'relay', completed: true } });
  expect(read).not.toHaveBeenCalled();
});

test('the personal guardian explains when an attachment prevents it from answering', async () => {
  const w = fixture({ hermes: true });
  w.request.attachments = [{ id: 'synthetic-attachment' }];
  const result = await w.run();
  expect(result.text).toContain('Le gardien ne peut pas lire ces pièces jointes.');
  expect(result.tools.conversationContinuity).toMatchObject({ state: 'status_only', reason: 'relay_attachments_unavailable' });
  expect(w.execute).not.toHaveBeenCalled();
});

test('a tool refusal never retries after original Hermes occupation ends', async () => {
  const w = fixture({ hermes: true });
  w.execute.mockImplementation(async body => {
    w.clear(); return { ok: false, body: { error: 'does not support tools' }, metadata: { model: body.model } };
  });
  await expect(w.run()).rejects.toMatchObject({ code: 'RELAY_OCCUPATION_CHANGED' });
  expect(w.execute).toHaveBeenCalledTimes(1);
});

describe('Family text during a native image reservation', () => {
  const host = 'http://127.0.0.1:11434';
  const image = { principal: 'core-local-images', kind: 'images' };
  let end, notify, stop, yieldRequest;
  beforeEach(() => {
    end = priority.beginHouseholdTurn();
    notify = jest.fn();
    stop = priority.onWaiting(notify);
    yieldRequest = jest.spyOn(priority, 'requestYield').mockResolvedValue({});
  });
  afterEach(() => { stop(); end(); yieldRequest.mockRestore(); });

  function turn(holder = image, options) {
    const w = fixture(options);
    w.request.channel = 'text';
    w.request.session.scopeId = 'family';
    w.request.history = [{ role: 'user', content: 'Dessine un voilier.' }, { role: 'assistant', content: 'Je prépare le voilier.' }];
    const dispatched = [];
    let reserved = true;
    const release = () => { reserved = false; };
    const wait = jest.fn(release);
    w.execute.mockImplementation(async (body, options) => withInferenceRetry(async () => {
      if (reserved && options.hostUrl === host) {
        const now = new Date();
        const failure = inferenceConflict({ workloads: [{ ...holder, hosts: [host], expiresAt: new Date(+now + 30000) }] },
          { host, mode: 'exclusive' }, now);
        throw Object.assign(Error('busy'), { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', failure });
      }
      dispatched.push(body);
      return { ok: true, body: { message: { content: 'Une explication.' } },
        metadata: { model: body.model, conversationContinuity: options.conversationContinuity } };
    }, { ...options.retry, host: options.hostUrl, wait }));
    return { ...w, wait, release, dispatched };
  }

  test('a real admission refusal goes to the resident guardian without yield or polling, then back to Main', async () => {
    const w = turn();
    const result = await w.run();
    expect(w.wait).not.toHaveBeenCalled();
    expect(yieldRequest).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(result.tools.conversationRelay).toMatchObject({ role: 'relay', hostKey: 'guardian', completed: true,
      handoffCategory: 'image_reserved', primaryRefusal: { code: 'RUNTIME_INFERENCE_ADMISSION_DENIED', cause: 'workload_reserved' } });
    expect(w.dispatched.map(x => x.model)).toEqual(['synthetic-guardian']);
    expect(w.dispatched[0].messages.slice(-3, -1)).toEqual(w.request.history);
    expect(w.dispatched[0].messages.at(-1).content).toBe(w.request.text);
    expect(JSON.stringify(w.dispatched[0])).not.toContain('Original main instructions');
    w.release();
    await w.run();
    expect(w.dispatched.map(x => x.model)).toEqual(['synthetic-guardian', 'synthetic-main']);
  });

  test('a missing resident guardian gives an honest status without a model dispatch', async () => {
    const w = turn(image, { resident: false });
    const result = await w.run();
    expect(w.wait).not.toHaveBeenCalled();
    expect(w.dispatched).toEqual([]);
    expect(result.metadata.conversationContinuity).toMatchObject({ state: 'status_only', handoffCategory: 'image_reserved' });
    expect(result.tools?.conversationRelay).toBeFalsy();
  });

  test.each([
    ['another drawing', image, { requiresFamilyPrimary: true }],
    ['ordinary voice without a scoped guardian', image, { channel: 'voice' }],
    ['another workload', { ...image, kind: 'other' }, {}],
    ['an unrelated image owner', { ...image, principal: 'other' }, {}],
    ['a benchmark', { kind: 'benchmark', principal: 'benchmark-service' }, {}]
  ])('%s retains its interactive wait', async (_, holder, overrides) => {
    const w = turn(holder);
    Object.assign(w.request, overrides);
    await w.run();
    expect(w.wait).toHaveBeenCalledTimes(1);
    expect(yieldRequest).toHaveBeenCalledWith(host);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(w.dispatched.map(x => x.model)).toEqual(['synthetic-main']);
  });
});
