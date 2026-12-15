'use strict';

// An expectation is a precondition, never a route selector or an authority.
// Keep this guard specific to the new, direct-invoke background lookup lane.
const TASK = 'subagent_background_lookup';
const VERSION = 1;
const HEADER = 'X-AgentX-Background-Lookup-Guard';
const FIELD = 'backgroundLookupExpectation';
const own = (value, key) => Object.prototype.hasOwnProperty.call(value || {}, key);
const plain = value => value !== null && typeof value === 'object'
  && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

function isBackgroundLookup(body) {
  return typeof body?.taskType === 'string' && body.taskType.trim() === TASK;
}

function origin(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      && url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

function reject(status, code, message) {
  return { status, code, message };
}

function validateRequest(body) {
  if (!isBackgroundLookup(body)) {
    return own(body, FIELD) ? reject(400, 'BACKGROUND_LOOKUP_WRONG_TASK', 'A lookup expectation is valid only for the background lookup task.') : null;
  }
  const e = body[FIELD];
  if (!plain(e) || Object.keys(e).length !== 5
      || !['version', 'hostKey', 'hostUrl', 'model', 'contextSize'].every(key => own(e, key))
      || e.version !== VERSION || typeof e.hostKey !== 'string'
      || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(e.hostKey)
      || !origin(e.hostUrl) || typeof e.model !== 'string' || !e.model.trim()
      || e.model !== e.model.trim() || e.model.length > 300
      || !Number.isSafeInteger(e.contextSize) || e.contextSize < 1) {
    return reject(400, 'BACKGROUND_LOOKUP_EXPECTATION_REQUIRED', 'Supply the versioned expected host, model and pinned context.');
  }
  // Disallow bypass through native execution, explicit routing or caller-owned
  // context. In particular, the execution-source wrapper must not run first.
  if (['execution', 'model', 'host', 'tools', 'messages', 'system', 'thinkingMode', 'thinking_mode'].some(key => own(body, key))
      || (own(body, 'think') && body.think !== false) || body.stream === true || body.allowCrossModelFallback === true
      || (plain(body.options) && Object.keys(body.options).some(key => !['temperature', 'num_predict'].includes(key)))
      || own(body, 'keep_alive') || own(body, 'keepAlive')) {
    return reject(400, 'BACKGROUND_LOOKUP_OVERRIDE_FORBIDDEN', 'Background lookup requires a non-streamed, tool-free, task-only inference with no runtime overrides.');
  }
  if (!plain(body.options) || !Number.isSafeInteger(body.options.num_predict)
      || body.options.num_predict < 1 || body.options.num_predict > 256
      || (own(body.options, 'temperature') && (!Number.isFinite(body.options.temperature)
        || body.options.temperature < 0 || body.options.temperature > 1))
      || typeof body.prompt !== 'string' || !body.prompt.trim()
      || Buffer.byteLength(body.prompt, 'utf8') > 8192) {
    return reject(400, 'BACKGROUND_LOOKUP_BUDGET_REQUIRED', 'Background lookup requires a bounded text prompt and a 1–256 token output budget.');
  }
  return null;
}

function checkTarget(body, { model, target, routedHostKey, routingSource, taskFallback, roleTarget, lane }) {
  if (!isBackgroundLookup(body)) return null;
  const e = body[FIELD];
  if (!e || !lane?.route || !lane?.admit || routingSource !== 'configured_host' || taskFallback || roleTarget
      || model !== e.model || routedHostKey !== e.hostKey || !origin(target)
      || origin(target) !== origin(e.hostUrl)) {
    return reject(409, 'BACKGROUND_LOOKUP_ROUTE_MISMATCH', 'The selected fixed route differs from the expected host or model; no inference was dispatched.');
  }
  return null;
}

function checkRuntime(body, { options, numCtxSource, inferenceContract }) {
  if (!isBackgroundLookup(body)) return null;
  const e = body[FIELD];
  const budget = inferenceContract?.contextBudget;
  if (!e || numCtxSource !== 'host_preference_pin' || options?.num_ctx !== e.contextSize
      || budget?.windowTokens !== e.contextSize || budget?.input?.fits !== true
      || budget.input.validatedFits === false || budget.transformations?.truncation?.applied !== false
      || budget.transformations?.condensation?.applied !== false
      || budget.transformations?.upstreamTruncationRisk !== false
      || options?.num_predict !== body.options.num_predict || budget.output?.reservedTokens !== options.num_predict) {
    return reject(409, 'BACKGROUND_LOOKUP_CONTEXT_MISMATCH', 'The pinned context or bounded output does not satisfy the lookup expectation; no inference was dispatched.');
  }
  return null;
}

function errorPayload(error) {
  return { status: 'error', code: error.code, message: error.message };
}

module.exports = { TASK, VERSION, HEADER, FIELD, isBackgroundLookup, validateRequest, checkTarget, checkRuntime, errorPayload };
