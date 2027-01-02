'use strict';

const mockBenchmarkFetch = jest.fn();
jest.mock('node-fetch', () => (...args) => mockBenchmarkFetch(...args));
jest.mock('../../src/helpers/outboundHttpTransport', () => {
  const { CONNECT_TIME_PEER_VERIFICATION } = jest.requireActual('../../../shared/outboundHttpExecutor');
  return {
    createNodeFetchPeerTransport: () => async ({ fetchImpl, init, target }) => ({
      response: await fetchImpl(target, init),
      peerVerification: CONNECT_TIME_PEER_VERIFICATION,
    }),
  };
});

const {
  buildHarnessEnvelope,
  clearHarnessCatalogCache,
  createSpendGrant,
  executeHarnessTarget,
  getHarnessTargets,
  normalizeHarnessInvocationParameters,
  resolveHarnessTarget,
} = require('../../src/services/benchmark/harnessBrokerClient');
const { normalizeBenchmarkTarget } = require('../../../shared/benchmarkTargetContract');
const { fingerprint, normalizeWorkerReceipt } = require('../../../shared/workerContract');

const HEX = (character) => character.repeat(64);

test('native token budget covers system context and all model turns', () => {
  const native = target({ mode: 'native_agent', tier: 'local', provider: 'ollama', pricing: null,
    nativePolicy: { tools: [], filesystemMode: 'workspace_write', allowedOperations: ['read'], networkDestinations: [], maxTurns: 5, maxToolCalls: 10 } });
  const envelope = buildHarnessEnvelope({ target: native, promptText: 'Use a tool.', batchId: 'batch', cellId: 'cell', parameters: { maxTokens: 512, timeoutMs: 10000 } });
  expect(envelope.budgets.maxTokens).toBe((native.contextWindow + 512) * 5);
  expect(envelope.budgets.maxToolCalls).toBe(10);
  expect(envelope.executionProfile).toBe('native-ceiling');
});

function jsonResponse(status, payload) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  return {
    status,
    redirected: false,
    url: '',
    headers: {
      get: (name) => String(name).toLowerCase() === 'content-type' ? 'application/json' : null,
    },
    body: {
      async *[Symbol.asyncIterator]() { yield raw; },
      destroy: jest.fn(),
    },
  };
}

function target(overrides = {}) {
  return normalizeBenchmarkTarget({
    id: 'openclaw-fixture', label: 'OpenClaw fixture', executionKind: 'harness',
    mode: 'isolated_model', tier: 'free_cloud', provider: 'openrouter', model: 'vendor/model',
    modelVersion: 'provider-version-1', harness: { name: 'openclaw', version: '2026.8.1' },
    adapter: { name: 'openclaw-benchmark', version: '1.0.0' },
    profile: { id: 'benchmark-isolated', version: '1', fingerprint: HEX('1') },
    api: { name: 'openclaw-agent-cli', version: '2026.8.1' }, contextWindow: 131072,
    capabilities: { candidate: true, judge: true },
    pricing: { kind: 'free', currency: 'USD', source: 'fixture-free', effectiveAt: null, inputNanodollarsPerMillion: 0, outputNanodollarsPerMillion: 0, callNanodollars: 0 },
    available: true, observedAt: '2026-08-31T00:00:00.000Z', catalogFingerprint: HEX('a'),
    ...overrides,
  });
}

function fakeCellBudgets({ budgetId, counts = {} } = {}) {
  return {
    openCellBudget: jest.fn(async ({ envelope, targetFingerprint }) => ({ budgetId, envelopeFingerprint: envelope.fingerprint,
      targetFingerprint, ...envelope.budgets })),
    closeCellBudget: jest.fn(async id => ({ budgetId: id, turns: 1, toolCalls: 0, inputTokens: 4, outputTokens: 3,
      refusedCalls: 0, exhaustedBy: null, ...counts })),
  };
}

function receiptFor(request, output, mode) {
  const selected = request.target;
  const envelope = request.envelope;
  return normalizeWorkerReceipt({
    schema: 'agentx.worker-receipt/v1', schemaVersion: 1, executionProfile: envelope.executionProfile,
    execution: selected.adapter.name === 'hermes-subscription' ? {
      source: 'hermes', mode: 'model', modelCalls: 1, toolsExecuted: 0,
      modelVersionSource: 'not-observed', upstreamProvider: null, costSource: 'runtime-estimate',
      nativeReceiptFingerprint: HEX('1'), targetFingerprint: mode === 'other-catalog' ? HEX('2') : selected.catalogFingerprint,
      contextFingerprint: HEX('3'), payloadFingerprint: HEX('4'),
      noMemory: true, noAgentPrompt: true, noTools: true, noRuntimeFallback: true, providerRoutingPinned: true,
      reasoningEffort: 'low', outputLimitMode: 'verified-usage', providerMaxOutputTokens: 2048,
    } : undefined,
    identity: {
      harness: selected.harness, adapter: selected.adapter,
      provider: { name: selected.provider, version: 'fixture-api' },
      model: { name: selected.model, version: selected.modelVersion, digest: null, runtimeFingerprint: HEX('9') },
      api: selected.api,
      environment: { id: selected.profile.id, version: selected.profile.version, fingerprint: selected.profile.fingerprint },
    },
    fingerprints: {
      prompt: envelope.prompt.fingerprint, tools: envelope.tools.schemaFingerprint,
      policies: envelope.policies.fingerprint, envelope: envelope.fingerprint,
    },
    finalState: 'succeeded', failure: { classification: null, code: null },
    usage: { durationMs: 25, inputTokens: 4, outputTokens: 3, totalTokens: 7, costNanodollars: 0, turns: 1, toolCalls: 0 },
    toolErrors: [], humanInterventions: [], evidence: { patches: [], artifacts: [], tests: [] }, violations: [],
    result: { contractSatisfied: true, fingerprint: fingerprint(output) },
  }, { envelope });
}

describe('harness broker client', () => {
  let currentTarget;
  let executionMode;
  let requests;
  let grantRequests;
  let catalogExpiresAt;

  beforeAll(() => {
    process.env.BENCHMARK_HARNESS_ENABLED = 'true';
    process.env.AGENTX_BENCHMARK_HARNESS_URL = 'http://broker.test';
  });

  afterAll(() => {
    delete process.env.BENCHMARK_HARNESS_ENABLED;
    delete process.env.AGENTX_BENCHMARK_HARNESS_URL;
  });

  beforeEach(() => {
    currentTarget = target();
    executionMode = 'success';
    requests = [];
    grantRequests = [];
    catalogExpiresAt = new Date(Date.now() + 60_000).toISOString();
    clearHarnessCatalogCache();
    mockBenchmarkFetch.mockReset();
    mockBenchmarkFetch.mockImplementation(async (url, options = {}) => {
      const authorization = Object.entries(options.headers || {})
        .find(([name]) => name.toLowerCase() === 'authorization')?.[1];
      expect(authorization).toBeUndefined();
      if (options.method !== 'POST' && url.endsWith('/v1/benchmark/targets')) {
        return jsonResponse(200, { status: 'success', data: {
            targets: [currentTarget], observedAt: new Date().toISOString(),
            expiresAt: catalogExpiresAt, broker: { name: 'fixture', version: '1' }
          } });
      }
      if (options.method === 'POST' && url.endsWith('/v1/benchmark/execute')) {
        const request = JSON.parse(options.body);
        requests.push(request);
        if (executionMode === 'refused-tools') {
          return jsonResponse(502, { status: 'error', code: 'EXECUTOR_FAILED', error: 'executor failed: HERMES_NATIVE_TURN_LIMIT',
            failure: { classification: 'adapter_error', toolErrors: [{ tool: 'patch', code: 'PATH_MISSING', count: 2 }] } });
        }
        const data = executionMode === 'missing-receipt'
          ? { schema: 'agentx.harness-execution/v1', schemaVersion: 1, output: 'answer', fallbackUsed: false }
          : (() => {
              const output = request.role === 'judge' ? '{"score":8}' : 'cloud candidate answer';
              return {
                schema: 'agentx.harness-execution/v1', schemaVersion: 1, output,
                finishReason: 'stop', fallbackUsed: executionMode === 'fallback',
                receipt: receiptFor(request, output, executionMode),
              };
            })();
        return jsonResponse(200, { status: 'success', data });
      }
      if (options.method === 'POST' && url.endsWith('/v1/benchmark/spend-grants')) {
        const request = JSON.parse(options.body);
        grantRequests.push(request);
        const targetFingerprints = [...new Set(request.units.map((unit) => unit.targetFingerprint))].sort();
        return jsonResponse(201, { status: 'success', data: {
            schema: 'agentx.spend-grant/v1', schemaVersion: 1, grantId: 'grant-fixture',
            batchId: request.batchId, batchFingerprint: request.batchFingerprint,
            targetFingerprints, planFingerprint: HEX('d'),
            ...request.approval, expiresAt: new Date(Date.now() + 60_000).toISOString(), signature: HEX('e'),
          } });
      }
      return jsonResponse(404, { status: 'error', error: 'not found' });
    });
  });

  test('discovers a normalized target and executes it as candidate and isolated judge', async () => {
    const catalog = await getHarnessTargets({ force: true });
    expect(catalog.targets).toEqual([currentTarget]);
    const candidate = await executeHarnessTarget({
      batchId: 'batch-1', batchFingerprint: HEX('f'), cellId: 'candidate-1', target: currentTarget,
      promptText: 'candidate prompt', parameters: { maxTokens: 20, timeoutMs: 1000, thinking: true }, role: 'candidate',
    });
    const judge = await executeHarnessTarget({
      batchId: 'batch-1', batchFingerprint: HEX('f'), cellId: 'judge-1', target: currentTarget,
      promptText: 'judge prompt', parameters: { maxTokens: 20, timeoutMs: 1000 }, role: 'judge',
    });
    expect(candidate.output).toBe('cloud candidate answer');
    expect(judge.output).toBe('{"score":8}');
    expect(requests.map((request) => request.role)).toEqual(['candidate', 'judge']);
    expect(requests.map((request) => request.parameters.thinking)).toEqual([true, false]);
    expect(requests[0].envelope.selection.model.constraints)
      .not.toEqual(requests[1].envelope.selection.model.constraints);
    for (const request of requests) {
      expect(request.batchId).toBe('batch-1');
      expect(request.envelope).toMatchObject({
        executionProfile: 'portable', tools: { allowed: [] },
        budgets: { maxTurns: 1, maxToolCalls: 0 },
        policies: { filesystem: { mode: 'none' } },
      });
    }
  });

  test('verifies a Hermes subscription against the frozen catalogue and actual output limit', async () => {
    currentTarget = target({ id: 'hermes-subscription-fixture', model: 'fixture', provider: 'openai',
      harness: { name: 'hermes', version: '1' }, adapter: { name: 'hermes-subscription', version: '1.0.0' },
      api: { name: 'hermes-codex-responses', version: '1' }, capabilities: { candidate: true, judge: false },
      billing: 'included' });
    const run = maxTokens => executeHarnessTarget({ batchId: 'batch', batchFingerprint: HEX('f'), cellId: 'cell',
      target: currentTarget, promptText: 'question', parameters: { thinking: true, maxTokens } });
    const result = await run(20);
    expect(result.publicReceipt.execution).toMatchObject({ source: 'hermes', reasoningEffort: 'low' });
    expect(result.envelope.budgets).toMatchObject({ maxTokens: currentTarget.contextWindow + 20, maxCostNanodollars: 0 });
    expect(requests[0].spendGrant).toBeNull();
    await expect(run(2)).rejects.toMatchObject({ code: 'HARNESS_IDENTITY_DRIFT' });
    await expect(run(2049)).rejects.toMatchObject({ code: 'HARNESS_IDENTITY_DRIFT' });
    executionMode = 'other-catalog';
    await expect(run(20)).rejects.toMatchObject({ code: 'HARNESS_IDENTITY_DRIFT' });
  });

  test('forwards existing reservations only to local harness executors', async () => {
    const claims = [{ host: 'http://ollama.test:11434', claimBatchId: 'batch', claimGeneration: 'claim',
      workloadAdmissionId: 'admission', workloadGeneration: 'generation' }];
    await executeHarnessTarget({ batchId: 'batch', batchFingerprint: HEX('f'), cellId: 'cloud',
      target: currentTarget, promptText: 'question', runtimeClaims: claims });
    expect(requests[0].runtimeClaims).toEqual([]);
    currentTarget = target({ tier: 'local', provider: 'ollama', mode: 'native_agent', pricing: null,
      nativePolicy: { tools: [], filesystemMode: 'none', allowedOperations: [], networkDestinations: [], maxTurns: 3, maxToolCalls: 0 } });
    const budgetId = 'c'.repeat(32);
    await executeHarnessTarget({ batchId: 'batch', batchFingerprint: HEX('f'), cellId: 'native',
      target: currentTarget, promptText: 'question', runtimeClaims: claims, cellBudgets: fakeCellBudgets({ budgetId }) });
    expect(requests[1].runtimeClaims).toEqual(claims.map(claim => ({ ...claim, budgetId })));
  });

  describe('local native agent cell budget (#897)', () => {
    const claims = [{ host: 'http://ollama.test:11434', claimBatchId: 'batch', claimGeneration: 'claim',
      workloadAdmissionId: 'admission', workloadGeneration: 'generation' }];
    const budgetId = 'd'.repeat(32);
    const run = (cellBudgets, overrides = {}) => executeHarnessTarget({ batchId: 'batch', batchFingerprint: HEX('f'),
      cellId: 'native-cell', target: currentTarget, promptText: 'question', runtimeClaims: claims, cellBudgets, ...overrides });

    beforeEach(() => {
      currentTarget = target({ tier: 'local', provider: 'ollama', mode: 'native_agent', pricing: null,
        nativePolicy: { tools: [], filesystemMode: 'none', allowedOperations: [], networkDestinations: [], maxTurns: 3, maxToolCalls: 2 } });
    });

    test('opens the budget from the envelope before the broker and closes it after, with Core counts on the result', async () => {
      const budgets = fakeCellBudgets({ budgetId });
      const result = await run(budgets);
      expect(budgets.openCellBudget).toHaveBeenCalledTimes(1);
      const opened = budgets.openCellBudget.mock.calls[0][0];
      expect(opened).toMatchObject({ cellId: 'native-cell', targetFingerprint: currentTarget.fingerprint, claims });
      expect(opened.envelope.fingerprint).toBe(result.envelope.fingerprint);
      expect(opened.envelope.budgets).toMatchObject({ maxTurns: 3, maxToolCalls: 2 });
      expect(budgets.openCellBudget.mock.invocationCallOrder[0]).toBeLessThan(budgets.closeCellBudget.mock.invocationCallOrder[0]);
      expect(budgets.closeCellBudget).toHaveBeenCalledWith(budgetId);
      expect(requests[0].runtimeClaims).toEqual([{ ...claims[0], budgetId }]);
      expect(result.coreCellBudget).toMatchObject({ budgetId, turns: 1 });
    });

    test('a refused call fails the cell as budget_exceeded, whatever the broker returned', async () => {
      const refused = fakeCellBudgets({ budgetId, counts: { turns: 3, refusedCalls: 1, exhaustedBy: 'turns' } });
      await expect(run(refused)).rejects.toMatchObject({ code: 'EXECUTION_BUDGET_EXCEEDED',
        failureClassification: 'budget_exceeded', coreCellBudget: expect.objectContaining({ exhaustedBy: 'turns' }) });
      executionMode = 'missing-receipt';
      await expect(run(fakeCellBudgets({ budgetId, counts: { turns: 3, refusedCalls: 1, exhaustedBy: 'tokens' } })))
        .rejects.toMatchObject({ code: 'EXECUTION_BUDGET_EXCEEDED' });
    });

    test('a failed cell keeps the tool calls its executor refused', async () => {
      executionMode = 'refused-tools';
      const toolErrors = [{ tool: 'patch', code: 'PATH_MISSING', count: 2 }];
      await expect(run(fakeCellBudgets({ budgetId }))).rejects.toMatchObject({ code: 'EXECUTOR_FAILED', toolErrors });
      await expect(run(fakeCellBudgets({ budgetId, counts: { turns: 3, refusedCalls: 1, exhaustedBy: 'turns' } })))
        .rejects.toMatchObject({ code: 'EXECUTION_BUDGET_EXCEEDED', toolErrors });
    });

    test('Hermes receives only its host claim and its usage must agree with the closed budget', async () => {
      currentTarget = target({ tier: 'local', provider: 'ollama', mode: 'native_agent', pricing: null,
        id: 'hermes-local', model: 'agentx-primary', harness: { name: 'hermes', version: '1' },
        adapter: { name: 'hermes-native', version: '1' },
        nativePolicy: { tools: [], filesystemMode: 'none', allowedOperations: [],
          networkDestinations: ['ollama', 'http:ollama.test:11434'], maxTurns: 3, maxToolCalls: 2 } });
      const unrelated = { ...claims[0], host: 'http://other.test:11434' };
      const budgets = fakeCellBudgets({ budgetId });
      await expect(run(budgets, { runtimeClaims: [unrelated] })).rejects.toMatchObject({ code: 'CORE_CELL_BUDGET_CLAIMS_REQUIRED' });
      expect(budgets.openCellBudget).not.toHaveBeenCalled();
      let mismatch = {};
      budgets.closeCellBudget.mockImplementation(async () => ({ budgetId,
        envelopeFingerprint: budgets.openCellBudget.mock.calls.at(-1)[0].envelope.fingerprint,
        turns: 1, toolCalls: 0, inputTokens: 4, outputTokens: 3, inFlight: false, unsettledTurns: 0, ...mismatch }));
      await run(budgets, { runtimeClaims: [unrelated, ...claims] });
      expect(budgets.openCellBudget.mock.calls[0][0].claims).toEqual(claims);
      expect(requests[0].runtimeClaims).toEqual([{ ...claims[0], budgetId }]);
      for (mismatch of [{ inputTokens: 2 }, { outputTokens: 2 }, { toolCalls: 1 }, { inFlight: true },
        { unsettledTurns: 1 }, { envelopeFingerprint: HEX('1') }]) {
        await expect(run(budgets)).rejects.toMatchObject({ code: 'BUDGET_COUNT_MISMATCH' });
      }
    });

    test('Core and receipt turn counts must agree', async () => {
      await expect(run(fakeCellBudgets({ budgetId, counts: { turns: 2 } })))
        .rejects.toMatchObject({ code: 'BUDGET_COUNT_MISMATCH', coreCellBudget: expect.objectContaining({ turns: 2 }) });
    });

    test('no claims, or unreadable counts, give no result', async () => {
      const budgets = fakeCellBudgets({ budgetId });
      await expect(run(budgets, { runtimeClaims: [] })).rejects.toMatchObject({ code: 'CORE_CELL_BUDGET_CLAIMS_REQUIRED' });
      expect(budgets.openCellBudget).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
      const unreadable = fakeCellBudgets({ budgetId });
      unreadable.closeCellBudget.mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'CORE_CELL_BUDGET_UNREADABLE' }));
      await expect(run(unreadable)).rejects.toMatchObject({ code: 'CORE_CELL_BUDGET_UNREADABLE' });
    });

    test('a budget Core cannot open starts no broker execution', async () => {
      const budgets = fakeCellBudgets({ budgetId });
      budgets.openCellBudget.mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'CORE_CELL_BUDGET_UNAVAILABLE' }));
      await expect(run(budgets)).rejects.toMatchObject({ code: 'CORE_CELL_BUDGET_UNAVAILABLE' });
      expect(requests).toHaveLength(0);
    });
  });

  test('normalizes thinking as an explicit boolean and rejects ambiguous values', () => {
    expect(normalizeHarnessInvocationParameters({ thinking: true })).toMatchObject({ thinking: true });
    expect(normalizeHarnessInvocationParameters({})).toMatchObject({ thinking: false });
    expect(() => normalizeHarnessInvocationParameters({ thinking: 'true' }))
      .toThrow(expect.objectContaining({ code: 'HARNESS_PARAMETER_INVALID' }));
  });

  test('fails before execution when the catalog target drifts', async () => {
    const selected = currentTarget;
    currentTarget = target({ catalogFingerprint: HEX('b') });
    await expect(resolveHarnessTarget(selected, { force: true }))
      .rejects.toMatchObject({ code: 'HARNESS_TARGET_DRIFT' });
    expect(requests).toHaveLength(0);
  });

  test('rejects an available stale catalog before execution', async () => {
    catalogExpiresAt = new Date(Date.now() - 1_000).toISOString();
    await expect(getHarnessTargets({ force: true }))
      .rejects.toMatchObject({ code: 'HARNESS_CATALOG_STALE' });
    expect(requests).toHaveLength(0);
  });

  test('requests paid grant issuance from AIOps without a Product signing key', async () => {
    currentTarget = target({
      id: 'paid-fixture', tier: 'paid_cloud',
      pricing: { kind: 'manual_per_call', currency: 'USD', source: 'fixture', effectiveAt: '2026-08-31T00:00:00.000Z', inputNanodollarsPerMillion: 0, outputNanodollarsPerMillion: 0, callNanodollars: 1000 },
    });
    const grant = await createSpendGrant({
      batchId: 'paid-batch', targets: [currentTarget], promptCount: 2, repeats: 1,
      batchFingerprint: HEX('f'),
      executionConfig: { response_max_tokens: 10, input_token_ceiling: 10 },
      approval: { confirmed: true, maxCalls: 2, maxTokens: 40, maxCostNanodollars: 2000 },
    });
    expect(grant).toMatchObject({ batchId: 'paid-batch', maxCalls: 2, maxTokens: 40, maxCostNanodollars: 2000 });
    expect(grantRequests).toHaveLength(1);
    expect(grantRequests[0]).not.toHaveProperty('signingKey');
  });

  test.each([
    ['fallback', 'HARNESS_FALLBACK_USED'],
    ['missing-receipt', 'UNSUPPORTED_SCHEMA'],
  ])('fails closed on %s', async (mode, code) => {
    executionMode = mode;
    const attempt = executeHarnessTarget({
      batchId: 'batch-1', cellId: 'candidate-1', target: currentTarget,
      batchFingerprint: HEX('f'),
      promptText: 'candidate prompt', parameters: { maxTokens: 20, timeoutMs: 1000 }, role: 'candidate',
    });
    await expect(attempt).rejects.toMatchObject({ code, infra: true });
  });
});

test('repository cells bind an exact fixture pin and require patch, fixture and test evidence', () => {
  const native = target({ mode: 'native_agent', tier: 'local', provider: 'ollama', pricing: null,
    nativePolicy: { tools: [], filesystemMode: 'workspace_write', allowedOperations: ['read', 'update'], networkDestinations: [], maxTurns: 5, maxToolCalls: 10 } });
  const input = { target: native, promptText: 'Repair sum', batchId: 'batch', cellId: 'cell',
    parameters: { maxTokens: 512, timeoutMs: 10000 }, repoFixture: { id: 'sum-sign', fingerprint: HEX('b') } };
  const envelope = buildHarnessEnvelope(input);
  expect(envelope.selection.model.constraints).toContain(`repo-fixture:sum-sign:${HEX('b')}`);
  expect(envelope.resultContract.requiredEvidence).toEqual(['artifact', 'patch', 'tests']);
  expect(envelope.fingerprint).not.toBe(buildHarnessEnvelope({ ...input, repoFixture: { id: 'sum-sign', fingerprint: HEX('c') } }).fingerprint);
  expect(() => buildHarnessEnvelope({ ...input, target: target() })).toThrow('require native_agent');
  expect(() => buildHarnessEnvelope({ ...input, repoFixture: { id: '../private', fingerprint: HEX('b') } })).toThrow('require native_agent');
});
