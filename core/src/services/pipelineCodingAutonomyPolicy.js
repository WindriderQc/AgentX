'use strict';
const crypto = require('node:crypto');
const workerScope = require('../helpers/workerTaskScope');
const { normalizePipelineAutomationIntent } = require('../../../shared/pipelineAutomationContract');
const DEFAULT_LIMITS = Object.freeze({ maxResumes: 2, workSeconds: 14400, testSeconds: 4800,
  modelSeconds: 5400, modelCalls: 128, ciSeconds: 3600, noProgressSeconds: 2700 });
const CHECKS = ['tests (core)', 'tests (benchmark)', 'tests (rag)', 'tests (data)', 'compose'];
const fail = (message, code = 'CODING_AUTONOMY_CONFLICT', statusCode = 409) =>
  Object.assign(new Error(message), { code, statusCode, status: statusCode });
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const basis = task => digest([task.title, task.spec, task.service, task.automation?.fingerprint]);
function limits(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || Object.keys(raw).some(k => k !== 'reviewResumes' && !Object.hasOwn(DEFAULT_LIMITS, k)))
    throw fail('Unsupported coding budget', 'CODING_AUTONOMY_INVALID', 400);
  const value = { ...DEFAULT_LIMITS, ...raw };
  for (const [key, item] of Object.entries(value)) {
    const minimum = ['maxResumes', 'reviewResumes'].includes(key) ? 0 : key === 'workSeconds' ? 10 : 1;
    const maximum = key === 'reviewResumes' ? 2 : DEFAULT_LIMITS[key];
    if (!Number.isSafeInteger(item) || item < minimum || item > maximum)
      throw fail(`Invalid ${key}`, 'CODING_AUTONOMY_INVALID', 400);
  }
  return value;
}
function assertTask(task) {
  if (!task || task.service !== 'agentx-coding' || !workerScope.contains(task) || task.profileId || task.origin === 'family')
    throw fail('Only explicitly routed engineering tasks can be authorized', 'CODING_AUTONOMY_PRIVATE');
  require('./taskIntakePolicy').assertAccepted(task);
  const automation = normalizePipelineAutomationIntent(task.automation);
  if (automation.mode !== 'review_only' || task.risk !== 'low' || !['public', 'internal'].includes(automation.dataClassification))
    throw fail('A reviewed low-risk public/internal automation scope is required', 'CODING_AUTONOMY_SCOPE');
  if (automation.budgets.maxDurationMs < 10000)
    throw fail('The reviewed duration must support a native lease of at least 10000 ms', 'CODING_AUTONOMY_SCOPE');
  return automation;
}
function nativeModelMs(run, now = Date.now()) {
  if (run.recovery?.authority === 'operator-reconciliation' && Number.isFinite(Date.parse(run.recovery.resolvedAt)))
    now = Math.min(now, Date.parse(run.recovery.resolvedAt));
  const intervals = (run.modelReceipts || []).map(item => [Date.parse(item.startedAt),
    item.finishedAt ? Date.parse(item.finishedAt) : now]).filter(([start, end]) =>
    Number.isFinite(start) && Number.isFinite(end) && end >= start).sort((a, b) => a[0] - b[0]);
  let duration = 0, lastEnd = 0;
  for (const [start, end] of intervals) {
    duration += Math.max(0, end - Math.max(start, lastEnd)); lastEnd = Math.max(lastEnd, end);
  }
  return duration;
}
function usage(run, reported = {}) {
  reported ||= {};
  return { ...reported, modelCalls: Math.max(reported.modelCalls || 0, (run.modelReceipts || []).length),
    modelSeconds: Math.max(reported.modelSeconds || 0, Math.ceil(nativeModelMs(run) / 1000)) };
}
function spent(state) {
  const closed = (state.runs || []).filter(run => run.finishedAt).map(run => usage(run, run.usage));
  return { ...state.spent, ...Object.fromEntries(['modelCalls', 'modelSeconds'].map(key => [key,
    Math.max(state.spent?.[key] || 0, closed.reduce((total, item) => total + item[key], 0))])) };
}
function totalLimits(state) {
  const value = { ...state.limits };
  for (const grant of state.budgetGrants || []) for (const [key, amount] of Object.entries(grant.budget))
    value[key] += amount;
  // A continuation replaces the total ceiling, retaining any unspent reserve.
  if (state.resumeCeiling !== undefined) value.maxResumes = state.resumeCeiling;
  else if (value.reviewResumes) value.maxResumes += value.reviewResumes;
  return value;
}
function remaining(task) {
  const state = task.codingAutonomy;
  const consumed = spent(state);
  // Debit on durable selection, never on receipt submission or launch replay.
  consumed.reviewResumes = (state.runs || []).filter(run => run.reservedReviewRequestId).length;
  return Object.fromEntries(Object.entries(totalLimits(state)).map(([key, value]) => [key,
    key === 'maxResumes' ? Math.max(0, value - Math.max(0, state.runs.length - 1)) : Math.max(0, value - (consumed[key] || 0))]));
}
function reviewBudget(task, rem = remaining(task)) {
  const reserved = task.codingAutonomy.limits.reviewResumes || 0;
  const remainingReview = rem.reviewResumes || 0;
  return { reserved, remaining: remainingReview, regularRemaining: Math.max(0, rem.maxResumes - remainingReview) };
}
function correctionBudget(task) {
  const state = task.codingAutonomy;
  const rem = remaining(task);
  if (!rem.maxResumes || task.automationAttemptCount >= task.automation.budgets.maxAttempts) return { reason: 'resume_limit' };
  const { remaining: review, regularRemaining } = reviewBudget(task, rem);
  if (state.correction?.kind === 'codex_review') {
    const parent = state.runs.at(-1);
    const verdict = state.codexReviews?.at(-1);
    if (state.correction.by !== 'codex' || !state.pr || state.correction.head !== state.pr.head
      || !parent?.finishedAt || parent.harness !== 'hermes' || !parent.executorId || parent.result !== 'review'
      || parent.head !== state.pr.head || verdict?.verdict !== 'request_changes' || !verdict.requestId
      || verdict.codingRequestId !== parent.requestId || verdict.head !== state.pr.head
      || verdict.pullRequest !== state.pr.number || state.runs.some(run => run.reservedReviewRequestId === verdict.requestId))
      return { reason: 'codex_review_changed' };
    if (review) return { reservedReviewRequestId: verdict.requestId };
  }
  return regularRemaining ? {} : { reason: 'resume_limit' };
}
function exhausted(task) {
  const rem = remaining(task);
  return ['workSeconds', 'testSeconds', 'modelSeconds', 'modelCalls', 'ciSeconds'].find(k => rem[k] <= 0) || null;
}
function compare(a, b, now = Date.now()) {
  // Aging eventually outranks every newly authorized priority. Stable ID breaks ties.
  const rank = t => (t.priority || 3) - Math.floor((now - Date.parse(t.codingAutonomy.authorizedAt)) / 21600000);
  return rank(a) - rank(b) || a.codingAutonomy.authorizedAt.localeCompare(b.codingAutonomy.authorizedAt)
    || a.pipelineId.localeCompare(b.pipelineId);
}
function verdict(observation, expected) {
  if (observation.head !== expected.head) return 'stale';
  if (observation.state !== 'open') return 'closed';
  if (observation.mergeable === 'conflict') return 'conflict';
  if (observation.mergeable !== 'clean') return 'pending';
  const checks = observation.checks || [];
  if (CHECKS.some(name => !checks.some(c => c.name === name && c.head === expected.head))) return 'pending';
  const current = checks.filter(c => CHECKS.includes(c.name) && c.head === expected.head);
  if (current.some(c => ['failure', 'cancelled', 'timeout'].includes(c.state))) return 'failure';
  return current.every(c => c.state === 'success') ? 'success' : 'pending';
}
module.exports = { DEFAULT_LIMITS, CHECKS, fail, digest, basis, limits, totalLimits, assertTask, nativeModelMs, usage, spent, remaining, reviewBudget, correctionBudget, exhausted, compare, verdict };
