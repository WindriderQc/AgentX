'use strict';

const fetch = require('node-fetch');
const { TrustedRuntimeServiceError, topologyRefusal } = require('../services/routing/trustedRuntimeError');
const { prepareInferenceRuntime } = require('../services/inferenceRuntimePolicy');
const { executeAdmittedOllamaAttempt } = require('../services/routing/inferenceAttemptExecutor');
const { executeAdmittedOllamaStream } = require('../services/routing/inferenceStreamExecutor');
const { withInferenceRetry } = require('../services/routing/inferenceRetry');
const { telemetryEntry } = require('../services/routing/trustedRuntimeTelemetry');
const { observePromptPrefix } = require('../services/routing/promptPrefixFingerprint');
const { publicDegradedMarker, servedRungMarker } = require('../services/routing/taskFallbackLadder');
const { buildEffectiveRoutingSnapshot } = require('../services/routing/effectiveRoutingSnapshot');
const { frozenCopy } = require('../helpers/frozenCopy');
const { buildLocalPayload } = require('../services/routing/trustedRuntimePayload');
const { checkLaneContract } = require('../services/routing/topologyRoleRouting');

const DEFAULT_TIMEOUT_MS = 600_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 900_000;
const CONTRACT_VERSION = 1;
const MODES = new Set(['chat', 'generate', 'embed']);
const INFERENCE_REFUSALS = Object.freeze({
  INFERENCE_CONTEXT_POLICY_UNAVAILABLE: 'Inference runtime cannot enforce complete input and context overflow refusal.',
  BENCHMARK_CLAIM_ACTIVE: 'Inference host is reserved by an active benchmark workload.',
  BENCHMARK_CLAIM_PROOF_INVALID: 'Benchmark host reservation is no longer active.',
  RUNTIME_INFERENCE_ADMISSION_DENIED: 'Inference host is busy with another workload or incompatible model residency.',
  RUNTIME_INFERENCE_RECOVERY_REQUIRED: 'Inference host requires recovery before accepting new requests.'
});
// Topology role routing refusals (#360): typed, before dispatch, never retried elsewhere.
const TOPOLOGY_REFUSALS = new Set(['TOPOLOGY_ROLE_UNRESOLVED', 'LANE_CONTEXT_EXCEEDED']);
const CONSUMER_CONTRACT_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const ATTRIBUTION_IDENTIFIER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,159}$/;
const ATTRIBUTION_RUNTIME_VALUES = new Set(['agentx', 'codex', 'claude-code', 'external', 'other']);
const ATTRIBUTION_KEYS = new Set(['workItemId', 'correlationId', 'runtime', 'attempt']);
// Only errors raised by the initial local validators carry this proof. An
// identical code/status from routing or a provider does not attest no dispatch.
const preRoutingValidationRefusals = new WeakMap();
const LOCAL_OPTION_KEYS = new Set([
  'num_ctx', 'num_predict', 'temperature', 'top_p', 'top_k', 'min_p', 'typical_p',
  'seed', 'stop', 'repeat_last_n', 'repeat_penalty', 'presence_penalty',
  'frequency_penalty', 'mirostat', 'mirostat_tau', 'mirostat_eta', 'penalize_newline'
]);

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function boundedTimeout(value) {
  const configured = positiveInteger(value)
    || positiveInteger(process.env.INFERENCE_FETCH_TIMEOUT_MS)
    || DEFAULT_TIMEOUT_MS;
  return Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, configured));
}

function normalizeServerAttribution(value) {
  if (value == null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TrustedRuntimeServiceError('attribution must be an object when supplied.', {
      code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
    });
  }
  const unknownKeys = Object.keys(value).filter((key) => !ATTRIBUTION_KEYS.has(key));
  if (unknownKeys.length > 0) {
    throw new TrustedRuntimeServiceError('attribution contains unsupported fields.', {
      code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
    });
  }
  const identifier = (name) => {
    if (value[name] == null) return null;
    const text = String(value[name]).trim();
    if (!ATTRIBUTION_IDENTIFIER_PATTERN.test(text)) {
      throw new TrustedRuntimeServiceError(`${name} must be a bounded opaque identifier.`, {
        code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
      });
    }
    return text;
  };
  const workItemId = identifier('workItemId');
  const correlationId = identifier('correlationId');
  if (!workItemId && !correlationId) {
    throw new TrustedRuntimeServiceError('attribution requires workItemId or correlationId.', {
      code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
    });
  }
  const runtime = String(value.runtime || '').trim().toLowerCase();
  if (!ATTRIBUTION_RUNTIME_VALUES.has(runtime)) {
    throw new TrustedRuntimeServiceError('attribution.runtime must be a recognized runtime.', {
      code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
    });
  }
  const attempt = value.attempt == null ? 1 : Number(value.attempt);
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > 10_000) {
    throw new TrustedRuntimeServiceError('attribution.attempt must be an integer from 1 through 10000.', {
      code: 'INFERENCE_ATTRIBUTION_INVALID', statusCode: 400
    });
  }
  return frozenCopy({ workItemId, correlationId, runtime, attempt });
}

function createAbortBridge(signal, timeoutMs) {
  const controller = new AbortController();
  const abortFromCaller = () => controller.abort(signal?.reason || new Error('Inference request cancelled'));
  if (signal?.aborted) abortFromCaller();
  else signal?.addEventListener?.('abort', abortFromCaller, { once: true });
  const timer = setTimeout(() => {
    controller.abort(new Error(`Inference request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    detachCaller() { signal?.removeEventListener?.('abort', abortFromCaller); },
    cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abortFromCaller);
    }
  };
}

function validatedLocalOptions(options = {}) {
  const result = {};
  for (const [key, value] of Object.entries(options)) {
    if (!LOCAL_OPTION_KEYS.has(key)) {
      throw new TrustedRuntimeServiceError(`Unsupported local inference option: ${key}.`, {
        code: 'INFERENCE_OPTION_UNSUPPORTED', statusCode: 400
      });
    }
    result[key] = value;
  }
  const stop = result.stop;
  if (stop !== undefined
    && typeof stop !== 'string'
    && (!Array.isArray(stop) || stop.length > 16 || stop.some((item) => typeof item !== 'string'))) {
    throw new TrustedRuntimeServiceError('options.stop must be a string or at most 16 strings.', {
      code: 'INFERENCE_POLICY_INVALID', statusCode: 400
    });
  }
  for (const [key, value] of Object.entries(result)) {
    if (key !== 'stop' && key !== 'penalize_newline' && !Number.isFinite(Number(value))) {
      throw new TrustedRuntimeServiceError(`options.${key} must be numeric.`, {
        code: 'INFERENCE_POLICY_INVALID', statusCode: 400
      });
    }
  }
  if (result.penalize_newline !== undefined && typeof result.penalize_newline !== 'boolean') {
    throw new TrustedRuntimeServiceError('options.penalize_newline must be boolean.', {
      code: 'INFERENCE_POLICY_INVALID', statusCode: 400
    });
  }
  return result;
}

function validateRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    throw new TrustedRuntimeServiceError('Inference request must be an object.', {
      code: 'INVALID_INFERENCE_REQUEST', statusCode: 400
    });
  }
  if (!MODES.has(request.mode)) {
    throw new TrustedRuntimeServiceError('Inference mode must be chat, generate, or embed.', {
      code: 'INVALID_INFERENCE_MODE', statusCode: 400
    });
  }
  if (!String(request.model || '').trim() && !String(request.taskType || '').trim()) {
    throw new TrustedRuntimeServiceError('model or taskType is required.', {
      code: 'INFERENCE_MODEL_REQUIRED', statusCode: 400
    });
  }
  if (request.mode === 'chat' && !Array.isArray(request.messages)) {
    throw new TrustedRuntimeServiceError('messages must be an array for chat inference.', {
      code: 'INFERENCE_MESSAGES_REQUIRED', statusCode: 400
    });
  }
  if (Array.isArray(request.messages) && request.messages.length > 512) {
    throw new TrustedRuntimeServiceError('messages may contain at most 512 entries.', {
      code: 'INFERENCE_MESSAGES_TOO_LARGE', statusCode: 400
    });
  }
  if (request.mode === 'generate' && typeof request.prompt !== 'string') {
    throw new TrustedRuntimeServiceError('prompt must be a string for generate inference.', {
      code: 'INFERENCE_PROMPT_REQUIRED', statusCode: 400
    });
  }
  if (request.mode === 'embed' && request.input === undefined) {
    throw new TrustedRuntimeServiceError('input is required for embedding inference.', {
      code: 'INFERENCE_INPUT_REQUIRED', statusCode: 400
    });
  }
  if (Array.isArray(request.input) && request.input.length > 2048) {
    throw new TrustedRuntimeServiceError('embedding input may contain at most 2048 entries.', {
      code: 'INFERENCE_INPUT_TOO_LARGE', statusCode: 400
    });
  }
  if (request.options !== undefined
    && (!request.options || typeof request.options !== 'object' || Array.isArray(request.options))) {
    throw new TrustedRuntimeServiceError('options must be an object when supplied.', {
      code: 'INFERENCE_OPTIONS_INVALID', statusCode: 400
    });
  }
  if (request.keepAlive !== undefined
    && !((typeof request.keepAlive === 'number' && Number.isFinite(request.keepAlive))
      || (typeof request.keepAlive === 'string'
        && request.keepAlive.length <= 32
        && /^-?\d+(?:\.\d+)?(?:ms|s|m|h)?$/i.test(request.keepAlive)))) {
    throw new TrustedRuntimeServiceError('keepAlive must be a bounded duration or numeric value.', {
      code: 'INFERENCE_POLICY_INVALID', statusCode: 400
    });
  }
  if (request.exclusiveHost !== undefined && typeof request.exclusiveHost !== 'boolean') {
    throw new TrustedRuntimeServiceError('exclusiveHost must be a boolean when supplied.', {
      code: 'INFERENCE_POLICY_INVALID', statusCode: 400
    });
  }
  for (const [name, value] of [
    ['options.num_ctx', request.options?.num_ctx],
    ['options.num_predict', request.options?.num_predict],
    ['max_tokens', request.max_tokens],
    ['max_completion_tokens', request.max_completion_tokens]
  ]) {
    if (value !== undefined && !positiveInteger(value)) {
      throw new TrustedRuntimeServiceError(`${name} must be a positive integer when supplied.`, {
        code: 'INFERENCE_POLICY_INVALID', statusCode: 400
      });
    }
  }
  if (request.n !== undefined
    && (!Number.isInteger(Number(request.n)) || Number(request.n) < 1 || Number(request.n) > 8)) {
    throw new TrustedRuntimeServiceError('n must be an integer from 1 through 8 when supplied.', {
      code: 'INFERENCE_POLICY_INVALID', statusCode: 400
    });
  }
}

async function executeRoutedInference(deps, request, options = {}) {
  let attribution;
  try {
    validateRequest(request);
    attribution = normalizeServerAttribution(options.attribution);
  } catch (error) {
    if (error instanceof TrustedRuntimeServiceError && error.statusCode === 400) preRoutingValidationRefusals.set(error, options);
    throw error;
  }
  const startedAt = Date.now();
  const requestedModel = String(request.model || '').trim();
  const taskType = String(request.taskType || '').trim();
  let model = requestedModel;
  let hostUrl = null;
  let hostKey = null;
  let routingSource = 'model_router';
  let taskFallback = servedRungMarker(options.degraded, requestedModel); // a ladder rung serves this call (#135, #143)
  let roleTarget = options.topology || null; // server-resolved principal alias or task role (#360)

  if (!model && taskType) {
    const recommendation = options.ladderRetry || await deps.getAdvisoryModelForTask(taskType, {
      caller: request.callerDetail || 'trusted-extension',
      durationMs: boundedTimeout(request.timeoutMs),
      createSoftClaim: true
    });
    if (recommendation?.topology && !options.hostUrl) {
      if (recommendation.refusal) throw topologyRefusal(recommendation.refusal);
      roleTarget = recommendation.topology;
    }
    model = recommendation?.model || '';
    hostUrl = recommendation?.url || null;
    hostKey = recommendation?.host || null;
    routingSource = recommendation?.source || 'task_router';
    taskFallback = options.hostUrl ? null : publicDegradedMarker(recommendation?.degraded);
  }
  if (!model) {
    throw new TrustedRuntimeServiceError('No model is configured for the requested task.', {
      code: 'INFERENCE_MODEL_UNAVAILABLE', statusCode: 503
    });
  }

  const consumerContract = options.consumerContract == null
    ? null
    : String(options.consumerContract).trim();
  if (consumerContract && !CONSUMER_CONTRACT_PATTERN.test(consumerContract)) {
    throw new TrustedRuntimeServiceError('consumerContract must be a bounded lowercase identifier.', {
      code: 'INFERENCE_CONSUMER_CONTRACT_INVALID', statusCode: 400
    });
  }
  if (attribution && !consumerContract) {
    throw new TrustedRuntimeServiceError('attribution requires a server-attested consumer contract.', {
      code: 'INFERENCE_ATTRIBUTION_CONTRACT_REQUIRED', statusCode: 400
    });
  }

  let inferenceContract = null;
  let runtimeOptions = validatedLocalOptions(request.options || {});
  const localOptionAliases = {
    temperature: 'temperature',
    top_p: 'top_p',
    seed: 'seed',
    stop: 'stop'
  };
  for (const [requestKey, optionKey] of Object.entries(localOptionAliases)) {
    if (request[requestKey] !== undefined && runtimeOptions[optionKey] === undefined) {
      runtimeOptions[optionKey] = request[requestKey];
    }
  }
  const requestedOutputTokens = request.max_completion_tokens ?? request.max_tokens;
  if (requestedOutputTokens !== undefined && runtimeOptions.num_predict === undefined) {
    runtimeOptions.num_predict = requestedOutputTokens;
  }
  let numCtxSource = runtimeOptions.num_ctx != null ? 'caller' : 'unresolved';
  let keepAlive = request.keepAlive;
  const upstreamProtocol = 'ollama';

  if (options.hostUrl) {
    const hostCheck = deps.validateHostUrl(options.hostUrl);
    if (!hostCheck.valid) {
      throw new TrustedRuntimeServiceError(hostCheck.message || 'Inference host is not configured.', {
        code: 'INFERENCE_HOST_INVALID', statusCode: 400
      });
    }
    hostUrl = hostCheck.host;
    hostKey = deps.resolveHostKey(hostUrl);
    routingSource = roleTarget ? 'topology_role' : 'trusted_host_override';
  }
  hostUrl = hostUrl || deps.getTargetForModel(model);
  hostKey = hostKey || deps.resolveHostKey(hostUrl);
  if (!hostUrl) {
    throw new TrustedRuntimeServiceError('No routed inference host is available.', {
      code: 'INFERENCE_HOST_UNAVAILABLE', statusCode: 503
    });
  }
  const benchmarkClaim = Array.isArray(options.benchmarkClaims)
    ? options.benchmarkClaims.find(claim => typeof claim?.host === 'string'
      && claim.host.replace(/\/+$/, '') === hostUrl.replace(/\/+$/, '')) : null;
  await require('../services/inferenceImageSupport').requireImageSupport({ messages: request.messages, model, hostUrl,
    signal: options.signal, fetch: deps.fetch });
  const claimProof = benchmarkClaim ? {
    claimBatchId: benchmarkClaim.claimBatchId,
    claimGeneration: benchmarkClaim.claimGeneration,
    workloadAdmissionId: benchmarkClaim.workloadAdmissionId,
    workloadGeneration: benchmarkClaim.workloadGeneration,
    benchmarkAuthorized: true
  } : {};
  const assertClaim = () => deps.assertHostAvailableForConsumer(hostUrl, {
    callerDetail: request.callerDetail || 'trusted-extension',
    model,
    path: 'trusted-extension-contract',
    ...claimProof
  });
  const turnRequest = await require('../services/routing/localToolOffer').forTarget(request, options, { model, hostUrl, fetch: deps.fetch });
  let payload = buildLocalPayload(turnRequest, model, runtimeOptions, keepAlive);
  const runtime = await prepareInferenceRuntime({
    ...payload, host: hostUrl, claimed: Boolean(benchmarkClaim),
    options: runtimeOptions, keepAlive, think: request.think, signal: options.signal,
    dialogueHistory: options.dialogueHistory && { ...options.dialogueHistory, laneContext: roleTarget?.laneContext ?? options.dialogueHistory.laneContext },
    thinkingMode: request.thinkingMode, taskType,
    ...(options.codingCapacity && { includeArtifactIdentity: true }),
  }, request.mode === 'embed' ? 'embed' : 'extension', deps);
  ({ options: runtimeOptions, keepAlive, numCtxSource, inferenceContract } = runtime);
  payload = buildLocalPayload({ ...turnRequest, messages: runtime.messages, think: runtime.think }, model, runtimeOptions, keepAlive);
  const metadata = frozenCopy({
    requestedModel: requestedModel || null,
    taskType: taskType || null,
    model,
    hostUrl,
    hostKey,
    routingSource,
    consumerContract, upstreamProtocol,
    ...(options.dialogueHistory && { historyMessageCount: options.dialogueHistory.count + runtime.messages.length - turnRequest.messages.length }),
    options: runtimeOptions,
    numCtxSource, inferenceContract,
    ...(runtime.thinkingPolicy && { thinkingPolicy: runtime.thinkingPolicy }),
    ...(taskFallback && { routing: taskFallback }),
    ...(roleTarget && { topology: roleTarget }),
    ...(options.conversationContinuity && { conversationContinuity: options.conversationContinuity })
  });
  // Opt-in, telemetry-only prompt structure: it never enters the Ollama payload.
  const observePrefix = options.observePromptPrefix === true && request.mode === 'chat'
    && (deps.observePromptPrefix || observePromptPrefix);
  let promptPrefix = null;
  const record = entry => deps.recordInference(require('../services/conversations/ephemeralTelemetry').redact(promptPrefix ? { ...entry, promptPrefix } : entry, options));
  // Core's coding budget must survive caller detachment while a stream drains.
  const codingTimeout = options.codingCapacity && Number.isFinite(options.codingDeadlineAt)
    ? Math.max(1, options.codingDeadlineAt - Date.now()) : Infinity;
  const reportTimeout = Number.isFinite(options.reportDeadlineAt) ? Math.max(1, options.reportDeadlineAt - Date.now()) : Infinity;
  const timeoutMs = Math.min(boundedTimeout(request.timeoutMs), codingTimeout, reportTimeout);
  const abortBridge = createAbortBridge(options.signal, timeoutMs);

  try {
    // The lane must hold the input estimate plus the output budget (#360).
    const laneRefusal = checkLaneContract(roleTarget || options.conversationContinuity?.lane, inferenceContract);
    if (laneRefusal) throw topologyRefusal(laneRefusal);
    const execute = request.stream === true ? executeAdmittedOllamaStream : executeAdmittedOllamaAttempt;
    const attempt = await withInferenceRetry(async () => {
      await assertClaim();
      await require('../services/pipelineReportInference').assertDispatch(options.reportAuthority);
      const capacity = await require('../services/pipelineCodingCapacity').authorizeInference(options.codingCapacity,
        { model, hostUrl, inferenceContract, numCtx: runtimeOptions.num_ctx });
      return execute({
      hostUrl, model, payload, mode: request.mode,
      ...(options.localReceipt && attribution?.correlationId && attribution.workItemId && { requestId: attribution.correlationId, receiptRunId: attribution.workItemId }),
      useChat: request.mode === 'chat', stream: request.stream === true,
      signal: abortBridge.signal, timeoutMs: null,
      // After dispatch, keep the existing bounded drain alive even before
      // Ollama sends headers. A caller can stop delivery without losing the
      // terminal evidence required to release the inference admission.
      ...(request.stream === true && { onDispatch: () => abortBridge.detachCaller() }),
      admissionKind: request.stream === true ? 'trusted-runtime-stream' : 'trusted-runtime', cacheLabels: { consumerContract, taskType },
      callerLabel: request.callerDetail || null,
      principal: benchmarkClaim ? 'benchmark-service' : 'core-trusted-runtime', contentRetention: options.contentRetention,
      ...(capacity || {}),
      ...(benchmarkClaim && {
        workloadAdmissionId: benchmarkClaim.workloadAdmissionId,
        workloadGeneration: benchmarkClaim.workloadGeneration
      }),
      afterAdmission: async (admission) => {
        // Recheck the same Core-owned reservation after admission, just as
        // direct Benchmark inference does. No discovery or reacquisition here.
        if (benchmarkClaim) await assertClaim();
        if (capacity) await require('../services/pipelineCodingCapacity').authorizeInference(options.codingCapacity,
          { model, hostUrl, inferenceContract, numCtx: runtimeOptions.num_ctx });
        await require('../services/pipelineReportInference').assertDispatch(options.reportAuthority);
        await require('../services/pipelineReportModelRecovery').bind(options.reportAuthority, admission);
        options.signal?.throwIfAborted();
        if (observePrefix) promptPrefix ??= observePrefix({ hostUrl, model, messages: payload.messages, tools: payload.tools });
      },
      verifyRejection: true, exclusive: request.exclusiveHost === true || options.requireIdleHost === true,
      ...(request.exclusiveHost === true && {
        prepareExclusive: async (admission) => {
          const prepared = await deps.hostPreferenceService.prepareExclusiveModel(hostUrl, model, {
            signal: admission.signal,
            assertAuthorityActive: () => admission.assertActive(),
          });
          admission.assertActive();
          if (prepared?.status !== 'ready') {
            throw new TrustedRuntimeServiceError('The inference host could not complete its exclusive model handoff.', {
              code: prepared?.status === 'busy' ? 'INFERENCE_EXCLUSIVE_HOST_BUSY' : 'INFERENCE_EXCLUSIVE_HOST_PREPARE_FAILED',
              statusCode: 503,
            });
          }
        },
      }),
      }, deps);
    }, { ...options.retry, host: hostUrl, signal: options.signal
      ? AbortSignal.any([options.signal, abortBridge.signal]) : abortBridge.signal,
      beforeAttempt: options.beforeAttempt, onProgress: options.onProgress });
    if (attempt.stream) {
      void attempt.completion.then(data => {
        abortBridge.cleanup();
        const completed = data?.completed === true && data?.terminalComplete === true;
        void record(telemetryEntry(request, { ...metadata, waits: attempt.waits, promptCache: attempt.promptCache, ...(options.retry?.enabled && { retry: attempt.retry }) }, startedAt,
          completed && !abortBridge.signal.aborted && !options.signal?.aborted ? 'success' : 'error', data,
          options.signal?.aborted ? 'cancelled' : abortBridge.signal.aborted ? 'timeout'
            : (completed ? null : (data?.admissionError || 'terminal_record_unverified')),
          attribution));
      });
      // Readable EOF precedes durable admission settlement and local release.
      // Extensions must await this receipt before acknowledging an interruption.
      const completion = attempt.completion.then(data => {
        if (data?.completed !== true || data?.terminalComplete !== true || data?.admissionError) {
          throw new TrustedRuntimeServiceError('Inference stream did not complete and release successfully.', {
            code: 'RUNTIME_INFERENCE_COMPLETION_FAILED', statusCode: 503,
            cause: new Error(data?.admissionError || 'Ollama stream terminal completion was not verified')
          });
        }
        return frozenCopy(data);
      });
      // Older extensions only consume the stream; retaining a rejection handler
      // avoids an unhandled rejection without hiding failure from awaiters.
      void completion.catch(() => {});
      return Object.freeze({ ok: true, status: attempt.status, headers: attempt.response.headers,
        stream: attempt.stream, completion, metadata, retry: attempt.retry });
    }
    abortBridge.cleanup();
    void record(telemetryEntry(request, { ...metadata, waits: attempt.waits, promptCache: attempt.promptCache, ...(options.retry?.enabled && { retry: attempt.retry }) }, startedAt,
      attempt.ok ? 'success' : 'error', attempt.data,
      attempt.ok ? null : `upstream_http_${attempt.status}`, attribution));
    return Object.freeze({ ok: attempt.ok, status: attempt.status, headers: attempt.response.headers,
      ...(attempt.localReceipt && { localReceipt: frozenCopy(attempt.localReceipt) }),
      body: frozenCopy(attempt.data), raw: attempt.raw, metadata, retry: attempt.retry });
  } catch (error) {
    abortBridge.cleanup();
    const cancelled = options.signal?.aborted === true;
    const timedOut = abortBridge.signal.aborted && !cancelled;
    // #135: a light task refused before any output goes to the next rung, once.
    const ladderRetry = !cancelled && !timedOut && !options.ladderRetry && !options.hostUrl && !requestedModel && taskType && !roleTarget
      && deps.refusedBeforeDispatch?.(error) && await deps.fallbackAfterRefusal?.(taskType,
        { model, host: hostKey, url: hostUrl, degraded: taskFallback });
    void record(telemetryEntry(
      request, { ...metadata, errorCode: error.code, failure: error.failure, retry: error.retry, waits: error.inferenceWaits, promptCache: error.inferencePromptCache }, startedAt, timedOut ? 'timeout' : 'error', null,
      cancelled ? 'cancelled' : (timedOut ? `timeout_${timeoutMs}ms`
        : (Object.hasOwn(INFERENCE_REFUSALS, error.code) || TOPOLOGY_REFUSALS.has(error.code) ? error.code : error.message)),
      attribution
    ));
    if (ladderRetry) return executeRoutedInference(deps, request, { ...options, ladderRetry });
    if (!cancelled && !timedOut && TOPOLOGY_REFUSALS.has(error.code)) throw error;
    // Admission refusals happen before provider generation. Keep their reason
    // distinct from network failures so consumers can avoid transport retries.
    if (!cancelled && !timedOut && Object.hasOwn(INFERENCE_REFUSALS, error.code)) {
      throw new TrustedRuntimeServiceError(INFERENCE_REFUSALS[error.code], {
        code: error.code, statusCode: 503, cause: error
      });
    }
    throw new TrustedRuntimeServiceError(
      cancelled ? 'Inference request cancelled.' : (timedOut ? 'Inference request timed out.' : 'Routed inference failed.'),
      {
        code: cancelled ? 'INFERENCE_CANCELLED' : (timedOut ? 'INFERENCE_TIMEOUT' : 'INFERENCE_UPSTREAM_UNAVAILABLE'),
        statusCode: cancelled ? 499 : (timedOut ? 504 : 502),
        cause: error
      }
    );
  }
}

function defaultDependencies() {
  const ModelRegistry = require('../../models/ModelRegistry');
  const hostPreferenceService = require('../services/hostPreferenceService');
  const modelRouterConfig = require('../services/modelRouterConfig');
  const modelRouter = require('../services/modelRouter');
  const { getContextInfo } = require('../services/modelContextInfoService');
  const { resolveInferenceContract } = require('../services/inferenceContractService');
  const { applyContractOutputLimit } = require('../services/inferenceRuntimePolicy');
  const { assertHostAvailableForConsumer } = require('../services/benchmarkClaimGuard');
  const hostSessionHoldService = require('../services/hostSessionHoldService');
  const { beginInferenceAdmission } = require('../services/inferenceAdmissionService');
  const { modelsMatch } = require('../helpers/modelNameNormalization');
  const hostGate = require('../services/hostGate');
  const { validateHostUrl } = require('../helpers/ollamaHostConfig');
  return {
    ModelRegistry,
    hostPreferenceService,
    buildRouterConfigPayload: modelRouterConfig.buildRouterConfigPayload,
    getAdvisoryModelForTask: modelRouterConfig.getAdvisoryModelForTask,
    fallbackAfterRefusal: require('../services/routing/taskFallbackLadder').fallbackAfterRefusal,
    refusedBeforeDispatch: require('../services/routing/taskFallbackLadder').refusedBeforeDispatch,
    getTargetForModel: modelRouterConfig.getTargetForModel,
    resolveHostKey: modelRouter.resolveHostKey,
    recordInference: modelRouter.recordInference,
    getContextInfo,
    resolveInferenceContract,
    applyContractOutputLimit,
    assertHostAvailableForConsumer,
    hostSessionHoldService,
    beginInferenceAdmission,
    modelsMatch,
    hostGate,
    validateHostUrl,
    fetch
  };
}

// ── Host session holds ───────────────────────────────────────
//
// `hosts.*` lets an extension keep one model resident on one host for an
// interactive session. Core owns the state (HostPreference.sessionHold), the
// warm-up path (exclusive admission + prepareExclusiveModel), the reconciler
// skip, and the admission guard; the extension only names the host, model,
// owner, idle window, and optionally the context its turns will request.

function resolveHoldHost(deps, hostUrl) {
  const check = deps.validateHostUrl(hostUrl);
  if (!check.valid) {
    throw new TrustedRuntimeServiceError(check.message || 'Inference host is not configured.', {
      code: 'HOST_SESSION_HOLD_INVALID', statusCode: 400
    });
  }
  return check.host;
}

function holdIdentifier(value, name) {
  const text = value == null ? '' : String(value).trim();
  if (!text || text.length > 200) {
    throw new TrustedRuntimeServiceError(`${name} is required.`, {
      code: 'HOST_SESSION_HOLD_INVALID', statusCode: 400
    });
  }
  return text;
}

async function runHoldOperation(operation) {
  try {
    return frozenCopy(await operation());
  } catch (error) {
    if (error instanceof TrustedRuntimeServiceError) throw error;
    throw new TrustedRuntimeServiceError(error?.message || 'Host session hold operation failed.', {
      code: error?.code || 'HOST_SESSION_HOLD_ERROR',
      statusCode: error?.statusCode || 500,
      cause: error
    });
  }
}

async function acquireHostHold(deps, request = {}) {
  const hostUrl = resolveHoldHost(deps, request.hostUrl);
  const owner = holdIdentifier(request.owner, 'owner');
  const model = holdIdentifier(request.model, 'model');
  return runHoldOperation(() => deps.hostSessionHoldService.acquireSessionHold(hostUrl, {
    owner,
    model,
    idleTtlMs: request.idleTtlMs,
    note: request.note == null ? null : String(request.note).slice(0, 200),
    numCtx: request.numCtx ?? null,
    warm: request.warm !== false
  }));
}

async function touchHostHold(deps, request = {}) {
  const hostUrl = resolveHoldHost(deps, request.hostUrl);
  const holdId = holdIdentifier(request.holdId, 'holdId');
  const owner = request.owner == null ? null : holdIdentifier(request.owner, 'owner');
  return runHoldOperation(() => deps.hostSessionHoldService.touchSessionHold(hostUrl, holdId, {
    owner,
    warm: request.warm !== false
  }));
}

async function releaseHostHold(deps, request = {}) {
  const hostUrl = resolveHoldHost(deps, request.hostUrl);
  const holdId = holdIdentifier(request.holdId, 'holdId');
  return runHoldOperation(() => deps.hostSessionHoldService.releaseSessionHold(hostUrl, holdId));
}

async function getHostHoldStatus(deps, request = {}) {
  const hostUrl = resolveHoldHost(deps, request.hostUrl);
  return runHoldOperation(() => deps.hostSessionHoldService.getSessionHoldStatus(hostUrl));
}

function createTrustedRuntimeServices(overrides = {}) {
  const deps = { ...defaultDependencies(), ...overrides };
  const personalTasks = require('../services/personalTaskService');
  const routing = require('../services/routing/trustedRuntimeRouting').createRoutingCapabilities(deps);
  const localExecute = (request, options) => executeRoutedInference(deps, request, options);
  const conversation = require('../services/routing/conversationContinuity').createConversationContinuity({
    execute: localExecute, readSnapshot: routing.getEffectiveSnapshot, deps, validate: validateRequest });
  return Object.freeze({
    contractVersion: CONTRACT_VERSION,
    personas: Object.freeze(require('../services/personaCatalog')),
    conversations: Object.freeze(require('../services/surfaceConversationService')),
    ...require('../services/conversations/capabilities').createConversationCapabilities(),
    attachments: Object.freeze(require('../services/conversationAttachmentService')),
    memory: Object.freeze({ ...require('../services/memoryReadService'),
      notes: Object.freeze(require('../services/memoryNoteService')) }),
    pipeline: Object.freeze(require('../services/pipelineTaskPreparationService')),
    household: Object.freeze({ plants: Object.freeze(require('../services/householdPlantService')),
      plantProposals: Object.freeze(require('../services/householdPlantProposals')) }),
    tasks: Object.freeze({
      family: Object.freeze(require('../services/familyTaskService')),
      personal: Object.freeze({
        list: personalTasks.listPersonalTasks,
        snapshot: personalTasks.personalTaskSnapshot,
        review: personalTasks.reviewPersonalTask,
        edit: personalTasks.editPersonalAction,
        create: personalTasks.createPersonalTask,
        update: personalTasks.updatePersonalTask,
        complete: personalTasks.completePersonalTask,
        briefing: personalTasks.personalBriefing
      })
    }),
    inference: Object.freeze({
      conversation,
      execute(request, options) {
        return require('../services/execution/openclawInference').withExecutionSource(require('../services/embeddingRuntimeHostChain').wrap((input, fixed) => executeRoutedInference(deps, input, fixed), deps), deps.openclawClient)(request, options);
      }
    }),
    // #897: the OpenClaw bridge reserves each local native agent cell turn.
    benchmarkCellBudgets: Object.freeze({
      reserve: (claims, request) => require('../services/benchmarkCellBudget').reserve(claims, request),
      admitEmbed: claims => require('../services/benchmarkCellBudget').admitEmbed(claims)
    }),
    routing,
    hosts: Object.freeze({
      acquireHold(request) {
        return acquireHostHold(deps, request);
      },
      touchHold(request) {
        return touchHostHold(deps, request);
      },
      releaseHold(request) {
        return releaseHostHold(deps, request);
      },
      getHoldStatus(request) {
        return getHostHoldStatus(deps, request);
      }
    })
  });
}

module.exports = {
  CONTRACT_VERSION,
  TrustedRuntimeServiceError,
  acquireHostHold,
  boundedTimeout,
  buildEffectiveRoutingSnapshot,
  createAbortBridge,
  createTrustedRuntimeServices,
  executeRoutedInference,
  frozenCopy,
  getHostHoldStatus,
  isPreRoutingValidationRefusal: (error, options) => preRoutingValidationRefusals.has(error)
    && preRoutingValidationRefusals.get(error) === options,
  normalizeServerAttribution,
  releaseHostHold,
  touchHostHold,
  telemetryEntry
};
