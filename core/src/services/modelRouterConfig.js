'use strict';
/**
 * Model Router — Static Configuration
 *
 * Centralises all host state, model→host mapping, task→model mapping,
 * and the classification prompt.
 *
 * Environment/code values are deployment defaults. Persisted RouterTaskConfig
 * rows are the operational app configuration: they load from MongoDB on
 * demand and merge into TASK_MODELS without a service restart. Resetting a
 * row deliberately deletes that app override and reveals its deployment default.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Classifier-vs-direct-invoke split
 * ─────────────────────────────────────────────────────────────────────────
 * Task types come in two flavours:
 *
 *   1. CLASSIFIABLE_TASKS — categories that the lightweight classifier is
 *      allowed to emit. These are advertised to the LLM in
 *      `CLASSIFICATION_PROMPT`. A user-facing chat request with autoRoute
 *      enabled can land on any of these.
 *
 *   2. DIRECT_INVOKE_TASKS — categories that are ONLY routed when a known
 *      caller passes an explicit `taskType` arg (RAG pipeline, buddy
 *      reactor, janitor, embedding workers). These are deliberately NOT
 *      advertised in the classifier prompt — the classifier has no business
 *      picking "embeddings" or "rag_reranking" from a freeform chat.
 *
 * `DEFAULT_TASK_MODELS` is the union of both and remains the canonical
 * surface for downstream code (`TASK_MODELS`, overrides, config UI).
 * Adding a new task type: decide which bucket it belongs in, add it there,
 * and — if classifiable — also add it to `CLASSIFICATION_PROMPT`.
 */

const logger = require('../../config/logger');
const crypto = require('crypto');
const { resolveAdvisoryHost } = require('../helpers/schedulerClient');
const { isEmbeddingModelName } = require('../../../shared/embeddingModels');
const { modelsMatch } = require('../helpers/modelNameNormalization');
const {
    getModelReadiness,
    compareReadiness
} = require('./modelReadinessService');
const {
    TASK_TYPE_METADATA,
    ROUTING_EXPLAINER_STEPS,
    CLASSIFICATION_PROMPT
} = require('./modelRouterTaskMetadata');
const {
    HOSTS,
    refreshHosts,
    PRODUCT_DEFAULT_MODEL,
    PRODUCT_MASTER_BRAIN_MODEL,
    CLASSIFIABLE_TASKS,
    DIRECT_INVOKE_TASKS,
    DEFAULT_TASK_MODELS,
    CLASSIFICATION_MODEL,
    CLASSIFICATION_HOST,
    staysOnConfiguredHost, sameResidencyAs
} = require('./modelRouterDefaults');
const roleRouting = require('./routing/topologyRoleRouting');

// ── Pin cache: model → hostUrl — loaded async from HostPreference ────────
// Prevents bare-model chat calls (no taskType, no host) from arbitrarily
// picking primary/secondary. If any host has this model in its pinnedModels
// array, we route there first — matches the per-host pin design rule and
// prevents cascade evictions. The cache reads pinnedModels only,
// with a service-layer fallback for legacy docs still in the DB.
let _pinCache = new Map();
// hostUrl → pinned model names in pin order, for route defaults that follow
// their host's pin (see rebuildTaskModels).
let _hostPins = new Map();
let _pinCacheLoadedAt = 0;
let _pinCacheRefreshing = null;

async function refreshPinCache() {
    if (_pinCacheRefreshing) return _pinCacheRefreshing;
    _pinCacheRefreshing = (async () => {
        try {
            const hostPrefService = require('./hostPreferenceService');
            const nameMap = await hostPrefService.getPinnedModelsMap();
            const next = new Map();
            const hostPins = new Map();
            for (const [hostUrl, names] of nameMap) {
                hostPins.set(hostUrl, (names || []).filter(Boolean));
                for (const m of names) {
                    if (m && !next.has(m.toLowerCase())) {
                        next.set(m.toLowerCase(), hostUrl);
                    }
                }
            }
            _pinCache = next;
            _hostPins = hostPins;
            _pinCacheLoadedAt = Date.now();
            rebuildTaskModels();
        } catch (_e) {
            // Silent — first call might fire before Mongo is connected.
            // Subsequent refresh ticks will succeed once DB is up.
        } finally {
            _pinCacheRefreshing = null;
        }
    })();
    return _pinCacheRefreshing;
}

// Waits for a refresh already in flight, then reads the pins again, so a
// caller that just changed a pin sees it (an in-flight read may predate it).
async function refreshPinCacheNow() {
    if (_pinCacheRefreshing) {
        try { await _pinCacheRefreshing; } catch { /* ignore */ }
    }
    return refreshPinCache();
}

function lookupPinnedHost(model) {
    if (!model) return null;
    return _pinCache.get(model.toLowerCase()) || null;
}

// Kick off an initial load + refresh every 60s. Guarded so a stale/missing
// Mongo connection doesn't crash the router.
//
// In NODE_ENV=test we skip the interval entirely. The live refresh only
// matters for long-running production processes; in tests it's a leaked
// timer that races Jest's per-file teardown — a tick firing mid-teardown
// hits an inner require('./hostPreferenceService') after Jest has emptied
// its module registry and throws "trying to import a file after the Jest
// environment has been torn down". afterAll-based clearInterval is racy
// because the tick can be queued before clearInterval runs.
// Tests that need a populated cache call refreshPinCache() directly.
refreshPinCache();
let _pinCacheInterval = process.env.NODE_ENV === 'test'
    ? null
    : setInterval(refreshPinCache, 60_000);
if (_pinCacheInterval && typeof _pinCacheInterval.unref === 'function') _pinCacheInterval.unref();

// Stop hook for any caller that wants to settle pending work (used in tests
// to await the initial refresh kicked off above).
async function stopPinCacheRefresh() {
    if (_pinCacheInterval) {
        clearInterval(_pinCacheInterval);
        _pinCacheInterval = null;
    }
    if (_pinCacheRefreshing) {
        try { await _pinCacheRefreshing; } catch { /* ignore */ }
    }
}

function isClassifiableTask(taskType) {
    return Object.prototype.hasOwnProperty.call(CLASSIFIABLE_TASKS, taskType);
}

function isDirectInvokeTask(taskType) {
    return Object.prototype.hasOwnProperty.call(DIRECT_INVOKE_TASKS, taskType);
}

const TASK_MODELS = cloneTaskModels(DEFAULT_TASK_MODELS);
// Task types whose effective model is their host's pin rather than their
// deployment default (no stored route, default model pinned nowhere).
const HOST_PIN_FOLLOWERS = new Map();
let taskModelOverrides = {};
let taskOverridesLoaded = false;
let taskOverridesLoadPromise = null;

function canonicalRoutingConfig() {
    refreshHosts();
    const taskModels = Object.fromEntries(
        Object.entries(TASK_MODELS)
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([taskType, entry]) => [taskType, {
                model: entry?.model || null,
                host: entry?.host || null,
                ...roleFields(entry)
            }])
    );
    return {
        hosts: Object.fromEntries(Object.entries(HOSTS).sort(([left], [right]) => left.localeCompare(right))),
        taskModels,
        classifier: { model: CLASSIFICATION_MODEL, host: CLASSIFICATION_HOST }
    };
}

function getRoutingConfigVersion() {
    const digest = crypto
        .createHash('sha256')
        .update(JSON.stringify(canonicalRoutingConfig()))
        .digest('hex')
        .slice(0, 16);
    return `router-${digest}`;
}

function getEquivalentClassifiableTarget() {
    const taskTypes = Object.keys(CLASSIFIABLE_TASKS);
    const entries = taskTypes.map(taskType => ({ taskType, ...TASK_MODELS[taskType] }));
    if (entries.length === 0 || entries.some(entry => !entry.model || !entry.host)) return null;
    const targets = new Set(entries.map(entry => `${entry.model}\u0000${entry.host}`));
    if (targets.size !== 1) return null;
    const representative = entries.find(entry => entry.taskType === 'general_chat') || entries[0];
    return {
        model: representative.model,
        host: representative.host,
        representativeTaskType: representative.taskType,
        equivalentTaskTypes: taskTypes
    };
}

function classifierRespectsHostPin() {
    return String(process.env.AGENTX_CLASSIFIER_RESPECT_PRIMARY_PIN || 'true').toLowerCase() !== 'false';
}

async function resolveClassificationConfig() {
    refreshHosts();
    const hostUrl = HOSTS[CLASSIFICATION_HOST] || null;
    const config = {
        model: CLASSIFICATION_MODEL,
        host: CLASSIFICATION_HOST,
        hostUrl,
        source: 'configured',
        prompt: CLASSIFICATION_PROMPT
    };

    if (!hostUrl || !classifierRespectsHostPin()) return config;

    try {
        const hostPrefService = require('./hostPreferenceService');
        const pref = await hostPrefService.getByHost(hostUrl);
        const primaryPin = hostPrefService.getPinnedEntries(pref)?.[0]?.model || null;
        if (primaryPin) {
            return {
                ...config,
                model: primaryPin,
                source: 'host_preference_pin',
                configuredModel: CLASSIFICATION_MODEL
            };
        }
    } catch (err) {
        logger.debug('[ModelRouterConfig] classifier pin lookup skipped', {
            host: hostUrl,
            error: err.message
        });
    }

    return config;
}

// A role route (#360) carries `role` and, with several topology groups,
// `group`. Host routes keep exactly their historical `{ model, host }` shape.
function roleFields(entry) {
    if (!roleRouting.isRoleRoute(entry)) return {};
    return entry.group ? { role: entry.role, group: entry.group } : { role: entry.role };
}

function routeEntry(entry) {
    if (roleRouting.isRoleRoute(entry)) return { model: null, host: null, ...roleFields(entry) };
    return { model: entry.model, host: entry.host };
}

function cloneTaskModels(taskModels) {
    return Object.fromEntries(
        Object.entries(taskModels || {}).map(([taskType, entry]) => [taskType, routeEntry(entry)])
    );
}

function getDefaultTaskModels() {
    return cloneTaskModels(DEFAULT_TASK_MODELS);
}

function getTaskModelOverrides() {
    return cloneTaskModels(taskModelOverrides);
}

function getEffectiveTaskModels() {
    return cloneTaskModels(TASK_MODELS);
}

function isKnownTaskType(taskType) {
    return Object.prototype.hasOwnProperty.call(DEFAULT_TASK_MODELS, taskType);
}

function isKnownHost(host) { // a host key whose URL is configured; '' means not set up
    return Object.prototype.hasOwnProperty.call(HOSTS, host) && Boolean(HOSTS[host]);
}

function routeDefaultsFollowHostPin() {
    return String(process.env.AGENTX_ROUTE_DEFAULTS_FOLLOW_HOST_PIN || 'true').toLowerCase() !== 'false';
}

// The host pin owns what its host loads (#829). A deployment default that
// names a model pinned on no host would load a second runner over the pin, so
// a task without a stored route follows its host's pin instead: the first
// pinned chat model, or the first pinned embedding model for an embedding
// default. A default pinned on another host keeps the existing behaviour of
// following its model there. Stored routes and explicit callers keep priority.
function hostPinFor(entry) {
    if (!routeDefaultsFollowHostPin() || !entry?.model || !entry.host) return null;
    const hostUrl = HOSTS[entry.host];
    const pins = hostUrl ? _hostPins.get(hostUrl) : null;
    if (!pins?.length) return null;
    if (pins.some((pin) => modelsMatch(pin, entry.model))) return null;
    if (lookupPinnedHost(entry.model)) return null;
    const embedding = isEmbeddingModelName(entry.model);
    return pins.find((pin) => isEmbeddingModelName(pin) === embedding) || null;
}

function rebuildTaskModels() {
    refreshHosts();
    const merged = cloneTaskModels(DEFAULT_TASK_MODELS);
    HOST_PIN_FOLLOWERS.clear();

    Object.entries(merged).forEach(([taskType, entry]) => {
        if (Object.prototype.hasOwnProperty.call(taskModelOverrides, taskType)) return;
        const pinned = hostPinFor(entry);
        if (pinned) {
            HOST_PIN_FOLLOWERS.set(taskType, entry.model);
            merged[taskType] = { model: pinned, host: entry.host };
        }
    });

    Object.entries(taskModelOverrides).forEach(([taskType, entry]) => {
        if (isKnownTaskType(taskType)) {
            merged[taskType] = routeEntry(entry);
        }
    });

    Object.keys(TASK_MODELS).forEach((taskType) => delete TASK_MODELS[taskType]);
    Object.assign(TASK_MODELS, merged);
}

function getHostPinFollowers() {
    return [...HOST_PIN_FOLLOWERS.keys()];
}

function unknownTaskError(taskType) {
    const error = new Error(`Unknown task type: ${taskType}`);
    error.statusCode = 404;
    return error;
}

function normalizeTaskOverride(taskType, entry, { requireTopology = false } = {}) {
    if (!isKnownTaskType(taskType)) throw unknownTaskError(taskType);

    // A route names either a host or a topology role, never both (#360).
    const roleTarget = roleRouting.normalizeRoleTarget(entry, { requireTopology });
    if (roleTarget) return roleTarget;

    const model = typeof entry?.model === 'string' ? entry.model.trim() : '';
    const host = typeof entry?.host === 'string' ? entry.host.trim() : '';

    if (!model || !host) {
        const error = new Error('model and host are required');
        error.statusCode = 400;
        throw error;
    }

    if (!isKnownHost(host)) {
        const error = new Error(`Unknown host: ${host}`);
        error.statusCode = 400;
        throw error;
    }

    return { model, host };
}

function isDefaultMapping(taskType, entry) {
    if (roleRouting.isRoleRoute(entry)) return false;
    const defaults = DEFAULT_TASK_MODELS[taskType];
    return defaults.model === entry.model && defaults.host === entry.host;
}

function getTaskModelConfigState() {
    return Object.fromEntries(Object.keys(DEFAULT_TASK_MODELS).map((taskType) => {
        const defaults = DEFAULT_TASK_MODELS[taskType];
        const override = taskModelOverrides[taskType] || null;
        const effective = TASK_MODELS[taskType];

        return [taskType, {
            default: { model: defaults.model, host: defaults.host },
            override: override ? routeEntry(override) : null,
            effective: routeEntry(effective),
            isOverride: !!override,
            followsHostPin: HOST_PIN_FOLLOWERS.has(taskType)
        }];
    }));
}

async function loadTaskModelOverridesFromDb() {
    const RouterTaskConfig = require('../../models/RouterTaskConfig');
    const docs = await RouterTaskConfig.find({}).lean();
    const nextOverrides = {};

    docs.forEach((doc) => {
        if (!isKnownTaskType(doc.taskType)) {
            logger.warn('[ModelRouterConfig] ignoring unknown task override', { taskType: doc.taskType });
            return;
        }

        try {
            nextOverrides[doc.taskType] = normalizeTaskOverride(doc.taskType, doc);
        } catch (err) {
            logger.warn('[ModelRouterConfig] ignoring invalid task override', {
                taskType: doc.taskType,
                error: err.message
            });
        }
    });

    taskModelOverrides = nextOverrides;
    taskOverridesLoaded = true;
    rebuildTaskModels();
    return getTaskModelOverrides();
}

async function ensureTaskModelOverridesLoaded(options = {}) {
    if (taskOverridesLoaded && options.force !== true) {
        return getTaskModelOverrides();
    }

    if (taskOverridesLoadPromise) {
        return taskOverridesLoadPromise;
    }

    taskOverridesLoadPromise = loadTaskModelOverridesFromDb()
        .catch((err) => {
            logger.warn('[ModelRouterConfig] failed to load task overrides, using defaults', {
                error: err.message
            });
            taskModelOverrides = {};
            taskOverridesLoaded = true;
            rebuildTaskModels();
            return getTaskModelOverrides();
        })
        .finally(() => {
            taskOverridesLoadPromise = null;
        });

    return taskOverridesLoadPromise;
}

async function saveTaskModelOverride(taskType, entry) {
    const RouterTaskConfig = require('../../models/RouterTaskConfig');
    const normalized = normalizeTaskOverride(require('./routing/editableTasks').assertEditableTask(taskType), entry,
        { requireTopology: true });

    if (isDefaultMapping(taskType, normalized)) {
        await RouterTaskConfig.deleteOne({ taskType });
        delete taskModelOverrides[taskType];
    } else if (roleRouting.isRoleRoute(normalized)) {
        await RouterTaskConfig.findOneAndUpdate(
            { taskType },
            {
                $set: { taskType, ...normalized },
                $unset: { model: 1, host: 1, ...(normalized.group ? {} : { group: 1 }) }
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        taskModelOverrides[taskType] = normalized;
    } else {
        // A host route replacing a role route drops the role fields; a host
        // route replacing a host route keeps its historical write unchanged.
        const replacesRole = roleRouting.isRoleRoute(taskModelOverrides[taskType]);
        await RouterTaskConfig.findOneAndUpdate(
            { taskType },
            {
                taskType, model: normalized.model, host: normalized.host,
                ...(replacesRole && { $unset: { role: 1, group: 1 } })
            },
            { upsert: true, new: true, setDefaultsOnInsert: true }
        );
        taskModelOverrides[taskType] = normalized;
    }

    taskOverridesLoaded = true;
    rebuildTaskModels();
    return getTaskModelConfigState()[taskType];
}

async function resetTaskModelOverride(taskType) {
    if (!isKnownTaskType(taskType)) throw unknownTaskError(taskType);

    const RouterTaskConfig = require('../../models/RouterTaskConfig');
    await RouterTaskConfig.deleteOne({ taskType });
    delete taskModelOverrides[taskType];
    taskOverridesLoaded = true;
    rebuildTaskModels();
    return getTaskModelConfigState()[taskType];
}

// Every refusal a task route change can raise, checked without a write: it
// reads the request, this module's memory and the topology declaration only.
function assertTaskModelChange(taskType, entry) {
    if (entry?.resetToDefault === true) {
        if (!isKnownTaskType(taskType)) throw unknownTaskError(taskType);
        return;
    }
    normalizeTaskOverride(require('./routing/editableTasks').assertEditableTask(taskType), entry,
        { requireTopology: true });
}

// Apply `[taskType, entry]` changes in order; an entry is a route or
// `{ resetToDefault: true }`. Every change is validated before the first
// write, so an invalid request changes nothing. Only that validation is
// attested to the caller's lease (refuseBeforeEffect): once a write has
// started, a failure is left for the lease to treat as ambiguous.
async function applyTaskModelChanges(changes, { refuseBeforeEffect = error => error } = {}) {
    try {
        for (const [taskType, entry] of changes) assertTaskModelChange(taskType, entry);
    } catch (error) {
        throw refuseBeforeEffect(error);
    }
    const states = [];
    for (const [taskType, entry] of changes) {
        states.push(entry?.resetToDefault === true
            ? await resetTaskModelOverride(taskType)
            : await saveTaskModelOverride(taskType, entry));
    }
    return states;
}

async function resetAllTaskModelOverrides() {
    const RouterTaskConfig = require('../../models/RouterTaskConfig');
    await RouterTaskConfig.deleteMany({});
    taskModelOverrides = {};
    taskOverridesLoaded = true;
    rebuildTaskModels();
    return getTaskModelConfigState();
}

async function getAvailableRoutingModels() {
    const known = new Set();
    Object.values(TASK_MODELS).forEach((entry) => {
        if (entry?.model) known.add(entry.model);
    });

    try {
        const ModelRegistry = require('../../models/ModelRegistry');
        const docs = await ModelRegistry.find({
            isActive: true,
            status: { $ne: 'retired' }
        })
            .sort({ modelName: 1 })
            .select({ modelName: 1, _id: 0 })
            .lean();

        docs.forEach((doc) => {
            if (doc?.modelName) {
                known.add(doc.modelName);
            }
        });
    } catch (err) {
        logger.warn('[ModelRouterConfig] failed to load model registry entries for routing UI', {
            error: err.message
        });
    }

    return [...known].sort((left, right) => left.localeCompare(right));
}

async function buildRouterConfigPayload(options = {}) {
    await ensureTaskModelOverridesLoaded(options);
    refreshHosts();

    const classification = await resolveClassificationConfig();

    return {
        authority: {
            operational: 'routertaskconfigs',
            deploymentDefaults: 'environment_and_code',
            resetBehavior: 'delete_app_override'
        },
        taskModels: getEffectiveTaskModels(),
        backgroundLookupGuardVersion: require('./routing/backgroundLookupGuard').VERSION,
        hosts: { ...HOSTS },
        taskMetadata: TASK_TYPE_METADATA,
        explainerSteps: ROUTING_EXPLAINER_STEPS,
        // taskTypes: the lanes a classified turn can land on.
        classification: { ...classification, taskTypes: Object.keys(CLASSIFIABLE_TASKS) },
        defaults: { taskModels: getDefaultTaskModels() },
        overrides: { taskModels: getTaskModelOverrides() },
        taskConfigState: getTaskModelConfigState(),
        availableModels: await getAvailableRoutingModels(),
        ...await topologyPayload()
    };
}

// Role routing state for the editor and the routing snapshot. Present only
// when a topology is declared; the topology is observed only for role routes.
async function topologyPayload() {
    const runtimeTopology = require('./runtimeTopologyService');
    let declared;
    try {
        declared = runtimeTopology.parseTopology();
    } catch {
        return { topology: { declared: true, valid: false, roles: [], groups: [], resolutions: {}, principal: null } };
    }
    if (!declared.configured) return {};
    const resolutions = {};
    for (const [taskType, entry] of Object.entries(TASK_MODELS)) {
        if (roleRouting.isRoleRoute(entry)) resolutions[taskType] = await resolveRoleEntry(entry);
    }
    return {
        topology: {
            declared: true, valid: true, roles: [...runtimeTopology.ROLES],
            groups: declared.groups.map(group => ({ id: group.id, label: group.label })),
            resolutions,
            principal: await resolvePrincipalTopology()
        }
    };
}

function resolveRoleEntry(entry) {
    refreshHosts();
    return roleRouting.resolveRoleRoute(roleFields(entry), { hosts: HOSTS });
}

/**
 * The principal alias target when the principal route (`daily_operator`)
 * names a role: that role in the active mode, and for `conversation` the
 * pooled pin when the active mode has no conversation role. Null when the
 * principal route names a host, so the alias keeps its historical behaviour.
 */
async function resolvePrincipalTopology() {
    const entry = TASK_MODELS.daily_operator;
    if (!roleRouting.isRoleRoute(entry)) return null;
    const resolution = await resolveRoleEntry(entry);
    if (!resolution.ok && entry.role === 'conversation' && resolution.reason === 'role_not_in_active_mode') {
        const pooled = await resolveRoleEntry({ ...entry, role: 'pooled' });
        if (pooled.ok) return { ...pooled, requestedRole: 'conversation' };
    }
    return resolution;
}

function getTargetForModel(model) {
    refreshHosts();
    if (!model) return HOSTS.primary || HOSTS.secondary || HOSTS.tertiary;

    const normalizedModel = model.toLowerCase().trim();

    // Pin-aware lookup: if a host has this model pinned or listed as a
    // default, route there first. Prevents bare-model chat calls from
    // arbitrarily picking secondary and evicting a pinned model elsewhere.
    const pinnedHost = lookupPinnedHost(normalizedModel);
    if (pinnedHost) {
        return pinnedHost;
    }

    if (isEmbeddingModelName(normalizedModel)) {
        const embeddingHost = DEFAULT_TASK_MODELS.embeddings.host;
        return HOSTS[embeddingHost] || HOSTS.secondary || HOSTS.tertiary || HOSTS.primary;
    }

    return HOSTS.secondary || HOSTS.tertiary || HOSTS.primary;
}

async function getAdvisoryTargetForModel(model, options = {}) {
    const fallbackUrl = getTargetForModel(model);
    const advisory = await resolveAdvisoryHost({
        model,
        caller: options.caller || 'model-router',
        durationMs: options.durationMs || 30000,
        priority: options.priority || 'normal',
        createSoftClaim: options.createSoftClaim === true,
        claimTtlMs: options.claimTtlMs || 30000,
        fallbackHostUrl: fallbackUrl,
        fallbackReason: 'Static model routing fallback'
    });
    const schedulerBlocked = advisory.source === 'scheduler-blocked'
        || advisory.recommendation?.blockedByBenchmarkClaim === true;

    return {
        model,
        host: schedulerBlocked ? null : advisory.hostId,
        url: schedulerBlocked ? null : (advisory.hostUrl || fallbackUrl),
        source: advisory.source,
        reason: advisory.reason,
        claimId: advisory.claimId,
        claimExpiresAt: advisory.claimExpiresAt,
        recommendation: advisory.recommendation
    };
}

function getModelForTask(taskType) {
    refreshHosts();
    const task = TASK_MODELS[taskType] || TASK_MODELS.general_chat;
    if (roleRouting.isRoleRoute(task)) {
        // Synchronous readers see the last resolution; dispatch resolves again.
        const last = roleRouting.peekRoleRoute(roleFields(task));
        return {
            model: last?.ok ? last.model : null,
            host: last?.ok ? last.host : null,
            url: last?.ok ? last.url : null,
            ...roleFields(task)
        };
    }
    return {
        model: task.model,
        host: task.host,
        url: HOSTS[task.host]
    };
}

async function resolvePreferredTaskEntry(taskType, options = {}) {
    refreshHosts();
    const configured = TASK_MODELS[taskType] || TASK_MODELS.general_chat;

    if (roleRouting.isRoleRoute(configured)) {
        const recommendation = roleRouting.roleRecommendation(await resolveRoleEntry(configured));
        return {
            model: recommendation.model,
            host: recommendation.host,
            url: recommendation.url,
            readiness: null,
            fallbackApplied: false,
            topology: recommendation.topology,
            ...(recommendation.refusal && { refusal: recommendation.refusal })
        };
    }

    if (staysOnConfiguredHost(taskType, configured.host)) {
        return {
            model: configured.model,
            host: configured.host,
            url: HOSTS[configured.host],
            readiness: null,
            fallbackApplied: false
        };
    }

    const candidates = [];
    const seen = new Set();

    function pushCandidate(model, hostKey, reason) {
        if (!model || !hostKey || !HOSTS[hostKey]) return;
        const key = `${String(model).toLowerCase()}::${hostKey}`;
        if (seen.has(key)) return;
        seen.add(key);
        candidates.push({ model, host: hostKey, reason });
    }

    pushCandidate(configured.model, configured.host, 'configured');
    Object.keys(HOSTS).filter(sameResidencyAs(configured.host)).forEach((hostKey) => {
        pushCandidate(configured.model, hostKey, hostKey === configured.host ? 'configured' : 'same_model_other_host');
    });

    const evaluated = await Promise.all(candidates.map(async (candidate) => {
        const readinessState = await getModelReadiness(candidate.model, HOSTS[candidate.host]);
        return {
            ...candidate,
            readiness: readinessState.readiness
        };
    }));

    const readyCandidates = evaluated
        .filter((candidate) => candidate.readiness?.isReady === true)
        .sort((left, right) => {
            const readinessOrder = compareReadiness(left.readiness, right.readiness);
            if (readinessOrder !== 0) return readinessOrder;
            if (left.reason !== right.reason) {
                return left.reason === 'configured' ? -1 : 1;
            }
            return 0;
        });

    if (readyCandidates.length === 0) {
        return {
            model: configured.model,
            host: configured.host,
            url: HOSTS[configured.host],
            readiness: null,
            fallbackApplied: false
        };
    }

    let selected = readyCandidates[0];

    const fallbackApplied = selected.host !== configured.host;

    if (fallbackApplied) {
        logger.info('[ModelRouterConfig] preferring profiled host for task model', {
            taskType,
            model: configured.model,
            fromHost: configured.host,
            toHost: selected.host,
            stage: selected.readiness?.stage || 'available'
        });
    }

    return {
        model: selected.model,
        host: selected.host,
        url: HOSTS[selected.host],
        readiness: selected.readiness,
        fallbackApplied
    };
}

// A configured fallback ladder may replace an unavailable primary (#135).
async function getAdvisoryModelForTask(taskType, options = {}) {
    const primary = await resolveTaskAdvisory(taskType, options);
    // A role route never degrades to another host or model (#360).
    if (primary?.topology) return primary;
    return require('./routing/taskFallbackLadder').applyTaskFallbackLadder(taskType, primary);
}

async function resolveTaskAdvisory(taskType, options = {}) {
    refreshHosts();
    const configured = TASK_MODELS[taskType] || TASK_MODELS.general_chat;
    // The role fixes the endpoint; only the active mode changes it.
    if (roleRouting.isRoleRoute(configured)) {
        return roleRouting.roleRecommendation(await resolveRoleEntry(configured));
    }
    const task = await resolvePreferredTaskEntry(taskType);

    if (staysOnConfiguredHost(taskType, task.host)) {
        return {
            model: task.model,
            host: task.host,
            url: HOSTS[task.host],
            source: 'configured_host',
            reason: 'Task stays on its configured host (fixed lane or CPU-resident host).',
            claimId: null,
            claimExpiresAt: null,
            recommendation: null,
            readiness: task.readiness || null
        };
    }

    const advisory = await resolveAdvisoryHost({
        model: task.model,
        caller: options.caller || 'model-router',
        durationMs: options.durationMs || 30000,
        priority: options.priority || 'normal',
        createSoftClaim: options.createSoftClaim === true,
        claimTtlMs: options.claimTtlMs || 30000,
        fallbackHostId: task.host,
        fallbackHostUrl: HOSTS[task.host],
        fallbackReason: 'Static task routing fallback'
    });
    const schedulerBlocked = advisory.source === 'scheduler-blocked'
        || advisory.recommendation?.blockedByBenchmarkClaim === true;

    return {
        model: task.model,
        host: schedulerBlocked ? null : (advisory.hostId || task.host),
        url: schedulerBlocked ? null : (advisory.hostUrl || HOSTS[task.host]),
        source: advisory.source,
        reason: advisory.reason,
        claimId: advisory.claimId,
        claimExpiresAt: advisory.claimExpiresAt,
        recommendation: advisory.recommendation,
        readiness: task.readiness || null
    };
}

module.exports = {
    HOSTS,
    PRODUCT_DEFAULT_MODEL,
    PRODUCT_MASTER_BRAIN_MODEL,
    refreshHosts,
    DEFAULT_TASK_MODELS,
    CLASSIFIABLE_TASKS,
    DIRECT_INVOKE_TASKS,
    isClassifiableTask,
    isDirectInvokeTask,
    TASK_MODELS,
    TASK_TYPE_METADATA,
    ROUTING_EXPLAINER_STEPS,
    CLASSIFICATION_MODEL,
    CLASSIFICATION_HOST,
    CLASSIFICATION_PROMPT,
    resolveClassificationConfig,
    getDefaultTaskModels,
    getTaskModelOverrides,
    getEffectiveTaskModels,
    getRoutingConfigVersion,
    getEquivalentClassifiableTarget,
    getTaskModelConfigState,
    ensureTaskModelOverridesLoaded,
    saveTaskModelOverride,
    resetTaskModelOverride,
    applyTaskModelChanges,
    resetAllTaskModelOverrides,
    buildRouterConfigPayload,
    getTargetForModel,
    getAdvisoryTargetForModel,
    getModelForTask,
    getAdvisoryModelForTask,
    resolvePreferredTaskEntry,
    // pin-cache surface for tests and diagnostics
    refreshPinCache,
    refreshPinCacheNow,
    stopPinCacheRefresh,
    lookupPinnedHost,
    getHostPinFollowers,
    resolvePrincipalTopology,
    _setPinCacheForTests: (entries) => {
        _pinCache = new Map(Object.entries(entries || {}).map(([k, v]) => [k.toLowerCase(), v]));
    }
};
