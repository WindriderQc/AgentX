const { PassThrough } = require('node:stream');
const mockFetch = jest.fn();
const mockGetActivePrompt = jest.fn();
const mockBuildSystemPrompt = jest.fn();
const mockGetOrCreateProfile = jest.fn();
const mockPersistConversation = jest.fn();
const mockFindConversationForUpdate = jest.fn();
const mockGetHostPreference = jest.fn();

jest.mock('node-fetch', () => mockFetch);
jest.mock('../../src/services/modelGenerationControls', () => ({ getModelGenerationControls: jest.fn(async () => ({ thinkingLevels: ['high'] })) }));
jest.mock('../../src/services/chat/chatPromptHelpers', () => ({
  isThinkingModel: jest.fn(() => false),
  getActivePrompt: mockGetActivePrompt,
  buildSystemPrompt: mockBuildSystemPrompt
}));
jest.mock('../../src/helpers/userHelpers', () => ({
  getOrCreateProfile: mockGetOrCreateProfile
}));
jest.mock('../../src/helpers/ollamaResponseHandler', () => ({
  buildOllamaPayload: jest.fn(({ model, messages, options, streamEnabled }) => ({
    model,
    messages,
    options,
    stream: streamEnabled
  })),
  buildOllamaStats: jest.fn((data, content = '') => {
    const promptTokens = data.prompt_eval_count || 0;
    const completionTokens = data.eval_count || 0;
    const evalDuration = data.eval_duration || 0;
    const hasContent = typeof content === 'string' && content.trim().length > 0;
    return {
      usage: {
        promptTokens,
        completionTokens,
        totalTokens: promptTokens + completionTokens
      },
      performance: {
        totalDuration: data.total_duration || 0,
        evalDuration,
        tokensPerSecond: hasContent && completionTokens > 0 && evalDuration > 0
          ? Number((completionTokens / (evalDuration / 1e9)).toFixed(2))
          : null
      }
    };
  }),
  ollamaPhaseTimings: jest.requireActual('../../src/helpers/ollamaResponseHandler').ollamaPhaseTimings,
  isThinkingModel: jest.fn(() => false),
  extractResponse: jest.fn()
}));
jest.mock('../../src/helpers/ollamaUtils', () => ({
  sanitizeOptions: jest.fn((options) => ({ ...options })),
  resolveTarget: jest.fn((target) => target || 'http://192.0.2.66:11434')
}));
jest.mock('../../src/services/modelRouter', () => ({
  routeRequest: jest.fn(),
  getTargetForModel: jest.fn(() => 'http://192.0.2.66:11434'),
  recordInference: jest.fn()
}));
jest.mock('../../src/services/hostPreferenceService', () => {
  const primitives = jest.requireActual('../../src/services/hostPinPrimitives');
  return {
    getByHost: mockGetHostPreference,
    hasActiveBenchmarkClaim: jest.fn(() => false),
    resolvePinnedRuntimeOptions: primitives.resolvePinnedRuntimeOptions
  };
});
jest.mock('../../src/services/inferenceAdmissionService', () => ({
  beginInferenceAdmission: jest.fn(async ({ signal } = {}) => ({
    signal: signal || new AbortController().signal,
    markDispatched: jest.fn(),
    assertActive: jest.fn(),
    complete: jest.fn(async () => ({ released: true })),
    abandon: jest.fn(async () => ({ released: true }))
  }))
}));
jest.mock('../../src/services/chat/ragContextBuilder', () => ({
  buildRagContext: jest.fn()
}));
jest.mock('../../src/services/chat/conversationPersistence', () => ({
  persistConversation: mockPersistConversation,
  findConversationForUpdate: mockFindConversationForUpdate
}));
jest.mock('../../src/services/ragServiceClient', () => ({
  getRagServiceClient: jest.fn()
}));
jest.mock('../../config/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn()
}));
jest.mock('../../models/Conversation', () => jest.fn());

const { handleChatRequestStream } = require('../../src/services/chatServiceStream');
const { routeRequest, recordInference } = require('../../src/services/modelRouter');
const { buildOllamaPayload, buildOllamaStats } = require('../../src/helpers/ollamaResponseHandler');
const { beginInferenceAdmission } = require('../../src/services/inferenceAdmissionService');

describe('chatServiceStream', () => {
  it('streams screenshot bytes only to the exact vision model and persists references', async () => {
    const image = require('../helpers/playgroundAttachmentFixture')();
    mockFetch.mockImplementation(async url => String(url).endsWith('/api/show')
      ? { ok: true, text: async () => JSON.stringify({ capabilities: ['vision'] }) }
      : { ok: true, body: (async function* () {
        yield Buffer.from(JSON.stringify({ message: { content: 'Synthetic answer' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }) + '\n');
      })() });
    const onComplete = jest.fn(), onError = jest.fn();
    try {
      await handleChatRequestStream({ userId: 'user-1', model: 'fixture-vision', message: 'Explain the screenshot',
        conversationId: '507f1f77bcf86cd799439011', attachmentIds: [image.reference.id],
        target: 'http://192.0.2.66:11434', onToken: jest.fn(), onComplete, onError });
      expect(onError).not.toHaveBeenCalled(); expect(onComplete).toHaveBeenCalled();
      expect(buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({ messages: expect.arrayContaining([
        { role: 'user', content: 'Explain the screenshot', images: [image.png] }
      ]) }));
      expect(mockPersistConversation).toHaveBeenCalledWith(expect.objectContaining({ attachmentIds: [image.reference.id] }));
    } finally { image.restore(); }
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockGetActivePrompt.mockResolvedValue({
      _id: 'prompt-1',
      name: 'default_chat',
      version: 'v1',
      systemPrompt: 'You are helpful.'
    });
    mockBuildSystemPrompt.mockReturnValue('You are helpful.');
    mockGetOrCreateProfile.mockResolvedValue({ about: '', preferences: {} });
    mockPersistConversation.mockResolvedValue({
      conversation: { _id: 'conv-1' },
      assistantMessageId: 'msg-1'
    });
    mockGetHostPreference.mockResolvedValue(null);
    mockFindConversationForUpdate.mockResolvedValue(null);
  });

  it('surfaces Ollama error details without masking them in finally cleanup', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      statusText: 'Bad Request',
      text: jest.fn().mockResolvedValue(JSON.stringify({
        error: 'invalid options: frequency_penalty'
      }))
    });

    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'qwen3:14b',
      message: 'hello',
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0].message).toContain('invalid options: frequency_penalty');
  });

  it('reports a failed history save as an error instead of a done receipt', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'Reply' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }) + '\n');
      })()
    });
    mockPersistConversation.mockRejectedValueOnce(Object.assign(
      new Error('The reply could not be saved to history.'),
      { code: 'CONVERSATION_PERSIST_FAILED', statusCode: 503 }
    ));
    const onComplete = jest.fn();
    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'hello', target: 'http://192.0.2.66:11434',
      onToken: jest.fn(), onThinking: jest.fn(), onComplete, onError
    });

    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      code: 'CONVERSATION_PERSIST_FAILED', statusCode: 503
    }));
  });

  it('classifies missing Ollama models in streaming mode', async () => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: 404,
      statusText: 'Not Found',
      text: jest.fn().mockResolvedValue(JSON.stringify({
        error: "model 'missing-stream-model:latest' not found"
      }))
    });

    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'missing-stream-model:latest',
      message: 'hello',
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toMatchObject({
      code: 'MODEL_UNAVAILABLE',
      statusCode: 404,
      upstreamStatus: 404,
      upstreamMessage: "model 'missing-stream-model:latest' not found"
    });
  });

  it('records streaming router analytics fields on successful auto-routed requests', async () => {
    routeRequest.mockResolvedValue({
      routed: true,
      autoRouted: true,
      classificationMs: 31,
      model: 'qwen3-2507-30b-long-48k',
      target: 'http://192.0.2.66:11434',
      host: 'primary',
      taskType: 'analysis'
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({
          message: { content: 'Hello' },
          done: false
        }) + '\n');
        yield Buffer.from(JSON.stringify({
          done: true,
          eval_count: 5,
          prompt_eval_count: 3,
          total_duration: 2000000000,
          eval_duration: 1000000000,
          prompt_eval_duration: 500000000
        }) + '\n');
      })()
    });

    const onComplete = jest.fn();
    mockGetActivePrompt.mockResolvedValueOnce({
      _id: 'prompt-4',
      name: 'reviewer',
      version: 4,
      systemPrompt: 'Review carefully.'
    });

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'auto',
      message: 'Analyze this',
      persona: 'reviewer',
      promptVersion: 4,
      autoRoute: true,
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete,
      onError: jest.fn()
    });

    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      prompt: {
        name: 'reviewer',
        version: 4,
        exact: true,
        requestedVersion: 4
      },
      routing: expect.objectContaining({
        taskType: 'analysis',
        routed: true,
        autoRouted: true,
        classificationMs: 31,
        routedModel: 'qwen3-2507-30b-long-48k',
        routedHost: 'primary',
        routedHostUrl: 'http://192.0.2.66:11434'
      })
    }));
    expect(mockGetActivePrompt).toHaveBeenCalledWith(undefined, 'reviewer', {
      preferSystem: false,
      promptVersion: 4
    });
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      taskType: 'analysis',
      routed: true,
      autoRouted: true,
      classificationMs: 31,
      routedModel: 'qwen3-2507-30b-long-48k',
      routedHost: 'primary',
      routedHostUrl: 'http://192.0.2.66:11434'
    }));
  });

  it('flushes a voiced summary at the opening tag and persists the full public transcript', async () => {
    const speech = [], written = [];
    let atOpen;
    mockFetch.mockResolvedValue({ ok: true, body: (async function* stream() {
      const chunk = content => Buffer.from(JSON.stringify({ message: { content }, done: false }) + '\n');
      for (const c of 'Summary.<show kind="text" title="Details">') yield chunk(c);
      await new Promise(resolve => setImmediate(resolve)); // Let the stream adapter drain its current buffer.
      atOpen = [...speech];
      yield chunk('For the screen only.</sho');
      yield chunk('w><show kind="secret">Never retain this</show>');
      yield Buffer.from(JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }) + '\n');
    })() });
    const onComplete = jest.fn(), onError = jest.fn();
    await handleChatRequestStream({
      userId: 'user-1', model: 'fixture', message: 'Explain', target: 'http://192.0.2.66:11434',
      conversationFeatures: { playgroundVoice: 'en' },
      onToken: token => written.push(token), onSpeech: event => speech.push(event), onComplete, onError
    });
    expect(onError).not.toHaveBeenCalled();
    expect(atOpen.at(-1)).toEqual({ end: true });
    expect(atOpen.map(e => e.content).join('')).toBe('Summary.');
    expect(speech.map(e => e.content).join('')).toBe('Summary.');
    const response = 'Summary.\nDetails\nFor the screen only.';
    expect(written.join('').trim()).toBe(response);
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ response, speech: 'Summary.' }));
    expect(mockPersistConversation).toHaveBeenCalledWith(expect.objectContaining({
      assistantContent: response, effectiveSystemPrompt: 'You are helpful.'
    }));
    const payload = JSON.parse(mockFetch.mock.calls.find(([url]) => url.endsWith('/api/chat'))[1].body);
    expect(payload.messages[0].content).toContain(require('../../src/services/voice/presentation').VOICE_PRESENTATION_INSTRUCTION);
  });

  it('names the settled route before the first token', async () => {
    routeRequest.mockResolvedValue({
      routed: true, autoRouted: false, model: 'fixture-deep', target: 'http://192.0.2.66:11434', host: 'primary', taskType: 'deep_reasoning'
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'Hello' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }) + '\n');
      })()
    });
    const order = [];
    const onRoute = jest.fn(() => order.push('route'));
    const onComplete = jest.fn(() => order.push('done'));

    await handleChatRequestStream({
      userId: 'user-1', model: 'auto', message: 'Think it through', taskType: 'deep_reasoning', thinkingMode: 'high',
      onRoute, onToken: () => order.push('token'), onComplete, onError: jest.fn()
    });

    expect(order).toEqual(['route', 'token', 'done']);
    expect(onRoute).toHaveBeenCalledWith({
      model: 'fixture-deep',
      target: 'http://192.0.2.66:11434',
      routing: expect.objectContaining({
        taskType: 'deep_reasoning', routed: true, autoRouted: false,
        routedModel: 'fixture-deep', routedHost: 'primary', routedHostUrl: 'http://192.0.2.66:11434'
      })
    });
    const policy = onComplete.mock.calls[0][0].thinkingPolicy;
    expect(policy).toMatchObject({ think: 'high', source: 'explicit' });
    expect(require('../../src/helpers/ollamaResponseHandler').buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({ think: 'high' }));
    expect(mockPersistConversation.mock.calls.at(-1)[0].metadata.thinkingPolicy).toEqual(policy);
    // The terminal receipt carries the same route.
    expect(onComplete.mock.calls[0][0].routing).toEqual(onRoute.mock.calls[0][0].routing);
  });

  // RouteDecision attribution: the stream path used to drop the
  // decision routeRequest built. Assert presence on the recorded row itself.
  it('threads the routeRequest decision onto the streaming telemetry row', async () => {
    const decision = {
      decisionVersion: 1,
      attribution: { caller: 'chat', callerDetail: 'chat-user-1' }
    };
    routeRequest.mockResolvedValue({
      routed: true,
      autoRouted: true,
      classificationMs: 7,
      model: 'qwen3-2507-30b-long-48k',
      target: 'http://192.0.2.66:11434',
      host: 'primary',
      taskType: 'analysis',
      decision
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({
          message: { content: 'Hello' },
          done: false
        }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 2 }) + '\n');
      })()
    });

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'auto',
      message: 'Analyze this',
      autoRoute: true,
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError: jest.fn()
    });

    expect(routeRequest).toHaveBeenCalledWith('Analyze this', expect.objectContaining({
      callerDetail: expect.any(String)
    }));
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success',
      routeDecision: expect.objectContaining({
        outcome: expect.objectContaining({
          stage: 'execution',
          code: 'execution_succeeded'
        })
      }),
      observability: expect.objectContaining({
        contract: expect.objectContaining({ version: 'agentx.inference-contract.v1' }),
        outcome: expect.objectContaining({ visibleFinal: true, completed: true })
      })
    }));
  });

  it('records the Ollama phase timings and time to first output of a streamed chat', async () => {
    routeRequest.mockResolvedValue({
      routed: true,
      model: 'qwen3-2507-30b-long-48k',
      target: 'http://192.0.2.66:11434',
      host: 'primary',
      taskType: 'analysis'
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'Hello' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({
          done: true,
          prompt_eval_count: 12,
          eval_count: 2,
          load_duration: 4_000_000,
          prompt_eval_duration: 250_400_000,
          eval_duration: 90_600_000
        }) + '\n');
      })()
    });

    const onComplete = jest.fn();
    await handleChatRequestStream({
      userId: 'user-1',
      model: 'auto',
      message: 'Analyze this',
      autoRoute: true,
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete,
      onError: jest.fn()
    });

    const recorded = recordInference.mock.calls[0][0];
    const { promptCacheVerdict } = require('../../src/services/routing/promptCacheAttribution');
    const comparison = onComplete.mock.calls[0][0].stats.performance;
    expect(comparison).toMatchObject({
      firstTokenMs: recorded.firstTokenMs,
      promptEvalDuration: 250_400_000,
      promptCacheVerdict: promptCacheVerdict(recorded.promptCache, recorded).verdict
    });
    expect(comparison).not.toHaveProperty('promptCache');
    expect(mockPersistConversation.mock.calls[0][0].stats.performance).toEqual(comparison);
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success',
      tokensIn: 12,
      loadMs: 4,
      promptEvalMs: 250,
      evalMs: 91,
      firstTokenMs: expect.any(Number)
    }));
  });

  it('records streaming upstream failures with a terminal error decision', async () => {
    routeRequest.mockResolvedValue({
      routed: true,
      model: 'qwen3:14b',
      target: 'http://192.0.2.66:11434',
      host: 'primary',
      taskType: 'analysis',
      decision: { decisionVersion: 1, selected: { model: 'qwen3:14b', host: 'primary' } }
    });
    mockFetch.mockRejectedValue(new Error('connection refused'));
    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'qwen3:14b',
      message: 'Analyze this',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error',
      routeDecision: expect.objectContaining({
        outcome: expect.objectContaining({ code: 'upstream_error' })
      })
    }));
  });

  it('honors explicit RAG off and skips profile/history without skipping turn persistence', async () => {
    const previousEnv = process.env.RAG_ENABLED; process.env.RAG_ENABLED = 'true';
    mockFetch.mockResolvedValue({ ok: true, body: (async function* () {
      yield Buffer.from(JSON.stringify({ message: { content: 'Synthetic reply' }, done: true }) + '\n');
    })() });
    try {
      const onError = jest.fn();
      await handleChatRequestStream({ userId: 'user-1', model: 'qwen3:14b', message: 'Current question',
        conversationId: '507f1f77bcf86cd799439011', messages: [{ role: 'assistant', content: 'Synthetic past' }],
        ragEnabled: true, useRag: false, conversationFeatures: { profileContext: false, historyContext: false },
        onToken: jest.fn(), onThinking: jest.fn(), onComplete: jest.fn(), onError });
      expect(onError).not.toHaveBeenCalled();
      expect(mockGetOrCreateProfile).not.toHaveBeenCalled();
      expect(require('../../src/services/chat/ragContextBuilder').buildRagContext).not.toHaveBeenCalled();
      expect(buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({ messages: [
        { role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'Current question' }
      ] }));
      expect(mockPersistConversation).toHaveBeenCalledWith(expect.objectContaining({
        conversationId: '507f1f77bcf86cd799439011', message: 'Current question', assistantContent: 'Synthetic reply'
      }));
    } finally { if (previousEnv === undefined) delete process.env.RAG_ENABLED; else process.env.RAG_ENABLED = previousEnv; }
  });

  it('includes the current user message in the streaming Ollama payload', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({
          message: { content: 'Hello' },
          done: false
        }) + '\n');
        yield Buffer.from(JSON.stringify({
          done: true,
          eval_count: 1,
          prompt_eval_count: 1,
          total_duration: 1000000000,
          eval_duration: 1000000000
        }) + '\n');
      })()
    });

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'qwen3:14b',
      message: 'Stream this',
      messages: [{ role: 'assistant', content: 'Prior answer' }],
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError: jest.fn()
    });

    expect(buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'assistant', content: 'Prior answer' },
        { role: 'user', content: 'Stream this' }
      ]
    }));
  });

  it('rehydrates stored prior turns into the model context for a conversationId continuation', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'Looking at it' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 1, prompt_eval_count: 1 }) + '\n');
      })()
    });
    // Stored earlier turns from the first call of this conversation (#530).
    mockFindConversationForUpdate.mockResolvedValue({
      messages: [
        { role: 'user', content: 'Show me the module' },
        { role: 'assistant', content: 'Here is the module: 150 lines of code' }
      ]
    });

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'qwen3:14b',
      message: 'Which line has the bug?',
      conversationId: '507f1f77bcf86cd799439011',
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError: jest.fn()
    });

    expect(buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Show me the module' },
        { role: 'assistant', content: 'Here is the module: 150 lines of code' },
        { role: 'user', content: 'Which line has the bug?' }
      ]
    }));
    expect(mockFindConversationForUpdate).toHaveBeenCalledWith({
      conversationId: '507f1f77bcf86cd799439011',
      userId: 'user-1'
    });
  });

  it('uses the matching pin context and keep-alive for streaming chat', async () => {
    mockGetHostPreference.mockResolvedValue({
      pinnedModels: [{
        model: 'ax/gemma4:31b-it-qat',
        keepAlive: -1,
        contextSize: 49152, draftNumPredict: 3,
        autoRestore: true
      }]
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'Done' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({
          done: true,
          eval_count: 1,
          prompt_eval_count: 1,
          total_duration: 1000000000,
          eval_duration: 1000000000
        }) + '\n');
      })()
    });
    const onComplete = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'ax/gemma4:31b-it-qat',
      message: 'Think deeply',
      target: 'http://192.0.2.199:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete,
      onError: jest.fn()
    });

    expect(buildOllamaPayload).toHaveBeenCalledWith(expect.objectContaining({
      model: 'ax/gemma4:31b-it-qat',
      options: expect.objectContaining({ num_ctx: 49152, keep_alive: -1, draft_num_predict: 3 })
    }));
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({ numCtx: 49152 }));
    const stats = onComplete.mock.calls[0][0].stats;
    expect(stats.meta.numCtx).toBe(49152);
    expect(stats.performance).not.toHaveProperty('promptEvalDuration');
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      num_ctx: 49152,
      num_ctx_source: 'host_preference_pin'
    }));
  });

  it('keeps authoritative stateless external turns bounded with exact telemetry', async () => {
    routeRequest.mockResolvedValue({
      routed: true,
      model: 'ax/gemma4:26b-a4b-it-qat',
      target: 'http://192.0.2.199:11434',
      host: 'primary',
      taskType: 'nestor_answer_light'
    });
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        const line = JSON.stringify({ message: { content: 'Bonjour.' }, done: false }) + '\n';
        yield Buffer.from(line.slice(0, 17));
        yield Buffer.from(line.slice(17));
        yield Buffer.from(JSON.stringify({
          done: true,
          eval_count: 1,
          prompt_eval_count: 2,
          total_duration: 500000000,
          eval_duration: 100000000
        }) + '\n');
      })()
    });
    const onToken = jest.fn();

    await handleChatRequestStream({
      userId: 'nestor-answer-light',
      callerDetail: 'nestor/turn/answer-light',
      message: 'Allô?',
      system: 'Nestor local system.',
      authoritativeSystem: true,
      persist: false,
      allowTools: false,
      allowRag: false,
      loadUserProfile: false,
      taskType: 'nestor_answer_light',
      onToken,
      onThinking: jest.fn(),
      onComplete: jest.fn(),
      onError: jest.fn()
    });

    expect(mockGetActivePrompt).toHaveBeenCalledWith(
      'Nestor local system.',
      'default_chat',
      { preferSystem: true }
    );
    expect(onToken).toHaveBeenCalledWith('Bonjour.');
    expect(mockGetOrCreateProfile).not.toHaveBeenCalled();
    expect(mockPersistConversation).not.toHaveBeenCalled();
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({
      callerDetail: 'nestor/turn/answer-light',
      taskType: 'nestor_answer_light',
      routedModel: 'ax/gemma4:26b-a4b-it-qat',
      routedHost: 'primary'
    }));
  });

  it('does not report tokens per second when the streaming response is empty', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({
          done: true,
          eval_count: 1,
          prompt_eval_count: 2,
          total_duration: 1000000,
          eval_duration: 1000
        }) + '\n');
      })()
    });

    const onComplete = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1',
      model: 'qwen3:14b',
      message: 'Stream this',
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(),
      onThinking: jest.fn(),
      onComplete,
      onError: jest.fn()
    });

    expect(buildOllamaStats).toHaveBeenCalledWith(expect.objectContaining({
      eval_count: 1,
      prompt_eval_count: 2,
      eval_duration: 1000
    }), '');
    expect(onComplete).toHaveBeenCalledWith(expect.objectContaining({
      response: '',
      stats: expect.objectContaining({
        performance: expect.objectContaining({
          tokensPerSecond: null
        })
      })
    }));
  });

  it('waits for EOF before accepting a terminal NDJSON record', async () => {
    const body = new PassThrough();
    mockFetch.mockResolvedValue({
      ok: true,
      body
    });
    const onComplete = jest.fn();

    const pending = handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'finish cleanly',
      target: 'http://192.0.2.66:11434', onToken: jest.fn(), onThinking: jest.fn(),
      onComplete, onError: jest.fn()
    });
    body.write(JSON.stringify({ message: { content: 'Done' }, done: false }) + '\n');
    body.write(JSON.stringify({ done: true, eval_count: 1, total_duration: 1000000, eval_duration: 1000000 }) + '\n');
    await new Promise(resolve => setImmediate(resolve));

    expect(onComplete).not.toHaveBeenCalled();
    body.end();
    await pending;

    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it('rejects data after a terminal NDJSON record', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ done: true }) + '\n');
        yield Buffer.from(JSON.stringify({ message: { content: 'late' }, done: false }) + '\n');
      })()
    });
    const onComplete = jest.fn();
    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'reject late data',
      target: 'http://192.0.2.66:11434',
      onToken: jest.fn(), onThinking: jest.fn(), onComplete, onError
    });

    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ code: 'OLLAMA_STREAM_INCOMPLETE' }));
  });

  it('rejects a closed stream without an Ollama terminal record', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* stream() {
        yield Buffer.from(JSON.stringify({ message: { content: '(stopped)' }, done: false }) + '\n');
      })()
    });
    const onComplete = jest.fn();
    const onError = jest.fn();

    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'do not wedge',
      target: 'http://192.0.2.66:11434', onToken: jest.fn(), onThinking: jest.fn(),
      onComplete, onError
    });

    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      code: 'OLLAMA_STREAM_INCOMPLETE'
    }));
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  it('keeps quarantine when a stopped stream ends without terminal proof', async () => {
    const controller = new AbortController();
    const lifecycle = {
      signal: new AbortController().signal,
      markDispatched: jest.fn(),
      assertActive: jest.fn(),
      complete: jest.fn(async () => ({ released: true })),
      abandon: jest.fn(async () => ({ quarantined: true }))
    };
    beginInferenceAdmission.mockResolvedValueOnce(lifecycle);
    mockFetch.mockResolvedValue({
      ok: true,
      body: (async function* disconnectingStream() {
        yield Buffer.from(JSON.stringify({ message: { content: 'first' }, done: false }) + '\n');
        controller.abort(new Error('client disconnected'));
        yield Buffer.from(JSON.stringify({ message: { content: 'late' }, done: false }) + '\n');
      })()
    });

    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'disconnect me',
      target: 'http://192.0.2.66:11434', abortSignal: controller.signal,
      onToken: jest.fn(), onThinking: jest.fn(), onComplete: jest.fn(), onError: jest.fn()
    });

    expect(lifecycle.markDispatched).toHaveBeenCalledTimes(1);
    expect(lifecycle.complete).not.toHaveBeenCalled();
    expect(lifecycle.abandon).toHaveBeenCalledWith(expect.objectContaining({
      code: 'OLLAMA_STREAM_INCOMPLETE'
    }));
  });

  it('drains a stopped response to terminal proof without sending or saving late text', async () => {
    const controller = new AbortController();
    // Stop after delivery of the first token, independent of stream prefetch.
    const onToken = jest.fn(() => controller.abort());
    const onComplete = jest.fn();
    const onError = jest.fn();
    let upstreamSignal;
    mockFetch.mockImplementation(async (_url, { signal }) => {
      upstreamSignal = signal;
      return { ok: true, body: (async function* () {
        yield Buffer.from(JSON.stringify({ message: { content: 'first' }, done: false }) + '\n');
        expect(upstreamSignal.aborted).toBe(false);
        yield Buffer.from(JSON.stringify({ message: { content: 'late' }, done: false }) + '\n');
        yield Buffer.from(JSON.stringify({ done: true, eval_count: 2 }) + '\n');
      })() };
    });
    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'stop me',
      target: 'http://192.0.2.66:11434', abortSignal: controller.signal,
      onToken, onThinking: jest.fn(), onComplete, onError
    });
    const lifecycle = await beginInferenceAdmission.mock.results.at(-1).value;
    expect(lifecycle.complete).toHaveBeenCalledTimes(1);
    expect(lifecycle.abandon).not.toHaveBeenCalled();
    expect(upstreamSignal.aborted).toBe(false);
    expect(onToken.mock.calls).toEqual([['first']]);
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(mockPersistConversation).not.toHaveBeenCalled();
    expect(recordInference).not.toHaveBeenCalled();
  });

  it('releases an undispatched admission if Stop arrives while acquiring it', async () => {
    const controller = new AbortController();
    const lifecycle = { abandon: jest.fn(), markDispatched: jest.fn() };
    beginInferenceAdmission.mockImplementationOnce(async () => {
      controller.abort();
      return lifecycle;
    });
    await handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'stop before dispatch',
      target: 'http://192.0.2.66:11434', abortSignal: controller.signal,
      onToken: jest.fn(), onThinking: jest.fn(), onComplete: jest.fn(), onError: jest.fn()
    });
    expect(mockFetch).not.toHaveBeenCalledWith(expect.stringMatching(/\/api\/chat$/), expect.anything());
    expect(lifecycle.markDispatched).not.toHaveBeenCalled();
    expect(lifecycle.abandon).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('keeps the upstream deadline while the body is stalled (caller stopped: %s)', async stopped => {
    const controller = new AbortController();
    let upstreamSignal;
    let markStreaming;
    const streaming = new Promise(resolve => { markStreaming = resolve; });
    mockFetch.mockImplementation(async (_url, options) => {
      upstreamSignal = options.signal;
      return {
        ok: true,
        body: (async function* stalledStream() {
          markStreaming();
          await new Promise((resolve, reject) => {
            const abort = () => {
              const error = new Error('aborted');
              error.name = 'AbortError';
              reject(error);
            };
            if (upstreamSignal.aborted) abort();
            else upstreamSignal.addEventListener('abort', abort, { once: true });
          });
          yield Buffer.from('');
        })()
      };
    });
    const onError = jest.fn();

    const request = handleChatRequestStream({
      userId: 'user-1', model: 'qwen3:14b', message: 'bounded deep request',
      target: 'http://192.0.2.66:11434', upstreamTimeoutMs: 20,
      abortSignal: controller.signal,
      onToken: jest.fn(), onThinking: jest.fn(), onComplete: jest.fn(), onError
    });
    await streaming;
    if (stopped) controller.abort();
    expect(upstreamSignal.aborted).toBe(false);
    await request;

    expect(upstreamSignal.aborted).toBe(true);
    const lifecycle = await beginInferenceAdmission.mock.results.at(-1).value;
    expect(lifecycle.complete).not.toHaveBeenCalled();
    expect(lifecycle.abandon).toHaveBeenCalledTimes(1);
    if (stopped) {
      expect(onError).not.toHaveBeenCalled();
      expect(recordInference).not.toHaveBeenCalled();
      return;
    }
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({
      name: 'AbortError',
      code: 'OLLAMA_TIMEOUT',
      message: 'Ollama request timed out (5m limit).'
    }));
    expect(recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'timeout' }));
  });
});
