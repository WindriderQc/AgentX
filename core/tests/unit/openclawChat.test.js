'use strict';
jest.mock('../../src/services/routing/inferenceTelemetry', () => ({ recordInference: jest.fn() }));
jest.mock('../../src/services/chat/chatPromptHelpers', () => ({ getActivePrompt: jest.fn(async () => ({ systemPrompt: 'Core persona', name: 'persona', version: 2 })), buildSystemPrompt: jest.fn(() => 'Core persona and RAG') }));
jest.mock('../../src/helpers/userHelpers', () => ({ getOrCreateProfile: jest.fn(async () => ({ preferences: 'Core memory' })) }));
jest.mock('../../src/services/chat/chatOrchestrationPrelude', () => ({ prepareChatOrchestration: jest.fn(async () => ({ ragContext: 'Core RAG', ragUsed: true, ragSources: [], webSearchResults: [] })) }));
jest.mock('../../src/services/chat/conversationPersistence', () => ({ persistConversation: jest.fn(async () => ({ conversation: { _id: 'core-conversation' }, assistantMessageId: 'assistant', persistence: { saved: true } })) }));
const { handleOpenClawChat, withOpenClawChat } = require('../../src/services/chat/openclawChat');
const { persistConversation } = require('../../src/services/chat/conversationPersistence');
const { prepareChatOrchestration } = require('../../src/services/chat/chatOrchestrationPrelude');
const request = () => ({ model: 'openclaw:model:fixture/model', message: 'Current turn', messages: [{ role: 'user', content: 'Canonical earlier turn' }], conversationId: 'core-conversation', clientTurnId: 'core-turn', userId: 'owner', options: { num_predict: 64 } });
beforeEach(() => jest.clearAllMocks());

test('native execution receives canonical screenshot parts and history keeps only their ids', async () => {
    const image = require('../helpers/playgroundAttachmentFixture')();
    const client = { execute: jest.fn(async () => ({ text: 'Synthetic screen answer', receipt: {}, partial: false })) };
    try {
        await handleOpenClawChat({ ...request(), attachmentIds: [image.reference.id] }, client);
        expect(client.execute.mock.calls[0][0].messages.at(-1).content).toEqual([
            { type: 'input_text', text: 'Current turn' },
            { type: 'input_image', source: { type: 'base64', media_type: 'image/png', data: image.png } }
        ]);
        expect(persistConversation).toHaveBeenCalledWith(expect.objectContaining({ attachmentIds: [image.reference.id] }));
    } finally { image.restore(); }
});

test('Core supplies and persists canonical context while OpenClaw executes only the selected source', async () => {
    const receipt = { source: 'openclaw', mode: 'model', usage: { input: 7, output: 2, cacheRead: 3, cacheWrite: 0, total: 12 }, cost: { nanodollars: 100, source: 'runtime-estimate' } };
    const client = { execute: jest.fn(async () => ({ text: 'answer', finishReason: 'stop', partial: false, receipt })) };
    const result = await handleOpenClawChat(request(), client);
    expect(client.execute.mock.calls[0][0]).toMatchObject({ execution: { source: 'openclaw', mode: 'model', model: 'fixture/model' },
        sessionId: 'core-conversation', messages: [{ role: 'system', content: 'Core persona and RAG' }, { role: 'user', content: 'Canonical earlier turn' }, { role: 'user', content: 'Current turn' }] });
    expect(prepareChatOrchestration.mock.calls[0][0]).not.toHaveProperty('target');
    expect(persistConversation.mock.calls[0][0]).toMatchObject({ conversationId: 'core-conversation', clientTurnId: 'core-turn', assistantContent: 'answer', metadata: { executionReceipt: receipt } });
    expect(result.stats.usage.promptTokens).toBe(10);
    expect(require('../../src/services/routing/inferenceTelemetry').recordInference).toHaveBeenCalledWith(expect.objectContaining({ executionSource: 'openclaw', executionMode: 'model', tokensIn: 10, tokensOut: 2 }));
});
test('uncertain failure retains partial output and unknown cost without switching to local inference', async () => {
    const onError = jest.fn(); const local = jest.fn();
    const client = { execute: jest.fn(async () => { throw Object.assign(new Error('failed'), { partialResponse: 'partial', executionState: 'unknown' }); }) };
    await withOpenClawChat(local, client)({ ...request(), onToken: jest.fn(), onError });
    expect(local).not.toHaveBeenCalled(); expect(client.execute).toHaveBeenCalledTimes(1); expect(onError).toHaveBeenCalled();
    expect(require('../../src/services/routing/inferenceTelemetry').recordInference).toHaveBeenCalledWith(expect.objectContaining({ tokensIn: null, tokensOut: null, fallbackUsed: null, status: 'error' }));
    expect(persistConversation.mock.calls[0][0]).toMatchObject({ assistantContent: 'partial', stats: null,
        metadata: { partial: true, executionReceipt: { cost: null, usage: null, completion: 'unknown' } } });
});
test('the existing local chat path receives the exact original request', async () => {
    const input = { model: 'qwen:8b', message: 'hello' }; const local = jest.fn(async () => 'local'); const client = { execute: jest.fn() };
    expect(await withOpenClawChat(local, client)(input)).toBe('local'); expect(local).toHaveBeenCalledWith(input); expect(client.execute).not.toHaveBeenCalled();
});

test('a Playground native profile receives no system instructions or generation overrides', async () => {
  const client = { execute: jest.fn(async () => ({ text: 'Native answer', receipt: {}, partial: false })) };
  await handleOpenClawChat({ ...request(), model: 'openclaw:agent:lab', options: {}, conversationFeatures: {
    omitPlaygroundPersona: true, profileContext: false
  } }, client);
  const turn = client.execute.mock.calls[0][0];
  expect(turn.messages.some(message => message.role === 'system')).toBe(false);
  expect(turn.parameters).toEqual({});
  expect(require('../../src/helpers/userHelpers').getOrCreateProfile).not.toHaveBeenCalled();
});

test('a spoken native turn uses its own instructions and separates its display from speech', async () => {
  const client = { execute: jest.fn(async () => ({ text: 'Summary.<show>Details.</show>', receipt: {} })) };
  const result = await handleOpenClawChat({ ...request(), model: 'openclaw:agent:lab', options: {},
    conversationFeatures: { playgroundVoice: 'en', omitPlaygroundPersona: true, profileContext: false }
  }, client);
  expect(client.execute.mock.calls[0][0].messages.some(message => message.role === 'system')).toBe(false);
  expect(result).toMatchObject({ response: 'Summary.\nDetails.', speech: 'Summary.' });
  expect(persistConversation).toHaveBeenCalledWith(expect.objectContaining({ assistantContent: result.response }));
});

test.each([false, true])('native sources require an explicit scoped opt-in (%s)', async optIn => {
  const previous = process.env.RAG_ENABLED;
  process.env.RAG_ENABLED = 'true';
  try {
    const client = { execute: jest.fn(async () => ({ text: 'Answer', receipt: {} })) };
    prepareChatOrchestration.mockResolvedValueOnce({ ragContext: 'Retrieval', webSearchContext: 'Web', ragSources: [], webSearchResults: [] });
    await handleOpenClawChat({ ...request(), model: 'openclaw:agent:lab', system: 'Drawer persona', options: {},
      messages: [{ role: 'system', content: 'Old persona' }, { role: 'assistant', content: 'Native earlier turn' }],
      useRag: true, enableWebSearch: true, conversationFeatures: {
        omitPlaygroundPersona: true, profileContext: false, nativeChatSources: optIn
      } }, client);
    expect(prepareChatOrchestration).toHaveBeenCalledWith(expect.objectContaining({ ragRequested: optIn, enableWebSearch: optIn }));
    const messages = client.execute.mock.calls[0][0].messages;
    expect(messages.filter(turn => turn.role === 'system')).toEqual([]);
    expect(messages.map(turn => turn.content)).toEqual(['Native earlier turn',
      ...(optIn ? ['Core persona and RAG', 'Reference web results:\n\nWeb'] : []), 'Current turn']);
  } finally {
    if (previous === undefined) delete process.env.RAG_ENABLED;
    else process.env.RAG_ENABLED = previous;
  }
});
