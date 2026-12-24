const { PassThrough } = require('stream');

const {
  TrustedRuntimeServiceError,
  acquireHostHold,
  buildEffectiveRoutingSnapshot,
  createTrustedRuntimeServices,
  executeRoutedInference,
  getHostHoldStatus,
  releaseHostHold,
  touchHostHold
} = require('../../src/extensions/trustedRuntimeServices');

function response({ ok = true, status = 200, body = {}, raw = null, stream = null } = {}) {
  return {
    ok,
    status,
    headers: new Map(),
    body: stream,
    text: jest.fn(async () => raw == null ? JSON.stringify(body) : raw)
  };
}

function inferenceDeps(overrides = {}) {
  return {
    beginInferenceAdmission: jest.fn(async ({ signal } = {}) => ({
      signal: signal || new AbortController().signal,
      markDispatched: jest.fn(),
      assertActive: jest.fn(),
      complete: jest.fn(async () => ({ released: true })),
      abandon: jest.fn(async () => ({ released: true }))
    })),
    getAdvisoryModelForTask: jest.fn(),
    getTargetForModel: jest.fn(() => 'http://ollama.test:11434'),
    resolveHostKey: jest.fn(() => 'primary'),
    assertHostAvailableForConsumer: jest.fn(async () => null),
    validateHostUrl: jest.fn((host) => ({ valid: true, host })),
    hostPreferenceService: {
      // Each test host pins the models its tests route there (#829 pin rule).
      getByHost: jest.fn(async (hostUrl) => ({
        pinnedModels: String(hostUrl).includes('primary.test')
          ? [{ model: 'model-big', contextSize: 65536, keepAlive: -1 }]
          : [{ model: 'model-a', contextSize: 32768, keepAlive: -1 }, { model: 'model-b', contextSize: 32768, keepAlive: -1 }]
      })),
      prepareExclusiveModel: jest.fn(async () => ({ status: 'ready', unloaded: [] }))
    },
    modelsMatch: (left, right) => left === right,
    resolveInferenceContract: jest.fn(async () => ({
      version: 1,
      contextBudget: { windowTokens: 32768 }
    })),
    applyContractOutputLimit: jest.fn(),
    hostGate: {
      acquire: jest.fn(async () => jest.fn()),
      acquireExclusive: jest.fn(async () => jest.fn())
    },
    recordInference: jest.fn(async () => null),
    fetch: jest.fn(async () => response({ body: { model: 'model-a', response: 'ok', done: true } })),
    ...overrides
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function drain(stream) {
  for await (const _chunk of stream) { /* consume through verified EOF */ }
}

describe('trusted runtime services', () => {
  test.each([true, false])('local receipt binds an admitted call to its acknowledged release (%s)', async released => {
    const requestId = require('crypto').randomUUID(), runId = require('crypto').randomUUID();
    const deps = inferenceDeps();
    const admission = await deps.beginInferenceAdmission();
    admission.complete.mockResolvedValueOnce({ released });
    deps.beginInferenceAdmission.mockClear().mockResolvedValueOnce(admission);
    deps.fetch.mockResolvedValueOnce(response({ body: { capabilities: ['vision'] } }))
      .mockResolvedValueOnce(response({ body: { model: 'model-a', done: true, done_reason: 'stop',
        message: { role: 'assistant', content: 'White square.' }, localReceipt: { released: true, runId: 'untrusted' } } }));
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'Describe', images: ['AA=='] }], stream: false
    }, { localReceipt: true, sourcePolicy: 'local-only', consumerContract: 'agentx-vision-v2',
      attribution: { runtime: 'agentx', correlationId: requestId, workItemId: runId } });
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({ requestId }));
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ correlationId: requestId, workItemId: runId }));
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(result.localReceipt).toEqual(released ? { requestId, runId, released } : undefined);
  });

  test('a refused version check before backup admission reaches the next resident host once', async () => {
    const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
    const hosts = { primary: 'http://127.0.0.1:11434', second: 'http://127.0.0.2:11434', third: 'http://127.0.0.3:11434' };
    const deps = inferenceDeps({
      resolveHostKey: url => Object.keys(hosts).find(key => hosts[key] === url),
      readRuntimeVersion: jest.fn(async url => url === hosts.second ? null : '0.30.10')
    });
    deps.assertHostAvailableForConsumer.mockRejectedValueOnce(Object.assign(Error('reserved'), { code: 'BENCHMARK_CLAIM_ACTIVE' }));
    const resident = { ok: true, json: async () => ({ models: [{ name: 'model-a', context_length: 32768 }] }) };
    deps.fetch.mockResolvedValueOnce(resident).mockResolvedValueOnce(resident)
      .mockResolvedValueOnce(response({ body: { model: 'model-a', message: { role: 'assistant', content: 'OK' }, done: true } }));
    const conversation = createConversationContinuity({ deps, readWork: async () => null,
      execute: (input, options) => executeRoutedInference(deps, input, options),
      readPolicy: () => JSON.stringify({ hosts: ['second', 'third'] }),
      readSnapshot: async () => ({ hosts,
        tasks: { daily_operator: { model: 'model-a', hostUrl: hosts.primary, hostKey: 'primary', contextSize: 32768, pinAligned: true } } })
    });
    const result = await conversation({ mode: 'chat', model: 'agentx-primary', messages: [{ role: 'user', content: 'Bonjour' }] });
    expect(result.metadata.conversationContinuity).toMatchObject({ state: 'backup', hostKey: 'third' });
    expect(deps.fetch.mock.calls.map(([url]) => url)).toEqual([
      hosts.second + '/api/ps', hosts.third + '/api/ps', hosts.third + '/api/chat'
    ]);
    expect(deps.beginInferenceAdmission).toHaveBeenCalledTimes(1);
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({ host: hosts.third }));
  });

  test('a resident conversation pin after an embedder reaches native admission with its own load options', async () => {
    const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
    const main = 'http://127.0.0.1:11434', backup = 'http://127.0.0.2:11434';
    const pins = Object.freeze([{ model: 'synthetic-embed', contextSize: 0 },
      { model: 'model-b', contextSize: 8192, keepAlive: -1, numThread: 6 }]);
    const deps = inferenceDeps({ resolveHostKey: host => host === main ? 'primary' : 'backup' });
    deps.hostPreferenceService.getByHost.mockImplementation(async host => ({
      pinnedModels: host === main ? [{ model: 'model-a', contextSize: 32768 }] : pins
    }));
    deps.assertHostAvailableForConsumer.mockRejectedValueOnce(Object.assign(Error('reserved'), { code: 'BENCHMARK_CLAIM_ACTIVE' }));
    deps.fetch.mockResolvedValueOnce({ ok: true, json: async () => ({ models: [
      { name: pins[0].model, context_length: 2048 }, { name: pins[1].model, context_length: 8192 }
    ] }) }).mockResolvedValueOnce(response({ body: { model: 'model-b', message: { role: 'assistant', content: 'OK' }, done: true } }));
    const conversation = createConversationContinuity({ deps, readWork: async () => null,
      execute: (input, options) => executeRoutedInference(deps, input, options),
      readPolicy: () => JSON.stringify({ hosts: ['backup'] }),
      readSnapshot: async () => ({ hosts: { primary: main, backup },
        tasks: { daily_operator: { model: 'model-a', hostUrl: main, hostKey: 'primary', contextSize: 32768, pinAligned: true } } })
    });
    const result = await conversation({ mode: 'chat', model: 'agentx-primary', messages: [{ role: 'user', content: 'Bonjour' }] });
    expect(result.metadata.conversationContinuity).toMatchObject({ state: 'backup', hostKey: 'backup', model: 'model-b' });
    expect(deps.fetch.mock.calls.map(([url]) => url)).toEqual([backup + '/api/ps', backup + '/api/chat']);
    const payload = JSON.parse(deps.fetch.mock.calls[1][1].body);
    expect(payload).toMatchObject({ model: 'model-b', keep_alive: -1, options: { num_ctx: 8192, num_thread: 6 } });
    expect(deps.beginInferenceAdmission).toHaveBeenCalledTimes(1);
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({
      host: backup, model: 'model-b', runtimeOptions: payload.options, keepAlive: -1
    }));
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.markDispatched).toHaveBeenCalledTimes(1);
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(deps.hostPreferenceService.prepareExclusiveModel).not.toHaveBeenCalled();
  });

  test('selects whole history after reserving the pinned context for current sources, tools and output', async () => {
    const { estimateInputTokens } = require('../../src/services/inferenceContractService');
    const required = [{ role: 'system', content: 'Family policy' }, { role: 'user', content: 'Current source material' }];
    const earlier = [{ role: 'user', content: 'Earlier request' }, { role: 'assistant', content: 'Older '.repeat(200) }];
    const recent = [{ role: 'user', content: 'Recent request' }, { role: 'assistant', content: 'Recent answer' }];
    const current = { role: 'user', content: 'Current question' };
    const tools = [{ type: 'function', function: { name: 'fixture_read', description: 'Scoped source reader' } }];
    const selected = [...required, ...recent, current];
    const output = 32;
    const contextSize = estimateInputTokens({ messages: selected, tools }).tokens + output;
    const deps = inferenceDeps();
    deps.hostPreferenceService.getByHost.mockResolvedValue({ pinnedModels: [{ model: 'model-a', contextSize }] });
    const sent = await executeRoutedInference(deps, { mode: 'chat', model: 'model-a',
      messages: [...required, ...earlier, ...recent, current], tools, max_tokens: output },
    { dialogueHistory: { start: 2, count: 4 } });
    const payload = JSON.parse(deps.fetch.mock.calls[0][1].body);
    expect(payload.messages).toEqual(selected);
    expect(payload.tools).toEqual(tools);
    expect(payload.options).toMatchObject({ num_ctx: contextSize, num_predict: output });
    expect(sent.metadata.historyMessageCount).toBe(2);
    expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.objectContaining({ messages: selected, tools }),
      { includeArtifactIdentity: true });
  });

  test('a turn-bound tool reaches only a confirmed local target, including after a route change', async () => {
    const definition = { type: 'function', function: { name: 'scoped_action', parameters: { type: 'object', properties: {} } } };
    const request = { mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'synthetic' }] };
    const offer = { definitions: [definition], containsResult: false };
    const host = 'http://127.0.0.1:11434', sent = [];
    let remote = false;
    const deps = inferenceDeps({ getTargetForModel: () => host, fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith('/api/show')) {
        expect(body).toEqual({ model: 'model-a' });
        return { ok: true, json: async () => ({ details: { format: 'gguf' }, model_info: { 'general.parameter_count': 10 },
          ...(remote && { remote_host: 'https://example.invalid' }) }) };
      }
      sent.push(body);
      return response({ body: { model: 'model-a', done: true, message: { role: 'assistant', content: 'synthetic' } } });
    } });
    await executeRoutedInference(deps, request, { localToolOffer: offer });
    expect(offer.granted).toBe(true);
    expect(sent.at(-1).tools).toEqual([definition]);
    remote = true;
    await executeRoutedInference(deps, request, { localToolOffer: offer });
    expect(offer.granted).toBe(false);
    expect(sent.at(-1).tools).toBeUndefined();
    offer.containsResult = true;
    await expect(executeRoutedInference(deps, { ...request, messages: [{ role: 'tool', content: 'local only' }] }, { localToolOffer: offer }))
      .rejects.toMatchObject({ code: 'LOCAL_TOOL_RESULT_REQUIRES_LOCAL_MODEL' });
    expect(sent).toHaveLength(2);
  });

  test('ephemeral errors are redacted at the real attempt recorder and retain admission policy', async () => {
    const deps = inferenceDeps({ fetch: jest.fn(async () => { throw new Error('SYNTHETIC_PRIVATE_PROVIDER_ERROR'); }) });
    await expect(executeRoutedInference(deps, { mode: 'generate', model: 'model-a', prompt: 'SYNTHETIC_PRIVATE_PROMPT' },
      { contentRetention: 'ephemeral' })).rejects.toThrow('Routed inference failed');
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({ contentRetention: 'ephemeral' }));
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ error: 'ephemeral_inference_failed' }));
    expect(JSON.stringify(deps.recordInference.mock.calls)).not.toMatch(/SYNTHETIC_PRIVATE_(PROVIDER_ERROR|PROMPT)/);
  });

  test('coding inference borrows only the exact task reservation and checks it again after admission', async () => {
    const capacity = require('../../src/services/pipelineCodingCapacity');
    const proof = { principal: 'core-trusted-runtime', workloadAdmissionId: 'coding-admission', workloadGeneration: 'coding-generation' };
    const authorize = jest.spyOn(capacity, 'authorizeInference').mockResolvedValue(proof);
    const deps = inferenceDeps();
    try {
      await executeRoutedInference(deps, { mode: 'generate', model: 'model-a', prompt: 'Make the permitted patch' },
        { hostUrl: 'http://ollama.test:11434', codingCapacity: { pipelineId: '0800', leaseId: 'task-lease' } });
      expect(authorize).toHaveBeenCalledTimes(2);
      expect(authorize.mock.calls[0][1]).toMatchObject({ model: 'model-a', hostUrl: 'http://ollama.test:11434', numCtx: 32768 });
      expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining(proof));
      expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.anything(), { includeArtifactIdentity: true });
    } finally { authorize.mockRestore(); }
  });
  test('structured extraction reaches native chat with its exact schema and no provider envelope', async () => {
    const schema = { type: 'object', required: ['category'], additionalProperties: false,
      properties: { category: { type: 'string', enum: ['A', 'B'] } } };
    const request = { mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'classify' }],
      response_format: { type: 'json_schema', json_schema: { name: 'extraction', strict: true, schema } } };
    for (const format of [undefined, 'json']) {
      const deps = inferenceDeps();
      await executeRoutedInference(deps, { ...request, format });
      const payload = JSON.parse(deps.fetch.mock.calls[0][1].body);
      expect(payload.format).toEqual(format ?? schema);
      expect(payload).not.toHaveProperty('response_format');
    }
  });

  test.each([null, [], {}, 'json'])('invalid extraction schema %j cannot dispatch free-form chat', async schema => {
    const deps = inferenceDeps();
    await expect(executeRoutedInference(deps, { mode: 'chat', model: 'model-a',
      messages: [{ role: 'user', content: 'classify' }], response_format: { type: 'json_schema', json_schema: { schema } }
    })).rejects.toMatchObject({ code: 'INFERENCE_SCHEMA_INVALID', statusCode: 400 });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('accounts for the same tools and tool-call messages sent to the native chat wire', async () => {
    const deps = inferenceDeps();
    const messages = [{ role: 'assistant', content: '',
      tool_calls: [{ function: { name: 'read', arguments: { query: 'Complete input' } } }] }];
    const tools = [{ type: 'function', function: { name: 'read', description: 'Complete tool schema' } }];
    await executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages, tools });
    const payload = JSON.parse(deps.fetch.mock.calls[0][1].body);
    expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.objectContaining({
      messages: payload.messages, tools: payload.tools
    }), { includeArtifactIdentity: true });
    expect(payload.tools).toEqual(tools);
  });

  test('accounts for the same system instruction sent to the native generation wire', async () => {
    const deps = inferenceDeps();
    await executeRoutedInference(deps, { mode: 'generate', model: 'model-a',
      prompt: 'hello', system: 'Complete system instruction' });
    const payload = JSON.parse(deps.fetch.mock.calls[0][1].body);
    expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.objectContaining({
      prompt: payload.prompt, system: payload.system
    }));
  });

  test('source output and disabled thinking reach Ollama while the resident context stays pinned', async () => {
    const deps = inferenceDeps();
    deps.hostPreferenceService.getByHost.mockResolvedValue({ pinnedModels: [
      { model: 'model-a', contextSize: 196608, keepAlive: -1, draftNumPredict: 3 }
    ] });
    const messages = [{ role: 'user', content: 'Implement the reviewed source step' }];
    const tools = [{ type: 'function', function: { name: 'edit', parameters: { type: 'object' } } }];
    await executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages, tools,
      max_tokens: 4096, reasoning_effort: 'none', think: false });
    const payload = JSON.parse(deps.fetch.mock.calls[0][1].body);
    expect(payload.think).toBe(false);
    expect(payload.options).toEqual({ num_ctx: 196608, num_predict: 4096, draft_num_predict: 3 });
    expect(payload.keep_alive).toBe(-1);
    expect(payload.messages).toEqual(messages);
    expect(payload.tools).toEqual(tools);
    expect(deps.hostPreferenceService.prepareExclusiveModel).not.toHaveBeenCalled();
  });

  test('sends an advertised thinking level on its exact host and rejects unsupported effort before dispatch', async () => {
    const getModelGenerationControls = jest.fn(async () => ({ thinkingLevels: ['low', 'high', 'xhigh'] }));
    const deps = inferenceDeps({ getModelGenerationControls });
    const request = { mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'Explain.' }], think: 'xhigh' };
    const result = await executeRoutedInference(deps, request);
    expect(getModelGenerationControls).toHaveBeenCalledWith('http://ollama.test:11434', 'model-a', expect.any(Object));
    expect(JSON.parse(deps.fetch.mock.calls[0][1].body).think).toBe('xhigh');
    expect(result.metadata.thinkingPolicy).toMatchObject({ mode: 'xhigh', think: 'xhigh', source: 'explicit' });
    await expect(executeRoutedInference(deps, { ...request, think: 'medium' }))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_THINKING_LEVEL', statusCode: 400 });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test.each(['medium', 'max'])('keeps an advertised %s gateway effort even when the picker groups it', async effort => {
    const { describeGenerationControls } = require('../../src/services/modelGenerationControls');
    const manifest = { renderer: 'qwen4', thinking: { values: [false, 'low', 'medium', 'high', 'xhigh', 'max'], default: 'high' } };
    const getModelGenerationControls = jest.fn(async () => describeGenerationControls(manifest));
    const deps = inferenceDeps({ getModelGenerationControls });
    const request = { mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'Explain.' }],
      think: effort, reasoning_effort: effort };
    const result = await executeRoutedInference(deps, request);
    expect(JSON.parse(deps.fetch.mock.calls[0][1].body).think).toBe(effort);
    expect(result.metadata.thinkingPolicy).toMatchObject({ mode: effort, think: effort, source: 'explicit' });

    manifest.thinking.values = [false, 'low', 'high', 'xhigh'];
    await expect(executeRoutedInference(deps, request))
      .rejects.toMatchObject({ code: 'UNSUPPORTED_THINKING_LEVEL', statusCode: 400 });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test('vision is verified on the exact routed model and images reach the same admitted request', async () => {
    const deps = inferenceDeps();
    deps.fetch.mockResolvedValueOnce(response({ body: { capabilities: ['completion', 'vision'] } }));
    const messages = [{ role: 'user', content: 'Describe', images: ['synthetic-base64'] }];
    await executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages });
    expect(deps.fetch.mock.calls[0][0]).toBe('http://ollama.test:11434/api/show');
    expect(JSON.parse(deps.fetch.mock.calls[0][1].body)).toEqual({ model: 'model-a' });
    expect(JSON.parse(deps.fetch.mock.calls[1][1].body).messages).toEqual(messages);
    expect(deps.getAdvisoryModelForTask).not.toHaveBeenCalled();
  });
  test('missing vision capability refuses images before inference admission or model substitution', async () => {
    const deps = inferenceDeps();
    await expect(executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'Describe', images: ['image'] }] }))
      .rejects.toMatchObject({ code: 'INFERENCE_VISION_REQUIRED' });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.beginInferenceAdmission).not.toHaveBeenCalled();
  });
  test('retries a refused admission inside the same attributed model call without replaying tools', async () => {
    const deps = inferenceDeps();
    deps.beginInferenceAdmission.mockRejectedValueOnce(Object.assign(new Error('busy'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_DENIED',
      failure: { cause: 'inference_residency_active', retryable: true, safeToRetry: true }
    }));
    const messages = [{ role: 'user', content: 'continue' },
      { role: 'tool', content: 'write already completed; do not replay', tool_call_id: 'tool-1' }];
    const beforeAttempt = jest.fn();
    const attribution = { workItemId: '0654', correlationId: 'same-lease', runtime: 'external', attempt: 1 };
    const result = await executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages }, {
      consumerContract: 'local-test-v1', attribution, beforeAttempt,
      retry: { enabled: true, wait: async () => {} }
    });
    expect(result.retry.attempts).toBe(2);
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(deps.fetch.mock.calls[0][1].body).messages).toEqual(messages);
    expect(deps.recordInference).toHaveBeenCalledTimes(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      ...attribution, routingTrace: expect.objectContaining({ retry: expect.objectContaining({ attempts: 2 }) })
    }));
  });

  test.each([false, true])('only a proven connection refusal before response can release and retry (stream=%s)', async stream => {
    const deps = inferenceDeps();
    deps.fetch.mockRejectedValueOnce(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED', type: 'system' }));
    const result = await executeRoutedInference(deps, { mode: 'generate', model: 'model-a', prompt: 'hello', stream },
      { retry: { enabled: true, wait: async () => {} } });
    expect(result.retry.attempts).toBe(2);
    expect(deps.fetch).toHaveBeenCalledTimes(2);
    const firstScope = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(firstScope.complete).toHaveBeenCalledTimes(1);
    expect(firstScope.abandon).not.toHaveBeenCalled();
  });

  test('a contradictory rejection with partial tool output is quarantined and never retried', async () => {
    const deps = inferenceDeps({ fetch: jest.fn(async () => response({ ok: false, status: 503,
      body: { error: 'busy', message: { tool_calls: [{ function: { name: 'write' } }] } } })) });
    await expect(executeRoutedInference(deps, { mode: 'chat', model: 'model-a', messages: [] },
      { retry: { enabled: true, wait: async () => {} } })).rejects.toBeDefined();
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    const scope = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(scope.abandon).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['RUNTIME_INFERENCE_ADMISSION_DENIED', false],
    ['RUNTIME_INFERENCE_ADMISSION_DENIED', true],
    ['RUNTIME_INFERENCE_RECOVERY_REQUIRED', false],
    ['RUNTIME_INFERENCE_RECOVERY_REQUIRED', true]
  ])('preserves %s without dispatching a provider request (stream=%s)', async (code, stream) => {
    const reason = code === 'RUNTIME_INFERENCE_RECOVERY_REQUIRED' ? 'inference_recovery_required' : 'workload_reserved';
    const refusal = Object.assign(new Error('private coordination details'), { code, statusCode: 503,
      failure: { cause: reason, safeToRetry: true, holder: { principal: 'private-owner' } } });
    const deps = inferenceDeps();
    deps.beginInferenceAdmission.mockRejectedValueOnce(refusal);

    await expect(executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream
    })).rejects.toMatchObject({ code, statusCode: 503, cause: refusal });
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: code,
      outcomeStage: 'admission', outcomeCode: 'pre_dispatch_error', outcomeReasonCode: reason }));
    expect(JSON.stringify(deps.recordInference.mock.calls)).not.toContain('private-owner');

    // A refused turn leaves no sticky failure: once admission succeeds, the
    // next ordinary request can use the same configured local model.
    const recovered = await executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    });
    expect(recovered.body.response).toBe('ok');
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test.each([false, true])('native inference carries the exact host reservation through admission (stream=%s)', async stream => {
    const upstream = new PassThrough();
    const deps = inferenceDeps(stream ? { fetch: jest.fn(async () => response({ stream: upstream })) } : {});
    const claim = { host: 'http://ollama.test:11434', claimBatchId: 'batch', claimGeneration: 'claim-g',
      workloadAdmissionId: 'admission', workloadGeneration: 'workload-g' };
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream
    }, { benchmarkClaims: [{ ...claim, host: 'http://other.test:11434', claimGeneration: 'other' }, claim] });
    expect(deps.assertHostAvailableForConsumer).toHaveBeenCalledTimes(2);
    expect(deps.assertHostAvailableForConsumer).toHaveBeenLastCalledWith(claim.host, expect.objectContaining({
      claimBatchId: 'batch', claimGeneration: 'claim-g', workloadAdmissionId: 'admission',
      workloadGeneration: 'workload-g', benchmarkAuthorized: true
    }));
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({
      principal: 'benchmark-service', workloadAdmissionId: 'admission', workloadGeneration: 'workload-g'
    }));
    if (stream) {
      const reading = drain(result.stream);
      upstream.end('{"model":"model-a","done":true,"prompt_eval_count":3,"eval_count":1}\n');
      await reading;
      await result.completion;
    }
  });

  test('a reservation revoked between preparation and dispatch prevents native inference', async () => {
    const stale = Object.assign(new Error('stale claim'), { code: 'BENCHMARK_CLAIM_PROOF_INVALID' });
    const deps = inferenceDeps({ assertHostAvailableForConsumer: jest.fn()
      .mockResolvedValueOnce(null).mockRejectedValueOnce(stale) });
    await expect(executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    }, { benchmarkClaims: [{ host: 'http://ollama.test:11434', claimBatchId: 'batch', claimGeneration: 'old',
      workloadAdmissionId: 'admission', workloadGeneration: 'workload' }] })).rejects.toMatchObject({ code: 'BENCHMARK_CLAIM_PROOF_INVALID' });
    expect(deps.fetch).not.toHaveBeenCalled();
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.markDispatched).not.toHaveBeenCalled();
    expect(admission.abandon).toHaveBeenCalled();
  });

  test('a claim for another host does not authorize or attribute ordinary native traffic', async () => {
    const deps = inferenceDeps();
    await executeRoutedInference(deps, { mode: 'generate', model: 'model-a', prompt: 'hello' }, {
      benchmarkClaims: [{ host: 'http://other.test:11434', claimBatchId: 'batch', claimGeneration: 'claim' }]
    });
    expect(deps.assertHostAvailableForConsumer.mock.calls[0][1].benchmarkAuthorized).toBeUndefined();
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({
      principal: 'core-trusted-runtime', workloadAdmissionId: null, workloadGeneration: null
    }));
  });
  test('stream completion stays pending after EOF until admission and local release both finish', async () => {
    const upstream = new PassThrough();
    const admissionFinished = deferred();
    const releaseStarted = deferred();
    const releaseFinished = deferred();
    const release = jest.fn(() => { releaseStarted.resolve(); return releaseFinished.promise; });
    const deps = inferenceDeps({
      fetch: jest.fn(async () => response({ stream: upstream })),
      hostGate: { acquire: jest.fn(async () => release) }
    });
    const services = createTrustedRuntimeServices(deps);
    const result = await services.inference.execute({
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    admission.complete.mockImplementation(() => admissionFinished.promise);
    const settled = jest.fn();
    const observed = result.completion?.then(settled);
    const reading = drain(result.stream);
    upstream.end('{"done":true,"prompt_eval_count":7,"eval_count":3}\n');
    await reading;
    try {
      expect(result.completion).toBeInstanceOf(Promise);
      expect(admission.complete).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
      expect(settled).not.toHaveBeenCalled();
      admissionFinished.resolve();
      await releaseStarted.promise;
      expect(settled).not.toHaveBeenCalled();
    } finally {
      admissionFinished.resolve();
      releaseFinished.resolve();
      await observed;
    }
    await expect(result.completion).resolves.toMatchObject({
      completed: true, terminalComplete: true, prompt_eval_count: 7, eval_count: 3
    });
    expect(Object.isFrozen(await result.completion)).toBe(true);
    expect(admission.abandon).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  test.each(['admission completion', 'local release'])('stream completion rejects failed %s even after clean EOF', async stage => {
    const upstream = new PassThrough();
    const failure = new Error(`${stage} failed`);
    const release = jest.fn(async () => { if (stage === 'local release') throw failure; });
    const deps = inferenceDeps({
      fetch: jest.fn(async () => response({ stream: upstream })),
      hostGate: { acquire: jest.fn(async () => release) }
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    if (stage === 'admission completion') admission.complete.mockRejectedValue(failure);
    const reading = drain(result.stream);
    upstream.end('{"done":true}\n');
    await reading;
    await expect(result.completion).rejects.toMatchObject({
      code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', statusCode: 503,
      cause: expect.objectContaining({ message: failure.message })
    });
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(admission.abandon).toHaveBeenCalledTimes(stage === 'admission completion' ? 1 : 0);
    expect(release).toHaveBeenCalledTimes(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'error' }));
  });

  test.each(['broken socket', 'missing terminal'])('interrupted stream completion rejects %s after quarantine and release', async failure => {
    const upstream = new PassThrough();
    const controller = new AbortController();
    const quarantineFinished = deferred();
    const release = jest.fn();
    const deps = inferenceDeps({
      fetch: jest.fn(async () => response({ stream: upstream })),
      hostGate: { acquire: jest.fn(async () => release) }
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    }, { signal: controller.signal });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    admission.abandon.mockImplementation(() => quarantineFinished.promise);
    const settled = jest.fn();
    const observed = result.completion?.then(settled, settled);
    const reading = drain(result.stream);
    controller.abort();
    if (failure === 'broken socket') upstream.destroy(new Error('socket closed'));
    else upstream.end('{"done":false,"response":"partial"}\n');
    await expect(reading).rejects.toBeInstanceOf(Error);
    try {
      expect(result.completion).toBeInstanceOf(Promise);
      expect(settled).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    } finally {
      quarantineFinished.resolve({ quarantined: true });
      await observed;
    }
    await expect(result.completion).rejects.toMatchObject({ code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
    expect(admission.complete).not.toHaveBeenCalled();
    expect(admission.abandon).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledTimes(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: 'cancelled' }));
  });

  test.each(['partial response', 'no complete frame'])('OpenClaw receives one interrupted attempt after %s', async failure => {
    const http = require('node:http');
    const express = require('express');
    const { once } = require('node:events');
    const { registerOpenClawProtocol } = require('../../integrations/runtime-bridges/openclaw/protocol');
    const { createConversationContinuity } = require('../../src/services/routing/conversationContinuity');
    const partial = failure === 'partial response';
    const sent = '{"message":{"content":"partiel"},"done":false}\n';
    const quarantine = deferred(), recorded = deferred(), disconnected = deferred();
    let socket, invocations = 0;
    const provider = http.createServer((req, res) => {
      invocations++;
      req.resume();
      socket = res.socket;
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (partial) res.write(sent);
      else res.end('{"message":{"content":"unfinished');
    });
    const app = express();
    const bridge = http.createServer(app);
    bridge.once('request', (_req, res) => res.once('close', disconnected.resolve));
    const listen = async server => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return 'http://127.0.0.1:' + server.address().port;
    };
    try {
      const hostUrl = await listen(provider);
      const deps = inferenceDeps({
        fetch: jest.fn(require('node-fetch')),
        recordInference: jest.fn(async entry => recorded.resolve(entry))
      });
      const admission = await deps.beginInferenceAdmission();
      deps.beginInferenceAdmission.mockClear().mockResolvedValue(admission);
      admission.abandon.mockImplementation(() => quarantine.promise);
      const conversation = createConversationContinuity({ deps,
        execute: (input, options) => executeRoutedInference(deps, input, options),
        readPolicy: () => JSON.stringify({ hosts: ['backup'] }),
        readSnapshot: async () => ({ hosts: { primary: hostUrl, backup: hostUrl },
          tasks: { daily_operator: { model: 'model-a', hostUrl, hostKey: 'primary', contextSize: 32768, pinAligned: true } } })
      });
      app.use(express.json(), registerOpenClawProtocol({ express, runtimeServices: { inference: { conversation } } }));
      const url = await listen(bridge);
      const deadline = AbortSignal.timeout(5000);
      const client = await fetch(url + '/api/chat', { method: 'POST', signal: deadline,
        headers: { 'content-type': 'application/json', 'x-agentx-continuity': 'conversation', 'x-agentx-busy-reply': 'conversation' },
        body: JSON.stringify({ model: 'agentx-primary', stream: true, messages: [{ role: 'user', content: 'synthetic' }] })
      });
      if (partial) {
        expect(client.status).toBe(200);
        const reader = client.body.getReader();
        let text = '';
        while (text.length < sent.length) {
          const { done, value } = await reader.read();
          expect(done).toBe(false);
          text += Buffer.from(value).toString();
        }
        expect(text).toBe(sent);
        socket.destroy();
        await expect(reader.read()).rejects.toThrow();
        expect(deadline.aborted).toBe(false);
      } else {
        expect(client.status).toBe(409);
        expect(await client.json()).toMatchObject({ executionState: 'unknown', code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
      }
      await disconnected.promise;
      quarantine.resolve({ quarantined: true });
      expect(await recorded.promise).toMatchObject({ status: 'error', outcomeReasonCode: 'terminal_record_unverified',
        routingTrace: { continuity: { state: 'primary' } } });
      expect(invocations).toBe(1);
      expect(deps.fetch).toHaveBeenCalledTimes(1);
      expect(admission.abandon).toHaveBeenCalledTimes(1);
      expect(admission.complete).not.toHaveBeenCalled();
    } finally {
      quarantine.resolve({ quarantined: true });
      for (const server of [bridge, provider]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
    }
  });

  test('caller cancellation after admission drains through EOF and releases without quarantine', async () => {
    const upstream = new PassThrough();
    const controller = new AbortController();
    const deps = inferenceDeps({ fetch: jest.fn(async () => response({ stream: upstream })) });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    }, { signal: controller.signal });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    result.stream.resume();
    controller.abort();
    expect(deps.fetch.mock.calls[0][1].signal.aborted).toBe(false);
    expect(admission.complete).not.toHaveBeenCalled();
    upstream.end(`${JSON.stringify({ done: false, message: { content: 'undelivered' } })}\n${JSON.stringify({ done: true })}\n`);
    await new Promise(resolve => result.stream.once('end', resolve));
    await new Promise(resolve => setImmediate(resolve));
    await expect(result.completion).resolves.toMatchObject({ completed: true, terminalComplete: true });
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(admission.abandon).not.toHaveBeenCalled();
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ status: 'error', error: 'cancelled' }));
  });

  test('cancellation before admission dispatch never calls Ollama', async () => {
    const controller = new AbortController();
    const deps = inferenceDeps();
    deps.hostGate.acquire.mockImplementation(async () => { controller.abort(); return jest.fn(); });
    await expect(executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    }, { signal: controller.signal })).rejects.toMatchObject({ code: 'INFERENCE_CANCELLED' });
    expect(deps.fetch).not.toHaveBeenCalled();
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.markDispatched).not.toHaveBeenCalled();
  });

  test('cancellation while waiting for the first response drains the dispatched request', async () => {
    const upstream = new PassThrough();
    const controller = new AbortController();
    const dispatched = deferred();
    const headers = deferred();
    const deps = inferenceDeps({ fetch: jest.fn(async (_url, options) => {
      dispatched.resolve(options.signal);
      await headers.promise;
      if (options.signal.aborted) throw options.signal.reason;
      return response({ stream: upstream });
    }) });
    const pending = executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    }, { signal: controller.signal });
    const observed = pending.catch(error => error);
    const upstreamSignal = await dispatched.promise;
    controller.abort();
    const abortedBeforeHeaders = upstreamSignal.aborted;
    headers.resolve();
    const result = await observed;
    if (result.stream) {
      const reading = drain(result.stream);
      upstream.end('{"done":true}\n');
      await reading;
      await result.completion;
    }
    expect(abortedBeforeHeaders).toBe(false);
    expect(result).toMatchObject({ ok: true });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(admission.abandon).not.toHaveBeenCalled();
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test('cancelled connection failure before headers cannot retry the dispatched call', async () => {
    const controller = new AbortController();
    const deps = inferenceDeps({ fetch: jest.fn(async () => {
      controller.abort();
      throw Object.assign(new Error('Connection refused'), { type: 'system', code: 'ECONNREFUSED' });
    }) });
    await expect(executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    }, { signal: controller.signal, retry: { enabled: true } })).rejects.toMatchObject({ code: 'INFERENCE_CANCELLED' });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.complete).toHaveBeenCalledTimes(1);
    expect(admission.abandon).not.toHaveBeenCalled();
  });

  test('deadline still quarantines a cancelled request stalled before response headers', async () => {
    const controller = new AbortController();
    const deps = inferenceDeps({ fetch: jest.fn(async (_url, options) => {
      controller.abort();
      await new Promise((resolve, reject) => {
        if (options.signal.aborted) reject(options.signal.reason);
        else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      });
    }) });
    await expect(executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true, timeoutMs: 30
    }, { signal: controller.signal })).rejects.toMatchObject({ code: 'INFERENCE_CANCELLED' });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.complete).not.toHaveBeenCalled();
    expect(admission.abandon).toHaveBeenCalledTimes(1);
    expect(deps.fetch).toHaveBeenCalledTimes(1);
  });

  test('the upstream body deadline still applies after caller cancellation', async () => {
    const upstream = new PassThrough();
    const controller = new AbortController();
    const deps = inferenceDeps({ fetch: jest.fn(async () => response({ stream: upstream })) });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true, timeoutMs: 30
    }, { signal: controller.signal });
    const failed = new Promise(resolve => result.stream.once('error', resolve));
    result.stream.resume();
    controller.abort();
    await failed;
    await new Promise(resolve => setImmediate(resolve));
    await expect(result.completion).rejects.toMatchObject({ code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.complete).not.toHaveBeenCalled();
    expect(admission.abandon).toHaveBeenCalledTimes(1);
  });

  test.each(['coding', 'report'])('%s deadline bounds a stalled native stream after caller detachment, including a subsecond remainder', async mode => {
    const capacity = require('../../src/services/pipelineCodingCapacity');
    const authorize = jest.spyOn(capacity, 'authorizeInference').mockResolvedValue({ principal: 'core-trusted-runtime',
      workloadAdmissionId: 'coding-admission', workloadGeneration: 'coding-generation' });
    const upstream = new PassThrough(); const caller = new AbortController();
    const deps = inferenceDeps({ fetch: jest.fn(async () => response({ stream: upstream })) });
    const started = Date.now();
    try {
      const result = await executeRoutedInference(deps, {
        mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'synthetic' }], stream: true, timeoutMs: 60000
      }, { signal: caller.signal, ...(mode === 'coding'
        ? { codingCapacity: { pipelineId: '0800', leaseId: 'original-lease' }, codingDeadlineAt: started + 250 }
        : { reportDeadlineAt: started + 250 }) });
      const failed = new Promise(resolve => result.stream.once('error', resolve)); result.stream.resume(); caller.abort();
      expect(deps.fetch.mock.calls[0][1].signal.aborted).toBe(false);
      await failed; await expect(result.completion).rejects.toMatchObject({ code: 'RUNTIME_INFERENCE_COMPLETION_FAILED' });
      expect(Date.now() - started).toBeLessThan(1000); expect(deps.fetch.mock.calls[0][1].signal.aborted).toBe(true);
      const admission = await deps.beginInferenceAdmission.mock.results[0].value;
      expect(admission.complete).not.toHaveBeenCalled(); expect(admission.abandon).toHaveBeenCalledTimes(1);
    } finally { authorize.mockRestore(); upstream.destroy(); }
  });

  test('executes a non-streaming request through Core routing and resident pin policy', async () => {
    const release = jest.fn();
    const deps = inferenceDeps({
      hostGate: { acquire: jest.fn(async () => release) }
    });

    const result = await executeRoutedInference(deps, {
      mode: 'generate',
      model: 'model-a',
      prompt: 'hello',
      keepAlive: 0,
      callerDetail: 'extension-test'
    });

    expect(deps.getTargetForModel).toHaveBeenCalledWith('model-a');
    expect(deps.assertHostAvailableForConsumer).toHaveBeenCalledWith(
      'http://ollama.test:11434',
      expect.objectContaining({ model: 'model-a' })
    );
    expect(deps.fetch).toHaveBeenCalledWith(
      'http://ollama.test:11434/api/generate',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringMatching(/"num_ctx":32768.*"keep_alive":-1/)
      })
    );
    expect(result.body.response).toBe('ok');
    expect(result.metadata).toMatchObject({
      model: 'model-a',
      hostKey: 'primary',
      numCtxSource: 'host_preference_pin'
    });
    expect(Object.isFrozen(result.metadata)).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ caller: 'proxy' }));
  });

  test.each([
    [
      'a contradictory embed success and error',
      response({ body: { embeddings: [[1]], error: 'failed' } }),
      'embed',
      'OLLAMA_EMBED_RESPONSE_INVALID'
    ],
    [
      'a non-Ollama HTTP rejection',
      response({ ok: false, status: 500, raw: 'proxy failure' }),
      'generate',
      'OLLAMA_REJECTION_UNVERIFIED'
    ]
  ])('quarantines admission after %s', async (_label, upstream, mode, causeCode) => {
    const lifecycle = [];
    const complete = jest.fn(async () => lifecycle.push('complete'));
    const abandon = jest.fn(async () => lifecycle.push('abandon'));
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: new AbortController().signal,
        markDispatched: jest.fn(() => lifecycle.push('dispatched')),
        assertActive: jest.fn(),
        complete,
        abandon
      })),
      fetch: jest.fn(async () => upstream)
    });
    const request = mode === 'embed'
      ? { mode, model: 'model-a', input: 'hello' }
      : { mode, model: 'model-a', prompt: 'hello' };

    await expect(executeRoutedInference(deps, request)).rejects.toMatchObject({
      code: 'INFERENCE_UPSTREAM_UNAVAILABLE',
      cause: { code: causeCode }
    });
    expect(lifecycle).toEqual(['dispatched', 'abandon']);
    expect(complete).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalledWith(expect.objectContaining({ code: causeCode }));
  });

  test('a task served by a fallback ladder rung carries the degraded marker and telemetry', async () => {
    const deps = inferenceDeps({
      getAdvisoryModelForTask: jest.fn(async () => ({
        model: 'model-a',
        host: 'tertiary',
        url: 'http://ollama.test:11434',
        source: 'task_fallback_ladder',
        degraded: {
          degraded: true,
          fallbackFrom: { model: 'model-big', host: 'primary' },
          fallbackTo: { model: 'model-a', host: 'tertiary' },
          reason: 'benchmark_claim',
          rung: 1,
        },
      })),
      resolveHostKey: jest.fn(() => 'tertiary'),
    });

    const result = await executeRoutedInference(deps, {
      mode: 'chat', taskType: 'nestor_answer_light', messages: [{ role: 'user', content: 'hello' }],
    });

    expect(result.metadata).toMatchObject({
      model: 'model-a',
      hostKey: 'tertiary',
      routingSource: 'task_fallback_ladder',
      routing: {
        degraded: true,
        fallbackFrom: { model: 'model-big', host: 'primary' },
        fallbackTo: { model: 'model-a', host: 'tertiary' },
        reason: 'benchmark_claim',
      },
    });
    expect(deps.assertHostAvailableForConsumer).toHaveBeenCalledWith('http://ollama.test:11434', expect.any(Object));
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      fallbackUsed: true, fallbackReason: 'task_fallback_benchmark_claim',
    }));
  });

  test('a light task refused before dispatch tries the next rung once', async () => {
    const { refusedBeforeDispatch } = require('../../src/services/routing/taskFallbackLadder');
    const refusal = () => Object.assign(new Error('claimed'), { code: 'BENCHMARK_CLAIM_ACTIVE', statusCode: 503 });
    const deps = inferenceDeps({
      getAdvisoryModelForTask: jest.fn(async () => ({ model: 'model-big', host: 'primary', url: 'http://primary.test:11434', source: 'scheduler' })),
      assertHostAvailableForConsumer: jest.fn(async (hostUrl) => { if (hostUrl.includes('primary')) throw refusal(); return null; }),
      resolveHostKey: jest.fn((url) => (url.includes('primary') ? 'primary' : 'tertiary')),
      refusedBeforeDispatch,
      fallbackAfterRefusal: jest.fn(async () => ({
        model: 'model-a', host: 'tertiary', url: 'http://tertiary.test:11434', source: 'task_fallback_ladder',
        degraded: { degraded: true, fallbackFrom: { model: 'model-big', host: 'primary' },
          fallbackTo: { model: 'model-a', host: 'tertiary' }, reason: 'dispatch_refused', rung: 1 },
      })),
    });

    const result = await executeRoutedInference(deps, { mode: 'generate', taskType: 'quick_chat', prompt: 'hello' });

    expect(deps.fallbackAfterRefusal).toHaveBeenCalledTimes(1);
    expect(deps.fallbackAfterRefusal).toHaveBeenCalledWith('quick_chat',
      { model: 'model-big', host: 'primary', url: 'http://primary.test:11434', degraded: null });
    expect(deps.fetch).toHaveBeenCalledTimes(1);
    expect(deps.fetch).toHaveBeenCalledWith('http://tertiary.test:11434/api/generate', expect.any(Object));
    expect(result.metadata).toMatchObject({ model: 'model-a', routing: { degraded: true, reason: 'dispatch_refused' } });
    expect(deps.recordInference).toHaveBeenCalledTimes(2);
  });

  test('a second refusal, an explicit model or a post-dispatch failure is not retried', async () => {
    const { refusedBeforeDispatch } = require('../../src/services/routing/taskFallbackLadder');
    const refuseAll = jest.fn(async () => { throw Object.assign(new Error('claimed'), { code: 'BENCHMARK_CLAIM_ACTIVE' }); });
    const fallbackAfterRefusal = jest.fn(async () => ({ model: 'model-a', host: 'tertiary', url: 'http://tertiary.test:11434',
      degraded: { degraded: true, fallbackFrom: {}, fallbackTo: {}, reason: 'dispatch_refused' } }));
    const refused = inferenceDeps({
      getAdvisoryModelForTask: jest.fn(async () => ({ model: 'model-big', host: 'primary', url: 'http://primary.test:11434' })),
      assertHostAvailableForConsumer: refuseAll, refusedBeforeDispatch, fallbackAfterRefusal,
    });
    await expect(executeRoutedInference(refused, { mode: 'generate', taskType: 'quick_chat', prompt: 'hi' }))
      .rejects.toMatchObject({ code: 'BENCHMARK_CLAIM_ACTIVE' });
    expect(fallbackAfterRefusal).toHaveBeenCalledTimes(1);
    expect(refuseAll).toHaveBeenCalledTimes(2);

    fallbackAfterRefusal.mockClear();
    const explicit = inferenceDeps({ assertHostAvailableForConsumer: refuseAll, refusedBeforeDispatch, fallbackAfterRefusal });
    await expect(executeRoutedInference(explicit, { mode: 'generate', model: 'model-a', taskType: 'quick_chat', prompt: 'hi' }))
      .rejects.toMatchObject({ code: 'BENCHMARK_CLAIM_ACTIVE' });
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();

    const dispatched = inferenceDeps({
      getAdvisoryModelForTask: jest.fn(async () => ({ model: 'model-a', host: 'primary', url: 'http://ollama.test:11434' })),
      fetch: jest.fn(async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET', type: 'system' }); }),
      refusedBeforeDispatch, fallbackAfterRefusal,
    });
    await expect(executeRoutedInference(dispatched, { mode: 'generate', taskType: 'quick_chat', prompt: 'hi' }))
      .rejects.toMatchObject({ code: 'INFERENCE_UPSTREAM_UNAVAILABLE' });
    expect(fallbackAfterRefusal).not.toHaveBeenCalled();
  });

  test('a gateway model or context the host pin does not own is refused before dispatch', async () => {
    const unpinned = inferenceDeps();
    await expect(executeRoutedInference(unpinned, { mode: 'generate', model: 'model-c', prompt: 'hi' }))
      .rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH', statusCode: 409 });
    expect(unpinned.fetch).not.toHaveBeenCalled();
    const context = inferenceDeps();
    await expect(executeRoutedInference(context, { mode: 'generate', model: 'model-a', prompt: 'hi', options: { num_ctx: 8192 } }))
      .rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH', pin: expect.objectContaining({ field: 'num_ctx', pinned: 32768 }) });
    expect(context.fetch).not.toHaveBeenCalled();
  });

  test('a host override never reports a fallback ladder marker', async () => {
    const deps = inferenceDeps({
      getAdvisoryModelForTask: jest.fn(async () => ({
        model: 'model-a', host: 'tertiary', url: 'http://ollama.test:11434', source: 'task_fallback_ladder',
        degraded: { degraded: true, fallbackFrom: {}, fallbackTo: {}, reason: 'host_down' },
      })),
    });
    const result = await executeRoutedInference(deps, {
      mode: 'generate', taskType: 'quick_chat', prompt: 'hello',
    }, { hostUrl: 'http://ollama.test:11434' });
    expect(result.metadata.routing).toBeUndefined();
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({ fallbackUsed: false }));
  });

  test('a rung chosen by the caller is recorded as a fallback only for the model it names', async () => {
    const marker = { degraded: true, reason: 'primary_busy', note: 'dropped',
      fallbackFrom: { model: 'model-big', host: 'primary' }, fallbackTo: { model: 'model-a', host: 'tertiary' } };
    const served = inferenceDeps();
    const result = await executeRoutedInference(served, { mode: 'generate', model: 'model-a', prompt: 'hello' },
      { hostUrl: 'http://ollama.test:11434', degraded: marker });
    expect(result.metadata.routing).toEqual({ degraded: true, reason: 'primary_busy',
      fallbackFrom: marker.fallbackFrom, fallbackTo: marker.fallbackTo });
    expect(served.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      fallbackUsed: true, fallbackReason: 'task_fallback_primary_busy'
    }));
    const other = inferenceDeps();
    await executeRoutedInference(other, { mode: 'generate', model: 'model-b', prompt: 'hello' }, { degraded: marker });
    expect(other.recordInference).toHaveBeenCalledWith(expect.objectContaining({ fallbackUsed: false, fallbackReason: null }));
  });

  test('releases admission after an exact Ollama HTTP rejection', async () => {
    const lifecycle = [];
    const complete = jest.fn(async () => lifecycle.push('complete'));
    const abandon = jest.fn(async () => lifecycle.push('abandon'));
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: new AbortController().signal,
        markDispatched: jest.fn(() => lifecycle.push('dispatched')),
        assertActive: jest.fn(),
        complete,
        abandon
      })),
      fetch: jest.fn(async () => response({
        ok: false,
        status: 404,
        body: { error: 'model not found' }
      }))
    });

    const result = await executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    });

    expect(result).toMatchObject({ ok: false, status: 404, body: { error: 'model not found' } });
    expect(lifecycle).toEqual(['dispatched', 'complete']);
    expect(abandon).not.toHaveBeenCalled();
  });

  test('a caller that destroys an admitted stream still quarantines unverified upstream work', async () => {
    const upstream = new PassThrough();
    const release = jest.fn();
    const deps = inferenceDeps({
      hostGate: { acquire: jest.fn(async () => release) },
      fetch: jest.fn(async () => response({ stream: upstream }))
    });
    const controller = new AbortController();
    const result = await executeRoutedInference(deps, {
      mode: 'chat',
      model: 'model-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true
    }, { signal: controller.signal });
    const errors = [];
    result.stream.on('error', (error) => errors.push(error));

    controller.abort(new Error('client disconnected'));
    result.stream.destroy(new Error('caller destroyed the relay'));
    await new Promise((resolve) => result.stream.once('close', resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(result.stream.destroyed).toBe(true);
    expect(errors).toHaveLength(1);
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error', error: 'cancelled'
    }));
    expect(release).toHaveBeenCalledTimes(1);
    const admission = await deps.beginInferenceAdmission.mock.results[0].value;
    expect(admission.abandon).toHaveBeenCalledTimes(1);
    expect(admission.complete).not.toHaveBeenCalled();
  });

  test('attests a trusted consumer contract and validates its internal host override', async () => {
    const deps = inferenceDeps();

    await executeRoutedInference(deps, {
      mode: 'chat',
      model: 'model-a',
      taskType: 'buddy_chat',
      messages: [{ role: 'user', content: 'hello' }],
      callerDetail: 'nestor/voix-native/chat',
    }, {
      consumerContract: 'nestor-v1',
      hostUrl: 'http://allowed.test:11434',
    });

    expect(deps.validateHostUrl).toHaveBeenCalledWith('http://allowed.test:11434');
    expect(deps.fetch).toHaveBeenCalledWith(
      'http://allowed.test:11434/api/chat',
      expect.any(Object)
    );
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      consumerContract: 'nestor-v1',
      callerDetail: 'nestor/voix-native/chat',
      routingTrace: { selected: { routingSource: 'trusted_host_override' } },
    }));
  });

  test('an idle-host request takes both exclusive gates and keeps other residents loaded', async () => {
    const deps = inferenceDeps();
    const result = await executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    }, { requireIdleHost: true });

    expect(result.ok).toBe(true);
    expect(deps.beginInferenceAdmission).toHaveBeenCalledWith(expect.objectContaining({ mode: 'exclusive' }));
    expect(deps.hostGate.acquireExclusive).toHaveBeenCalledTimes(1);
    expect(deps.hostGate.acquire).not.toHaveBeenCalled();
    expect(deps.hostPreferenceService.prepareExclusiveModel).not.toHaveBeenCalled();
  });

  test('takes exclusive host admission and releases an idle resident model before inference', async () => {
    const events = [];
    const release = jest.fn(() => events.push('release'));
    const deps = inferenceDeps({
      hostGate: {
        acquire: jest.fn(async () => jest.fn()),
        acquireExclusive: jest.fn(async () => {
          events.push('exclusive-acquired');
          return release;
        })
      },
      hostPreferenceService: {
        getByHost: jest.fn(async () => ({ pinnedModels: [] })),
        prepareExclusiveModel: jest.fn(async () => {
          events.push('resident-released');
          return { status: 'ready', unloaded: ['normal-model'] };
        })
      },
      fetch: jest.fn(async () => {
        events.push('inference');
        return response({ body: { model: 'open-model', response: 'ok', done: true } });
      })
    });

    const result = await executeRoutedInference(deps, {
      mode: 'generate', model: 'open-model', prompt: 'hello', exclusiveHost: true
    });

    expect(result.ok).toBe(true);
    expect(deps.hostGate.acquire).not.toHaveBeenCalled();
    expect(deps.hostGate.acquireExclusive).toHaveBeenCalledWith(
      'http://ollama.test:11434', 'open-model', { signal: expect.any(AbortSignal) }
    );
    expect(deps.hostPreferenceService.prepareExclusiveModel).toHaveBeenCalledWith(
      'http://ollama.test:11434', 'open-model', {
        signal: expect.any(AbortSignal),
        assertAuthorityActive: expect.any(Function)
      }
    );
    expect(events).toEqual(['exclusive-acquired', 'resident-released', 'inference', 'release']);
  });

  test('quarantines an exclusive handoff when authority is lost before a late unload settles', async () => {
    const controller = new AbortController();
    const lifecycle = [];
    let dispatched = false;
    const abandon = jest.fn(async () => {
      lifecycle.push('abandon');
      return { quarantined: dispatched };
    });
    const markDispatched = jest.fn(() => {
      dispatched = true;
      lifecycle.push('dispatched');
    });
    const assertActive = jest.fn(() => {
      if (controller.signal.aborted) throw controller.signal.reason;
    });
    let releaseLateUnload;
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: controller.signal,
        markDispatched,
        assertActive,
        complete: jest.fn(async () => ({ released: true })),
        abandon
      })),
      hostPreferenceService: {
        getByHost: jest.fn(async () => ({ pinnedModels: [] })),
        prepareExclusiveModel: jest.fn(async (_host, _model, options) => {
          expect(dispatched).toBe(true);
          expect(options.signal).toBe(controller.signal);
          options.assertAuthorityActive();
          await new Promise(resolve => { releaseLateUnload = resolve; });
          options.assertAuthorityActive();
          return { status: 'ready', unloaded: ['normal-model'] };
        })
      }
    });

    const pending = executeRoutedInference(deps, {
      mode: 'generate', model: 'open-model', prompt: 'hello', exclusiveHost: true
    });
    await new Promise(resolve => setImmediate(resolve));
    const lost = Object.assign(new Error('inference admission heartbeat was lost'), {
      code: 'RUNTIME_INFERENCE_ADMISSION_LOST'
    });
    controller.abort(lost);
    releaseLateUnload();

    await expect(pending).rejects.toMatchObject({ code: 'INFERENCE_UPSTREAM_UNAVAILABLE' });
    expect(lifecycle).toEqual(['dispatched', 'abandon']);
    expect(abandon).toHaveBeenCalledWith(lost);
    expect(await abandon.mock.results[0].value).toEqual({ quarantined: true });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('records only validated server-side work attribution', async () => {
    const deps = inferenceDeps();

    const result = await executeRoutedInference(deps, {
      mode: 'chat',
      model: 'model-a',
      messages: [{ role: 'user', content: 'hello' }],
      callerDetail: 'openclaw-runtime-bridge',
    }, {
      consumerContract: 'openclaw-pipeline-runtime-v1',
      attribution: {
        workItemId: '0401',
        correlationId: 'lease:7f8e9d',
        runtime: 'external',
        attempt: 2,
      },
    });

    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      consumerContract: 'openclaw-pipeline-runtime-v1',
      workItemId: '0401',
      correlationId: 'lease:7f8e9d',
      runtime: 'external',
      attempt: 2,
    }));
    expect(result.metadata).not.toHaveProperty('attribution');
  });

  test.each([
    ['non-object', 'pipeline:0401'],
    ['unknown field', { workItemId: 'pipeline:0401', runtime: 'external', prompt: 'private' }],
    ['missing identifiers', { runtime: 'external' }],
    ['invalid identifier', { workItemId: 'pipeline 0401', runtime: 'external' }],
    ['invalid runtime', { workItemId: 'pipeline:0401', runtime: 'openclaw' }],
    ['invalid attempt', { workItemId: 'pipeline:0401', runtime: 'external', attempt: 0 }],
  ])('rejects invalid server attribution: %s', async (_label, attribution) => {
    const deps = inferenceDeps();

    await expect(executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    }, {
      consumerContract: 'openclaw-pipeline-runtime-v1',
      attribution,
    })).rejects.toMatchObject({ code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400 });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('requires server-attested consumer identity for work attribution', async () => {
    const deps = inferenceDeps();

    await expect(executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    }, {
      attribution: { workItemId: 'pipeline:0401', runtime: 'external' },
    })).rejects.toMatchObject({
      code: 'INFERENCE_ATTRIBUTION_CONTRACT_REQUIRED', statusCode: 400
    });
    expect(deps.fetch).not.toHaveBeenCalled();
  });

  test('relays streaming bytes unchanged and records split final usage metadata', async () => {
    const upstream = new PassThrough();
    const deps = inferenceDeps({
      fetch: jest.fn(async () => response({ stream: upstream }))
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat',
      model: 'model-a',
      messages: [{ role: 'user', content: 'hello' }],
      stream: true
    }, {
      consumerContract: 'openclaw-pipeline-runtime-v1',
      attribution: { workItemId: '0401', runtime: 'external' },
    });
    const expected = [
      `${JSON.stringify({ message: { content: 'hé' }, done: false })}\n`,
      '{"message":{"content":"llo"},"done":true,"prompt_eval_',
      'count":10,"eval_count":4}\n'
    ];

    const received = [];
    result.stream.on('data', (chunk) => received.push(chunk));
    const ended = new Promise((resolve, reject) => {
      result.stream.once('end', resolve);
      result.stream.once('error', reject);
    });
    for (const chunk of expected) upstream.write(chunk);
    upstream.end();
    await ended;
    await new Promise((resolve) => setImmediate(resolve));

    expect(Buffer.concat(received).toString('utf8')).toBe(expected.join(''));
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'success', tokensIn: 10, tokensOut: 4,
      consumerContract: 'openclaw-pipeline-runtime-v1',
      workItemId: '0401', runtime: 'external', attempt: 1,
    }));
  });

  test('rejects and quarantines a stream that sends bytes after done:true', async () => {
    const upstream = new PassThrough();
    const abandon = jest.fn(async () => ({ quarantined: true }));
    const complete = jest.fn(async () => ({ released: true }));
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: new AbortController().signal,
        markDispatched: jest.fn(),
        assertActive: jest.fn(),
        complete,
        abandon
      })),
      fetch: jest.fn(async () => response({ stream: upstream }))
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    });
    const streamError = new Promise(resolve => result.stream.once('error', resolve));

    upstream.end(`${JSON.stringify({ done: true })}\n${JSON.stringify({ message: { content: 'late' } })}\n`);
    await expect(streamError).resolves.toMatchObject({ code: 'OLLAMA_STREAM_INCOMPLETE' });
    await new Promise(resolve => setImmediate(resolve));

    expect(complete).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalled();
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error',
      error: expect.stringMatching(/terminal/i)
    }));
  });

  test('quarantines when downstream closes after done:true but before upstream EOF', async () => {
    const upstream = new PassThrough();
    const abandon = jest.fn(async () => ({ quarantined: true }));
    const complete = jest.fn(async () => ({ released: true }));
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: new AbortController().signal,
        markDispatched: jest.fn(),
        assertActive: jest.fn(),
        complete,
        abandon
      })),
      fetch: jest.fn(async () => response({ stream: upstream }))
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    });
    result.stream.resume();
    const firstChunk = new Promise(resolve => result.stream.once('data', resolve));

    upstream.write(`${JSON.stringify({ done: true })}\n`);
    await firstChunk;
    result.stream.destroy();
    await new Promise(resolve => result.stream.once('close', resolve));
    upstream.end(`${JSON.stringify({ message: { content: 'late' } })}\n`);
    await new Promise(resolve => setImmediate(resolve));

    expect(complete).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalledWith(expect.any(Error));
    expect(deps.recordInference).toHaveBeenCalledWith(expect.objectContaining({
      status: 'error',
      error: expect.stringMatching(/terminal|closed|cancelled/i)
    }));
  });

  test('quarantines when upstream EOF is observed but the relay closes before finish', async () => {
    const upstream = new PassThrough();
    const abandon = jest.fn(async () => ({ quarantined: true }));
    const complete = jest.fn(async () => ({ released: true }));
    const deps = inferenceDeps({
      beginInferenceAdmission: jest.fn(async () => ({
        signal: new AbortController().signal,
        markDispatched: jest.fn(),
        assertActive: jest.fn(),
        complete,
        abandon
      })),
      fetch: jest.fn(async () => response({ stream: upstream }))
    });
    const result = await executeRoutedInference(deps, {
      mode: 'chat', model: 'model-a', messages: [{ role: 'user', content: 'hello' }], stream: true
    });
    const originalFlush = result.stream._flush.bind(result.stream);
    let flushEntered;
    const entered = new Promise(resolve => { flushEntered = resolve; });
    result.stream._flush = callback => originalFlush(error => {
      flushEntered();
      // Deliberately withhold callback: upstream EOF is known, but the relay
      // has not emitted finish and therefore has no terminal settlement.
      void callback;
      void error;
    });
    result.stream.resume();
    upstream.end(`${JSON.stringify({ done: true })}\n`);
    await entered;
    result.stream.destroy();
    await new Promise(resolve => result.stream.once('close', resolve));
    await new Promise(resolve => setImmediate(resolve));

    expect(complete).not.toHaveBeenCalled();
    expect(abandon).toHaveBeenCalledTimes(1);
  });

  test('returns a bounded timeout error and releases admission', async () => {
    const release = jest.fn();
    const deps = inferenceDeps({
      hostGate: { acquire: jest.fn(async () => release) },
      fetch: jest.fn((_url, options) => new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      }))
    });

    await expect(executeRoutedInference(deps, {
      mode: 'generate', model: 'model-a', prompt: 'hello', timeoutMs: 1
    })).rejects.toMatchObject({
      code: 'INFERENCE_TIMEOUT',
      statusCode: 504
    });
    expect(release).toHaveBeenCalledTimes(1);
  });

  test('builds an immutable effective routing snapshot without mutable database documents', async () => {
    const query = {
      select: jest.fn().mockReturnThis(),
      sort: jest.fn().mockReturnThis(),
      lean: jest.fn(async () => [{ modelName: 'model-a', sourceHost: 'http://ollama.test:11434' }])
    };
    const snapshot = await buildEffectiveRoutingSnapshot({
      buildRouterConfigPayload: jest.fn(async () => ({
        authority: { operational: 'router' },
        hosts: { primary: 'http://ollama.test:11434' },
        taskModels: { general_chat: { model: 'model-a', host: 'primary' } }
      })),
      hostPreferenceService: {
        getAll: jest.fn(async () => [{
          hostUrl: 'http://ollama.test:11434',
          pinnedModels: [{ model: 'model-a', contextSize: 32768, draftNumPredict: 0 }, { model: 'model-b' }]
        }]),
        getPinnedEntries: (pref) => pref.pinnedModels
      },
      getContextInfo: jest.fn(async () => ({ num_ctx: 32768, source: 'host_preference_pin' })),
      resolveInferenceContract: jest.fn(async () => ({ version: 1 })),
      modelsMatch: (left, right) => left === right,
      ModelRegistry: { find: jest.fn(() => query) }
    });

    expect(snapshot.tasks.general_chat).toMatchObject({
      model: 'model-a',
      hostKey: 'primary',
      contextSize: 32768,
      contextSource: 'host_preference_pin'
    });
    const pins = snapshot.tasks.general_chat.hostPreference.pinnedModels;
    expect(pins[0].draftNumPredict).toBe(0);
    expect(pins[1]).not.toHaveProperty('draftNumPredict');
    expect(snapshot.hostPreferences[0].pinnedModels).toEqual(pins);
    expect(snapshot.catalog).toEqual([expect.objectContaining({ model: 'model-a' })]);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.tasks.general_chat)).toBe(true);
    expect(() => Object.defineProperty(snapshot.tasks.general_chat, 'model', { value: 'changed' })).toThrow();
  });

  test('resolves exact artifact identity only when a trusted consumer explicitly requests it', async () => {
    const resolveInferenceContract = jest.fn(async () => ({
      version: 'agentx.inference-contract.v1',
      qualification: { qualified: true, exactArtifact: true }
    }));
    const deps = {
      buildRouterConfigPayload: jest.fn(async () => ({
        authority: { operational: 'router' },
        hosts: { primary: 'http://ollama.test:11434' },
        taskModels: { code_generation: { model: 'model-a', host: 'primary' } }
      })),
      hostPreferenceService: {
        getAll: jest.fn(async () => []),
        getPinnedEntries: () => []
      },
      getContextInfo: jest.fn(async () => null),
      resolveInferenceContract,
      modelsMatch: (left, right) => left === right,
      ModelRegistry: { find: jest.fn() }
    };

    await buildEffectiveRoutingSnapshot(deps, { includeCatalog: false });
    expect(resolveInferenceContract.mock.calls[0]).toEqual([
      { model: 'model-a', host: 'http://ollama.test:11434' }
    ]);

    await buildEffectiveRoutingSnapshot(deps, {
      includeCatalog: false,
      includeArtifactIdentity: true
    });
    expect(resolveInferenceContract.mock.calls[1]).toEqual([
      { model: 'model-a', host: 'http://ollama.test:11434' },
      { includeArtifactIdentity: true }
    ]);
  });

  test('exposes bounded host session holds and translates service errors', async () => {
    const hostSessionHoldService = {
      acquireSessionHold: jest.fn(async () => ({ hold: { holdId: 'hold-1' }, phase: 'loading' })),
      touchSessionHold: jest.fn(async () => ({ hold: { holdId: 'hold-1' }, phase: 'resident' })),
      releaseSessionHold: jest.fn(async () => ({ released: true })),
      getSessionHoldStatus: jest.fn(async () => ({ hold: null, phase: 'none' }))
    };
    const deps = inferenceDeps({ hostSessionHoldService });

    const acquired = await acquireHostHold(deps, {
      hostUrl: 'http://ollama.test:11434', owner: 'extension/open', model: 'model-b', idleTtlMs: 600000
    });
    expect(acquired).toEqual({ hold: { holdId: 'hold-1' }, phase: 'loading' });
    expect(Object.isFrozen(acquired.hold)).toBe(true);
    expect(hostSessionHoldService.acquireSessionHold).toHaveBeenCalledWith('http://ollama.test:11434', {
      owner: 'extension/open', model: 'model-b', idleTtlMs: 600000, note: null, numCtx: null, warm: true
    });
    // The session context is optional and passes through verbatim to the hold.
    await acquireHostHold(deps, {
      hostUrl: 'http://ollama.test:11434', owner: 'extension/open', model: 'model-b', numCtx: 8192
    });
    expect(hostSessionHoldService.acquireSessionHold).toHaveBeenLastCalledWith('http://ollama.test:11434', {
      owner: 'extension/open', model: 'model-b', idleTtlMs: undefined, note: null, numCtx: 8192, warm: true
    });

    await expect(touchHostHold(deps, { hostUrl: 'http://ollama.test:11434', holdId: 'hold-1', owner: 'extension/open' }))
      .resolves.toMatchObject({ phase: 'resident' });
    expect(hostSessionHoldService.touchSessionHold).toHaveBeenCalledWith('http://ollama.test:11434', 'hold-1', {
      owner: 'extension/open', warm: true
    });
    await expect(releaseHostHold(deps, { hostUrl: 'http://ollama.test:11434', holdId: 'hold-1' }))
      .resolves.toEqual({ released: true });
    await expect(getHostHoldStatus(deps, { hostUrl: 'http://ollama.test:11434' }))
      .resolves.toEqual({ hold: null, phase: 'none' });

    await expect(acquireHostHold(deps, { hostUrl: 'http://ollama.test:11434', owner: '', model: 'model-b' }))
      .rejects.toMatchObject({ code: 'HOST_SESSION_HOLD_INVALID', statusCode: 400 });
    await expect(touchHostHold(deps, { hostUrl: 'http://ollama.test:11434' }))
      .rejects.toMatchObject({ code: 'HOST_SESSION_HOLD_INVALID', statusCode: 400 });
    const invalidHost = inferenceDeps({
      hostSessionHoldService,
      validateHostUrl: jest.fn(() => ({ valid: false, message: 'unknown host' }))
    });
    await expect(getHostHoldStatus(invalidHost, { hostUrl: 'http://nowhere:11434' }))
      .rejects.toMatchObject({ code: 'HOST_SESSION_HOLD_INVALID', statusCode: 400 });

    hostSessionHoldService.acquireSessionHold.mockRejectedValueOnce(
      Object.assign(new Error('busy'), { code: 'HOST_SESSION_HOLD_BUSY', statusCode: 409 })
    );
    await expect(acquireHostHold(deps, { hostUrl: 'http://ollama.test:11434', owner: 'extension/open', model: 'model-b' }))
      .rejects.toMatchObject({ code: 'HOST_SESSION_HOLD_BUSY', statusCode: 409 });

    const services = createTrustedRuntimeServices(deps);
    expect(services.contractVersion).toBe(1);
    expect(typeof services.hosts.acquireHold).toBe('function');
    expect(typeof services.hosts.touchHold).toBe('function');
    expect(typeof services.hosts.releaseHold).toBe('function');
    expect(typeof services.hosts.getHoldStatus).toBe('function');
    expect(Object.isFrozen(services.hosts)).toBe(true);
  });

  test('rejects invalid requests before routing', async () => {
    await expect(executeRoutedInference(inferenceDeps(), {
      mode: 'chat', model: 'model-a', messages: 'not-an-array'
    })).rejects.toBeInstanceOf(TrustedRuntimeServiceError);
    await expect(executeRoutedInference(inferenceDeps(), {
      mode: 'generate', model: 'model-a', prompt: 'hello', options: { num_gpu: 99 }
    })).rejects.toMatchObject({ code: 'INFERENCE_OPTION_UNSUPPORTED', statusCode: 400 });
    await expect(executeRoutedInference(inferenceDeps(), {
      mode: 'generate', model: 'model-a', prompt: 'hello'
    }, { consumerContract: 'NOT VALID' })).rejects.toMatchObject({
      code: 'INFERENCE_CONSUMER_CONTRACT_INVALID', statusCode: 400
    });
  });
});
