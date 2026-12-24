'use strict';

// Effective routing snapshot exposed to trusted extensions and external
// consumers: configured task routes, host preferences and per-task context
// and contract evidence. Resolving a task reads its host's Ollama catalog, so
// a caller's `signal` is carried to every read, and once it aborts no further
// read starts (#189).
const { frozenCopy } = require('../../helpers/frozenCopy');
const { validDraftNumPredict } = require('../../../../shared/ollamaDraftOptions');

function positiveInteger(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : null;
}

function sanitizeHostPreference(pref, getPinnedEntries) {
  return {
    hostUrl: pref?.hostUrl || null,
    displayName: pref?.displayName || null,
    status: pref?.status || null,
    loadedModel: pref?.loadedModel || null,
    loadedModels: Array.isArray(pref?.loadedModels) ? [...pref.loadedModels] : [],
    maxConcurrentModels: positiveInteger(pref?.maxConcurrentModels),
    vramTotalMiB: positiveInteger(pref?.vramTotalMiB),
    benchmarkClaimed: Boolean(pref?.status === 'benchmarking' || pref?.benchmarkClaim?.batchId),
    pinnedModels: getPinnedEntries(pref).map((entry) => ({
      model: entry.model,
      contextSize: positiveInteger(entry.contextSize),
      keepAlive: entry.keepAlive ?? null,
      autoRestore: entry.autoRestore ?? null,
      ...(validDraftNumPredict(entry.draftNumPredict) && { draftNumPredict: entry.draftNumPredict })
    }))
  };
}

function buildTaskSnapshot(taskType, task, routerConfig, preferencesByHost, modelsMatch, endpointUrl = null) {
  const hostKey = task?.host || null;
  const hostUrl = (hostKey ? routerConfig.hosts?.[hostKey] || null : null) || endpointUrl;
  const preference = hostUrl ? preferencesByHost.get(hostUrl) || null : null;
  const pin = preference?.pinnedModels?.find((entry) => modelsMatch(entry.model, task?.model)) || null;
  return {
    taskType,
    model: pin?.model || task?.model || null,
    configuredModel: task?.model || null,
    hostKey,
    hostUrl,
    contextSize: positiveInteger(pin?.contextSize),
    contextSource: pin?.contextSize ? 'host_preference_pin' : 'unresolved',
    keepAlive: pin?.keepAlive ?? null,
    pinAligned: Boolean(pin),
    hostPreference: preference
  };
}

// A role route (#360) is served by the first pin of the endpoint its role
// resolved to; an unresolved role has no model, so nothing routes to it.
function buildRoleTaskSnapshot(taskType, role, resolution, routerConfig, preferencesByHost, modelsMatch) {
  const topology = {
    role, group: resolution?.group || null, mode: resolution?.mode || null,
    reason: resolution?.ok ? null : (resolution?.reason || 'unresolved'),
    ...(resolution?.configuredModeAvailable === false && { configuredModeAvailable: false }),
    laneContext: resolution?.laneContext ?? null,
    ...(resolution?.requestedRole && { requestedRole: resolution.requestedRole })
  };
  if (!resolution?.ok) {
    return {
      taskType, model: null, configuredModel: null, hostKey: null, hostUrl: null, contextSize: null,
      contextSource: 'unresolved', keepAlive: null, pinAligned: false, hostPreference: null, topology
    };
  }
  const resolved = buildTaskSnapshot(taskType, { model: resolution.model, host: resolution.host },
    routerConfig, preferencesByHost, modelsMatch, resolution.url);
  return { ...resolved, configuredModel: null, topology };
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || new Error('routing snapshot aborted');
}

async function readTaskEvidence(deps, resolved, options) {
  const { signal, identityMemo } = options;
  const contractInput = { model: resolved.model, host: resolved.hostUrl };
  const contractOptions = {
    ...(options.includeArtifactIdentity === true && { includeArtifactIdentity: true }),
    ...(signal && { signal }),
    ...(identityMemo && { identityMemo })
  };
  // The snapshot cache's memo resolves one exact artifact identity per model
  // and host for every task and for both reads below (#258).
  const contextOptions = {
    ...(signal && { signal }),
    ...(identityMemo && { deps: { identityMemo } })
  };
  const [contextInfo, inferenceContract] = await Promise.all([
    Object.keys(contextOptions).length
      ? deps.getContextInfo(resolved.model, resolved.hostUrl, contextOptions)
      : deps.getContextInfo(resolved.model, resolved.hostUrl),
    Object.keys(contractOptions).length
      ? deps.resolveInferenceContract(contractInput, contractOptions)
      : deps.resolveInferenceContract(contractInput)
  ]);
  return { contextInfo, inferenceContract };
}

async function readActiveCatalog(deps) {
  const docs = await deps.ModelRegistry.find({
    isActive: { $ne: false },
    status: { $ne: 'retired' }
  })
    .select('modelName sourceHost parameterSize quantization family capabilities categories')
    .sort({ modelName: 1 })
    .lean();
  return (docs || []).map((doc) => ({
    model: doc.modelName || null,
    hostUrl: doc.sourceHost || null,
    parameterSize: doc.parameterSize || null,
    quantization: doc.quantization || null,
    family: doc.family || null,
    capabilities: Array.isArray(doc.capabilities) ? doc.capabilities : [],
    categories: Array.isArray(doc.categories) ? doc.categories : []
  }));
}

async function buildEffectiveRoutingSnapshot(deps, options = {}) {
  const { signal } = options;
  throwIfAborted(signal);
  const [routerConfig, rawPreferences] = await Promise.all([
    deps.buildRouterConfigPayload(options.routerOptions || {}),
    deps.hostPreferenceService.getAll()
  ]);
  const hostPreferences = (rawPreferences || []).map((pref) =>
    sanitizeHostPreference(pref, deps.hostPreferenceService.getPinnedEntries)
  );
  const preferencesByHost = new Map(hostPreferences.map((pref) => [pref.hostUrl, pref]));
  const tasks = {};
  const warnings = [];
  const principal = routerConfig.topology?.principal;
  // A cache-bypassing caller requests independent live reads for each task.
  const evidenceByTarget = options.identityMemo ? new Map() : null;

  async function enrich(resolved) {
    if (!resolved.model || options.configuredOnly) return;
    const key = JSON.stringify([resolved.hostUrl, resolved.model]);
    try {
      let evidence = evidenceByTarget?.get(key);
      if (!evidence) {
        evidence = await readTaskEvidence(deps, resolved, options);
        evidenceByTarget?.set(key, evidence);
      }
      Object.assign(resolved, evidence);
      const context = positiveInteger(evidence.contextInfo?.num_ctx);
      if (!resolved.contextSize && context) {
        resolved.contextSize = context;
        resolved.contextSource = evidence.contextInfo.source || 'context_info';
      }
    } catch (error) {
      resolved.resolutionError = String(error?.message || 'routing capability resolution failed');
    }
  }

  for (const [taskType, task] of Object.entries(routerConfig.taskModels || {})) {
    // A departed caller must not open further host reads.
    throwIfAborted(signal);
    if (options.principalOnly && (principal || taskType !== 'daily_operator')) continue;
    const resolved = task?.role
      ? buildRoleTaskSnapshot(taskType, task.role, routerConfig.topology?.resolutions?.[taskType],
        routerConfig, preferencesByHost, deps.modelsMatch)
      : buildTaskSnapshot(taskType, task, routerConfig, preferencesByHost, deps.modelsMatch);
    await enrich(resolved);
    tasks[taskType] = resolved;
  }
  throwIfAborted(signal);

  // The principal alias follows the topology only when its route names a role.
  let principalTopology = null;
  if (principal) {
    principalTopology = buildRoleTaskSnapshot('daily_operator', principal.role, principal,
      routerConfig, preferencesByHost, deps.modelsMatch);
    await enrich(principalTopology);
    throwIfAborted(signal);
  }

  let catalog = [];
  if (!options.configuredOnly && options.includeCatalog !== false) {
    try {
      catalog = await readActiveCatalog(deps);
    } catch (error) {
      warnings.push(`Active model catalog is unavailable: ${error.message}`);
    }
  }

  return frozenCopy({
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    authority: routerConfig.authority || null,
    hosts: routerConfig.hosts || {},
    tasks,
    ...(principalTopology && { principalTopology }),
    hostPreferences,
    catalog,
    warnings
  });
}

module.exports = { buildEffectiveRoutingSnapshot };
