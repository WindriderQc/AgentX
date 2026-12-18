'use strict';

const logger = require('../../config/logger');
const hostPreferenceService = require('./hostPreferenceService');
const { modelsMatch } = require('../helpers/modelNameNormalization');
const { resolveInferenceContract } = require('./inferenceContractService');
const { resolveTargetThinkingPolicy } = require('./thinkingPolicy');
const { enforceHostPin } = require('./hostPinGuard');
const { draftPredictOptions } = require('./hostPinPrimitives');
const { qualifiedToolExecution } = require('./qualifiedToolExecution');
const { fitDialogueToContext } = require('./conversations/dialogueBudget');

const JUDGE_CALLERS = new Set([
  'benchmark-judge', 'benchmark-decomposed-judge',
  'benchmark-ref-keypoint', 'benchmark-ref-contradictions', 'benchmark-ref-overall'
]);

/**
 * Runtime preparation shared by HTTP generation, chat and injected consumers.
 * On a pinned host the pin owns the load options (hostPinGuard): a request
 * inherits them, repeats them or is refused; the chat UI's values are ignored
 * instead. A claim holder (`request.claimed`, or a session hold on its model)
 * keeps the existing caller semantics below: direct evaluation keeps its exact
 * options, chat keeps caller residency overrides, injected native consumers
 * keep their explicit think value and native format.
 */
async function prepareInferenceRuntime(request, policy, overrides = {}) {
  const deps = {
    hostPreferenceService, modelsMatch, resolveInferenceContract,
    applyContractOutputLimit, enforceHostPin, ...overrides,
  };
  const { model, host, prompt, system, tools } = request;
  let options = { ...(request.options || {}) };
  let keepAlive = request.keepAlive;
  let numCtxSource = options.num_ctx != null ? 'caller'
    : ['extension', 'embed'].includes(policy) ? 'unresolved' : 'modelfile';
  const claimedDirect = policy === 'direct' && request.claimed === true;
  const preference = claimedDirect ? null : await deps.hostPreferenceService.getByHost(host);
  const pinned = claimedDirect ? { unpinned: true } : deps.enforceHostPin(preference, {
    hostUrl: host, model, options, keepAlive, claimed: request.claimed === true,
    onDiffer: policy === 'chat' ? 'ignore' : 'refuse'
  });
  let ignoredPinOptions = [];

  if (!pinned.unpinned) {
    if (pinned.options.num_ctx != null && (options.num_ctx == null || pinned.ignored.includes('num_ctx'))) {
      numCtxSource = 'host_preference_pin';
    }
    ({ options, keepAlive } = pinned);
    ignoredPinOptions = pinned.ignored;
  } else if (policy !== 'direct') {
    if (policy === 'chat') {
      ({ options, keepAlive, numCtxSource } = deps.hostPreferenceService.resolvePinnedRuntimeOptions(
        preference, model, options, keepAlive
      ));
    } else {
      const entries = policy === 'generate'
        ? (preference ? deps.hostPreferenceService.getPinnedEntries(preference) : [])
        : (preference?.pinnedModels || []);
      const pin = entries.find(entry => deps.modelsMatch(entry.model, model));
      if (pin) {
        keepAlive = pin.keepAlive ?? -1;
        const contextSize = Number(pin.contextSize);
        if (options.num_ctx == null && Number.isFinite(contextSize) && contextSize > 0) {
          options.num_ctx = Math.round(contextSize);
          numCtxSource = 'host_preference_pin';
        }
        // A different num_thread reloads the runner, so inference reuses the pin's.
        const numThread = Number(pin.numThread);
        if (options.num_thread == null && Number.isSafeInteger(numThread) && numThread > 0) options.num_thread = numThread;
        if (options.draft_num_predict == null) Object.assign(options, draftPredictOptions(pin));
      }
    }
  } else if (claimedDirect && ['benchmark-judge', 'benchmark-decomposed-judge'].includes(request.callerDetail)
    && Number.isSafeInteger(options.num_ctx) && options.num_ctx > 0) {
    // Standalone judging reserves the host. Falling back to the runner's
    // draft default can reload an otherwise identical pin and evict a peer.
    const lookup = deps.pinRunnerOptions || require('./pinThreadLookup').pinRunnerOptions;
    const pin = await lookup(host, model, { judgeContext: options.num_ctx });
    if (options.num_thread == null && pin.numThread) options.num_thread = pin.numThread;
    if (options.draft_num_predict === undefined) Object.assign(options, draftPredictOptions(pin));
    if (keepAlive === undefined && options.keep_alive === undefined) keepAlive = pin.keepAlive;
  } else if (options.num_thread == null) {
    // Evaluation keeps its exact options, except the pin's CPU threads: they
    // describe the host, not the model. Without them a CPU host capped below
    // its core count runs Ollama's default thread count and is measured
    // several times slower than it serves.
    const numThread = await (deps.pinNumThread || require('./pinThreadLookup').pinNumThread)(host, model);
    if (numThread) options.num_thread = numThread;
  }
  const messages = fitDialogueToContext({ messages: request.messages, system, tools,
    windowTokens: Math.min(options.num_ctx ?? Infinity, request.dialogueHistory?.laneContext ?? Infinity),
    outputTokens: options.num_predict }, request.dialogueHistory);
  const contractInput = {
    model, host, prompt, messages, system, tools,
    requestedNumCtx: options.num_ctx, numCtxSource,
    requestedMaxOutputTokens: options.num_predict,
  };
  const toolTurn = (Array.isArray(request.tools) && request.tools.length > 0) || messages?.at(-1)?.role === 'tool';
  const exactIdentity = !claimedDirect && toolTurn ? true : request.includeArtifactIdentity;
  const directJudge = policy === 'direct' && request.laneName === 'direct'
    && request.includeArtifactIdentity === true && JUDGE_CALLERS.has(request.callerDetail);
  const contractOptions = { includeArtifactIdentity: exactIdentity,
    ...(directJudge && request.signal && { signal: request.signal }) };
  let inferenceContract = exactIdentity === undefined
    ? await deps.resolveInferenceContract(contractInput)
    : await deps.resolveInferenceContract(contractInput, contractOptions);
  // A busy Ollama host can time out on /api/tags. Before generation, give
  // the entire contract one fresh read. Never substitute the registry digest
  // or retry an observed mismatch. Benchmark still checks its frozen contract.
  const artifact = inferenceContract?.artifact;
  if (directJudge && !request.signal?.aborted && artifact?.digest === null
      && typeof artifact.registryDigest === 'string' && artifact.registryDigest.trim()
      && artifact.registryQualified === false && artifact.identityQualified === false
      && artifact.identitySource === 'unresolved') {
    inferenceContract = await deps.resolveInferenceContract(contractInput, contractOptions);
  }
  // Owned direct campaigns keep their explicit experimental controls. Daily
  // tool inference reuses the exact execution qualified for this artifact.
  const toolExecution = claimedDirect ? null : qualifiedToolExecution(request, { inferenceContract });
  if (toolExecution) Object.assign(options, toolExecution.options,
    { temperature: toolExecution.temperature, top_p: toolExecution.top_p });
  if (policy !== 'chat' && policy !== 'embed') {
    deps.applyContractOutputLimit({ routed: policy !== 'direct', options, inferenceContract });
  }
  let thinkingPolicy = null;
  if (policy !== 'embed') {
    // Without an explicit setting, injected runtimes preserve Ollama's native default.
    if (policy === 'extension' && request.thinkingMode == null && !toolExecution &&
        (request.think == null || typeof request.think === 'boolean')) {
      thinkingPolicy = request.think == null ? { mode: 'auto', source: 'runtime_default' }
        : { mode: request.think ? 'on' : 'off', think: request.think, source: 'explicit' };
    } else {
      thinkingPolicy = await resolveTargetThinkingPolicy({ host, model, signal: request.signal, toolExecution,
        requestedThink: request.think, thinkingMode: request.thinkingMode, capabilityContract: inferenceContract,
        taskType: request.taskType, rawResponseRequested: request.rawResponseRequested }, deps);
    }
  }
  return { messages, options, keepAlive, numCtxSource, inferenceContract, thinkingPolicy, ignoredPinOptions,
    think: thinkingPolicy ? thinkingPolicy.think : request.think };
}

/**
 * Preserve an app-managed embedding pin across normal inference traffic.
 * Preference lookup fails open so Mongo availability cannot block embeddings.
 */
async function resolveEmbeddingKeepAlive(host, model) {
  try {
    const pref = await hostPreferenceService.getByHost(host);
    return hostPreferenceService.resolvePinnedRuntimeOptions(pref, model, {}).keepAlive;
  } catch (err) {
    logger.warn('Embedding pin options unavailable; using Ollama default residency', {
      host,
      model,
      error: err.message
    });
    return undefined;
  }
}

/**
 * Enforce the contract's output reserve only on routed daily traffic. Direct
 * profiler/benchmark calls and explicit caller values keep full control.
 */
function applyContractOutputLimit({ routed, options, inferenceContract }) {
  const resolvedOutputTokens = Number(inferenceContract?.contextBudget?.output?.reservedTokens);
  if (routed && options.num_predict == null
      && Number.isInteger(resolvedOutputTokens) && resolvedOutputTokens > 0) {
    options.num_predict = resolvedOutputTokens;
    inferenceContract.contextBudget.enforcement = 'ollama_num_predict';
  } else if (options.num_predict != null) {
    inferenceContract.contextBudget.enforcement = 'caller_num_predict';
  }
}

module.exports = {
  prepareInferenceRuntime,
  applyContractOutputLimit,
  resolveEmbeddingKeepAlive
};
