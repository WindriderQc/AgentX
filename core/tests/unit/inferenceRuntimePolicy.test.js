jest.mock('../../src/services/hostPreferenceService', () => ({
  getByHost: jest.fn(),
  resolvePinnedRuntimeOptions: jest.fn()
}));

const hostPreferenceService = require('../../src/services/hostPreferenceService');
const {
  prepareInferenceRuntime,
  applyContractOutputLimit,
  resolveEmbeddingKeepAlive
} = require('../../src/services/inferenceRuntimePolicy');

describe('inferenceRuntimePolicy', () => {
  beforeEach(() => jest.clearAllMocks());

  test('enforces the contract output reserve on routed traffic', () => {
    const options = {};
    const inferenceContract = {
      contextBudget: { output: { reservedTokens: 4096 }, enforcement: 'report_only' }
    };

    applyContractOutputLimit({ routed: true, options, inferenceContract });

    expect(options.num_predict).toBe(4096);
    expect(inferenceContract.contextBudget.enforcement).toBe('ollama_num_predict');
  });

  test('preserves explicit caller limits and direct-lane control', () => {
    const explicitOptions = { num_predict: 777 };
    const explicitContract = {
      contextBudget: { output: { reservedTokens: 4096 }, enforcement: 'report_only' }
    };
    applyContractOutputLimit({ routed: true, options: explicitOptions, inferenceContract: explicitContract });
    expect(explicitOptions.num_predict).toBe(777);
    expect(explicitContract.contextBudget.enforcement).toBe('caller_num_predict');

    const directOptions = {};
    const directContract = {
      contextBudget: { output: { reservedTokens: 4096 }, enforcement: 'report_only' }
    };
    applyContractOutputLimit({ routed: false, options: directOptions, inferenceContract: directContract });
    expect(directOptions.num_predict).toBeUndefined();
    expect(directContract.contextBudget.enforcement).toBe('report_only');
  });

  test('reads embedding residency from the matching app-managed pin', async () => {
    const pref = { pinnedModels: [{ model: 'nomic-embed-text:v1.5', keepAlive: -1 }] };
    hostPreferenceService.getByHost.mockResolvedValue(pref);
    hostPreferenceService.resolvePinnedRuntimeOptions.mockReturnValue({ keepAlive: -1 });

    await expect(resolveEmbeddingKeepAlive('http://secondary:11434', 'nomic-embed-text:v1.5'))
      .resolves.toBe(-1);
  });

  test('fails open when app configuration cannot be read', async () => {
    hostPreferenceService.getByHost.mockRejectedValue(new Error('mongo unavailable'));

    await expect(resolveEmbeddingKeepAlive('http://secondary:11434', 'nomic-embed-text:v1.5'))
      .resolves.toBeUndefined();
  });
});

describe('caller runtime compatibility', () => {
  const primitives = require('../../src/services/hostPinPrimitives');
  const preference = { pinnedModels: [{ model: 'example:latest', contextSize: 8192, keepAlive: -1 }] };
  const makeDeps = () => ({
    hostPreferenceService: {
      ...primitives,
      getByHost: jest.fn(async () => preference),
    },
    resolveInferenceContract: jest.fn(async () => ({ contextBudget: { output: { reservedTokens: 512 } } })),
    resolveThinkingPolicy: jest.fn(() => ({ think: false, mode: 'off', source: 'test' })),
  });

  test.each(['chat', 'extension', 'direct'])('%s applies measured tool execution except in owned evaluation', async policy => {
    const deps = makeDeps();
    deps.hostPreferenceService.getByHost.mockResolvedValue({ pinnedModels: [
      { ...preference.pinnedModels[0], draftNumPredict: 3 }
    ] });
    deps.resolveInferenceContract.mockResolvedValue({
      contextBudget: { output: { reservedTokens: 512 } }, capabilities: { tools: {
        supported: true, qualified: true, qualifiedExecution: {
          think: false, sampling: { temperature: 0, top_p: 0.9, top_k: 40, repeat_penalty: 1.1 }
        }
      } }
    });
    const result = await prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435',
      tools: [{}], includeArtifactIdentity: false, think: true, options: { temperature: 1 }, ...(policy === 'direct' && { claimed: true }) }, policy,
      { ...deps, pinNumThread: async () => 6 });
    expect(result.options.temperature).toBe(policy === 'direct' ? 1 : 0);
    expect(result.options.draft_num_predict).toBe(policy === 'direct' ? undefined : 3);
    if (policy !== 'direct') {
      expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.any(Object), { includeArtifactIdentity: true });
      expect(result.options).toMatchObject({ top_p: 0.9, top_k: 40, repeat_penalty: 1.1 });
      expect(result.think).toBe(false);
      expect(result.thinkingPolicy.source).toBe('qualified_tool_profile');
      await expect(prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435',
        tools: [{}], thinkingMode: 'high' }, policy, deps))
        .rejects.toMatchObject({ code: 'TOOL_EXECUTION_PROFILE_MISMATCH', statusCode: 409 });
    }
  });

  test.each([
    ['generate', 'example:latest', -1, 8192, 512, false],
    ['generate', 'example', -1, 8192, 512, false],
    ['direct', 'example:latest', -1, 8192, undefined, false],
    ['chat', 'example', -1, 8192, undefined, false],
    ['extension', 'example', -1, 8192, 512, true],
    ['embed', 'example', -1, 8192, undefined, true],
  ])('%s applies the host pin, output and thinking for %s', async (
    policy, model, keepAlive, numCtx, numPredict, think
  ) => {
    const deps = makeDeps();
    const input = { model, host: 'http://ollama.test:11434', options: {}, keepAlive: 0, think: true };
    const result = await prepareInferenceRuntime(input, policy, deps);
    expect(result.keepAlive).toBe(keepAlive);
    expect(result.options.num_ctx).toBe(numCtx);
    expect(result.options.num_predict).toBe(numPredict);
    expect(result.think).toBe(think);
    expect(input.options).toEqual({});
  });

  test('a tool-result continuation resolves exact evidence even without schemas', async () => {
    const deps = makeDeps();
    await prepareInferenceRuntime({ model: 'example:latest', includeArtifactIdentity: false,
      messages: [{ role: 'tool', content: 'synthetic result' }] }, 'chat', deps);
    expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.any(Object), { includeArtifactIdentity: true });
  });

  test.each(['generate', 'direct', 'extension', 'embed'])('%s refuses load options that differ from the pin', async policy => {
    const deps = makeDeps();
    await expect(prepareInferenceRuntime({ model: 'example:latest', options: { num_ctx: 2048 } }, policy, deps))
      .rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH', statusCode: 409 });
    await expect(prepareInferenceRuntime({ model: 'other:latest', options: {} }, policy, deps))
      .rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH', pin: expect.objectContaining({ field: 'model' }) });
  });

  test('chat shows the pin instead of failing an ordinary turn', async () => {
    const result = await prepareInferenceRuntime({ model: 'example:latest', options: { num_ctx: 2048, keep_alive: 0 } }, 'chat', makeDeps());
    expect(result.options).toEqual({ num_ctx: 8192 });
    expect(result.keepAlive).toBe(-1);
    expect(result.numCtxSource).toBe('host_preference_pin');
    expect(result.ignoredPinOptions).toEqual(['num_ctx']);
  });

  test.each(['generate', 'direct', 'chat', 'extension', 'embed'])('%s keeps exact caller context and output limits under a claim', async policy => {
    const deps = { ...makeDeps(), pinNumThread: jest.fn(async () => 0) };
    const options = { num_ctx: 2048, num_predict: 13, temperature: 0 };
    const result = await prepareInferenceRuntime({ model: 'example:latest', options, claimed: true }, policy, deps);
    expect(result.options).toEqual(options);
    expect(result.numCtxSource).toBe('caller');
  });

  test.each(['generate', 'chat', 'extension', 'embed'])('%s runs a CPU pin at its pinned threads, so the runner is not reloaded', async policy => {
    const deps = makeDeps();
    deps.hostPreferenceService.getByHost = jest.fn(async () => ({
      pinnedModels: [{ model: 'example:latest', contextSize: 8192, keepAlive: -1, numThread: 6 }]
    }));
    const pinned = await prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435', options: {} }, policy, deps);
    expect(pinned.options).toEqual(expect.objectContaining({ num_ctx: 8192, num_thread: 6 }));
    const caller = prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435', options: { num_thread: 2 } }, policy, deps);
    if (policy === 'chat') expect((await caller).options.num_thread).toBe(6);
    else await expect(caller).rejects.toMatchObject({ code: 'HOST_PIN_MISMATCH' });
  });

  test.each(['generate', 'chat', 'extension'])('%s inherits an available matching pin under a hold and preserves explicit overrides', async policy => {
    const deps = makeDeps();
    deps.hostPreferenceService.getByHost.mockResolvedValue({
      sessionHold: { holdId: 'hold', model: 'example:latest', expiresAt: new Date(Date.now() + 60000) },
      pinnedModels: [{ model: 'example:latest', draftNumPredict: 3 }]
    });
    const request = { model: 'example', host: 'http://ollama.test:11434' };
    expect((await prepareInferenceRuntime(request, policy, deps)).options.draft_num_predict).toBe(3);
    expect((await prepareInferenceRuntime({ ...request, options: { draft_num_predict: 0 } }, policy, deps)).options.draft_num_predict).toBe(0);
    deps.hostPreferenceService.getByHost.mockResolvedValue(null);
    expect((await prepareInferenceRuntime(request, policy, deps)).options).not.toHaveProperty('draft_num_predict');
  });

  test('a reserved judge preserves explicit runner settings and inherits only missing values', async () => {
    const deps = { ...makeDeps(), pinRunnerOptions: jest.fn(async () => ({ numThread: 6, draftNumPredict: 3, keepAlive: -1 })) };
    const options = { num_ctx: 8192, draft_num_predict: 0, num_thread: 2, num_predict: 23 };
    const request = { model: 'example', claimed: true, callerDetail: 'benchmark-judge', keepAlive: 0, options };
    const explicit = await prepareInferenceRuntime(request, 'direct', deps);
    expect(explicit.options).toEqual(options);
    expect(explicit.keepAlive).toBe(0);
    const partial = await prepareInferenceRuntime({
      ...request, keepAlive: undefined, options: { num_ctx: 8192, keep_alive: 0 }
    }, 'direct', deps);
    expect(partial.options).toEqual({ num_ctx: 8192, keep_alive: 0, draft_num_predict: 3, num_thread: 6 });
    expect(partial.keepAlive).toBeUndefined();
  });

  describe('direct Benchmark judge artifact resolution', () => {
    const request = { model: 'example', host: 'http://ollama.test:11434', claimed: true, laneName: 'direct',
      callerDetail: 'benchmark-judge', includeArtifactIdentity: true, options: { num_ctx: 8192 } };
    const missing = { digest: null, registryDigest: 'registered', identitySource: 'unresolved',
      registryQualified: false, identityQualified: false };
    const judgeDeps = () => ({ ...makeDeps(), pinNumThread: async () => 0, pinRunnerOptions: async () => ({}) });

    test.each(['benchmark-judge', 'benchmark-decomposed-judge',
      'benchmark-ref-keypoint', 'benchmark-ref-contradictions', 'benchmark-ref-overall'])(
      '%s replaces the entire unresolved contract before inference', async callerDetail => {
        const deps = judgeDeps();
        const signal = new AbortController().signal;
        const first = { artifact: missing, contextBudget: { windowTokens: 4096 }, qualification: { stale: true } };
        const second = { artifact: { digest: 'registered', registryDigest: 'registered',
          registryQualified: true, identityQualified: true }, contextBudget: { windowTokens: 8192 } };
        deps.resolveInferenceContract.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
        const result = await prepareInferenceRuntime({ ...request, callerDetail, signal }, 'direct', deps);
        expect(deps.resolveInferenceContract).toHaveBeenCalledTimes(2);
        const options = { includeArtifactIdentity: true, signal };
        expect(deps.resolveInferenceContract).toHaveBeenNthCalledWith(1, expect.any(Object), options);
        expect(deps.resolveInferenceContract).toHaveBeenNthCalledWith(2, deps.resolveInferenceContract.mock.calls[0][0], options);
        expect(result.inferenceContract).toBe(second);
        expect(deps.resolveThinkingPolicy).toHaveBeenCalledTimes(1);
        expect(deps.resolveThinkingPolicy.mock.calls[0][0].capabilityContract).toBe(second);
      }
    );

    test.each([null, 'different'])('a second live digest of %s stays unqualified and ends the lookup', async digest => {
      const deps = judgeDeps();
      const second = { artifact: { ...missing, digest } };
      deps.resolveInferenceContract.mockResolvedValueOnce({ artifact: missing }).mockResolvedValue(second);
      const result = await prepareInferenceRuntime({ ...request, claimed: false }, 'direct', deps);
      expect(deps.resolveInferenceContract).toHaveBeenCalledTimes(2);
      expect(result.inferenceContract).toBe(second);
      expect(result.inferenceContract.artifact).toMatchObject({ digest, identityQualified: false });
    });

    test('cancellation during the first inventory read prevents a second read', async () => {
      const deps = judgeDeps();
      const controller = new AbortController();
      deps.resolveInferenceContract.mockImplementation(async () => {
        controller.abort();
        return { artifact: missing };
      });
      await prepareInferenceRuntime({ ...request, signal: controller.signal }, 'direct', deps);
      expect(deps.resolveInferenceContract).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['a real digest mismatch', {}, { digest: 'different' }],
      ['missing registry evidence', {}, { registryDigest: null }],
      ['unknown identity source', {}, { identitySource: null }],
      ['routed request', { laneName: 'automated' }, {}, 'generate'],
      ['no identity request', { includeArtifactIdentity: false }, {}],
      ['candidate', { callerDetail: 'benchmark' }, {}],
      ['validation', { callerDetail: 'benchmark-judge-validation' }, {}],
      ['unknown reference caller', { callerDetail: 'benchmark-ref-other' }, {}],
      ['profiler', { callerDetail: 'profiler' }, {}]
    ])('does not retry %s', async (_name, overrides, artifact, policy = 'direct') => {
      const deps = judgeDeps();
      deps.resolveInferenceContract.mockResolvedValue({ artifact: { ...missing, ...artifact }, contextBudget: {} });
      await prepareInferenceRuntime({ ...request, ...overrides }, policy, deps);
      expect(deps.resolveInferenceContract).toHaveBeenCalledTimes(1);
    });
  });

  test.each(['benchmark', 'profiler', 'benchmark-judge-validation'])(
    'direct %s keeps its pinned thread count without judge overrides', async callerDetail => {
      const deps = { ...makeDeps(), pinNumThread: async () => 4, pinRunnerOptions: jest.fn() };
      const result = await prepareInferenceRuntime({
        model: 'example', claimed: true, callerDetail, options: { num_ctx: 8192 }
      }, 'direct', deps);
      expect(result.options).toEqual({ num_ctx: 8192, num_thread: 4 });
      expect(result.keepAlive).toBeUndefined();
      expect(deps.pinRunnerOptions).not.toHaveBeenCalled();
    }
  );

  test('claimed direct evaluation runs at the CPU threads of the pin and keeps every other option exact', async () => {
    const deps = { ...makeDeps(), pinNumThread: jest.fn(async () => 4) };
    const options = { num_ctx: 2048, num_predict: 13, temperature: 0 };
    const result = await prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435', options, claimed: true }, 'direct', deps);
    expect(result.options).toEqual({ ...options, num_thread: 4 });
    expect(deps.pinNumThread).toHaveBeenCalledWith('http://ollama.test:11435', 'example:latest');
    expect(deps.hostPreferenceService.getByHost).not.toHaveBeenCalled();

    const explicit = await prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11435',
      options: { num_thread: 2 }, claimed: true }, 'direct', deps);
    expect(explicit.options.num_thread).toBe(2);
    const unpinned = await prepareInferenceRuntime({ model: 'example:latest', host: 'http://ollama.test:11434', options: {}, claimed: true },
      'direct', { ...makeDeps(), pinNumThread: async () => 0 });
    expect(unpinned.options.num_thread).toBeUndefined();
  });

  test.each(['chat', 'extension', 'direct'])('%s passes native tool schemas to context accounting', async policy => {
    const deps = makeDeps();
    const tools = [{ type: 'function', function: { name: 'read', description: 'Full schema' } }];
    await prepareInferenceRuntime({ model: 'example:latest', tools,
      messages: [{ role: 'user', content: 'hello' }], options: { num_ctx: 8192 } }, policy, deps);
    expect(deps.resolveInferenceContract).toHaveBeenCalledWith(expect.objectContaining({ tools }), { includeArtifactIdentity: true });
  });
});

describe('runner option parity across inference, probes and warm-up', () => {
  const primitives =
    require('../../src/services/hostPinPrimitives');
  const { probePayload } = require('../../src/services/watchdogRuntimePayload');
  const { withContextRefusal } = require('../../src/services/routing/contextIntegrityPolicy');

  const model = 'example:latest';
  const preference = {
    pinnedModels: [{ model, contextSize: 8192, keepAlive: -1, numThread: 6 }]
  };
  const runnerMode = payload => ({
    num_ctx: payload.options?.num_ctx,
    num_thread: payload.options?.num_thread,
    truncate: payload.truncate,
    shift: payload.shift
  });

  test('pinned CPU model keeps identical runner mode on every path', async () => {
    const prepared = await prepareInferenceRuntime({
      model, host: 'http://ollama.test:11435', options: { num_predict: 512 }
    }, 'generate', {
      hostPreferenceService: { ...primitives, getByHost: jest.fn(async () => preference) },
      resolveInferenceContract: jest.fn(async () => ({
        contextBudget: { output: { reservedTokens: 512 } }
      })),
      resolveThinkingPolicy: jest.fn(() => ({ think: false }))
    });
    const inference = withContextRefusal({ model, options: prepared.options });
    const probe = probePayload(model, prepared.options);
    const warmUp = primitives.buildWarmPayload(model, {
      keepAlive: -1,
      contextSize: 8192,
      numThread: 6
    });

    const expected = { num_ctx: 8192, num_thread: 6, truncate: false, shift: false };
    for (const payload of [inference, probe, warmUp]) {
      expect(runnerMode(payload)).toEqual(expected);
    }
  });
});
