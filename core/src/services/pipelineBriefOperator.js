'use strict';
const Task = require('../../models/PipelineTask');
const Alert = require('../../models/Alert');
const queue = require('./heavyWorkQueueService');
const { executionWindowOpen } = require('./heavyWorkQueueWindow');
const { planView } = require('./pipelineTaskPlans');
const { stateOf } = require('./taskIntakePolicy');
const { digest } = require('./pipelineCodingAutonomyPolicy');
const { load, current, change, SOURCE, LIMITS, fail } = require('./pipelineBrief');
const service = require('./pipelineCodingAutonomyService');
const path = 'codingBrief.approval';

// Discover no text or private consultation results. Always expose campaigns
// needing reconciliation, even after an operator window closes.
async function discover() {
  const now = new Date().toISOString();
  const rows = await Task.find({ source: SOURCE, [path + '.approvalId']: { $exists: true },
    [path + '.finishedAt']: null, $or: [
      { [path + '.queueRequestId']: { $exists: true } },
      { [path + '.cancelledAt']: null, [path + '.notBefore']: { $lte: now }, [path + '.expiresAt']: { $gt: now } }
    ] }).select('pipelineId codingBrief.approval').sort({ [path + '.notBefore']: 1 }).lean();
  return { jobs: rows.map(({ pipelineId, codingBrief }) => {
    const { approvalId, executorId, notBefore, expiresAt, minutes, queueRequestId = null } = codingBrief.approval;
    return { pipelineId, approvalId, executorId, notBefore, expiresAt, minutes, queueRequestId };
  }) };
}
function identity(task, input) {
  const a = task.codingBrief?.approval;
  if (!a || a.approvalId !== input.approvalId || typeof input.queueRequestId !== 'string'
    || !service.UUID.test(input.queueRequestId) || (a.queueRequestId && a.queueRequestId !== input.queueRequestId))
    throw fail('Unknown approval or a different campaign.');
  return a;
}
function stale(task, approval) {
  return approval.cancelledAt || !current(task) || task.codingBrief.fingerprint !== approval.planFingerprint
    || planView(task).state !== 'approved' || task.intake?.revision !== approval.intakeRevision || stateOf(task) !== 'accepted'
    || task.status !== 'queued' || task.risk !== 'low' || task.assignee || task.automationAttemptCount || task.automationLease
    || task.codingCapacity || task.codingAutonomy || task.codingBrief.executorId !== approval.executorId
    || digest(approval.limits) !== digest(LIMITS);
}
async function authorize(id, input) {
  const task = await load(id);
  const a = identity(task, input);
  const { dispatchId, queueRequestId } = input;
  const reply = (authorized, reason) => ({ pipelineId: id, queueRequestId, authorized, ...(reason && { reason }) });
  if (!service.UUID.test(dispatchId) || (a.dispatchId && a.dispatchId !== dispatchId)) throw fail('Wrong queue dispatch.');
  if (a.queueRequestId) {
    if (a.refused) return reply(false, a.refused);
    if (task.codingAutonomy?.queueRequestId !== queueRequestId) throw fail('Reconcile original authorization.');
    return reply(true);
  }
  const job = await queue.get(queueRequestId);
  if (job.key !== 'brief-' + a.approvalId || job.dispatchId !== dispatchId || job.id !== queueRequestId
    || job.source?.taskId !== id || job.source.type !== 'coding' || !job.source.ref || job.executor?.mode !== 'operator'
    || job.kind !== 'other' || job.notBefore !== a.notBefore || job.startBefore !== a.expiresAt
    || job.estimatedMinutes !== a.minutes || !['dispatching', 'running'].includes(job.state)) throw fail('Unmatched queue reservation.');
  const bound = { ...a, queueRequestId, dispatchId };
  if (stale(task, a) || !executionWindowOpen(job)) {
    if (task.codingAutonomy || task.automationLease || task.codingCapacity) throw fail('Reconcile active work.');
    const refused = 'The approval was cancelled, changed or outside its dispatch window.';
    await change(task, { [path]: { ...bound, refused } }, { [path + '.queueRequestId']: null, codingAutonomy: null });
    return reply(false, refused);
  }
  if (!(await service.settings()).enabled) throw fail('Autonomy paused. Resume the same campaign when enabled.');
  const { scope, verificationProfile, qualification } = task.codingBrief.plan;
  await service.authorize(id, { confirm: true, authorized: true, lowRisk: true, expectedRevision: 0,
    executorId: a.executorId, limits: a.limits, shareAcceptanceCriteria: a.shareAcceptanceCriteria,
    queueRequestId, scope, verificationProfile, qualification }, snapshot => {
    if (identity(snapshot, input).queueRequestId || stale(snapshot, snapshot.codingBrief.approval)
      || snapshot.codingBrief.version !== task.codingBrief.version) throw fail('The plan changed during dispatch.');
    return { extra: { [path]: bound }, guard: { [path + '.queueRequestId']: null,
      'codingBrief.version': task.codingBrief.version, planRevision: task.planRevision } };
  });
  return reply(true);
}

async function publish(task, a, passed) {
  const run = task.codingAutonomy;
  const pr = run?.pr;
  const key = 'pipeline-brief:' + a.approvalId;
  const now = new Date();
  const pipelineId = task.pipelineId;
  const message = passed
    ? 'Tests réussis et avis favorable de Codex après ' + run.runs.length + ' essai(s) Hermes. Revue humaine requise. ' + pr.url
    : 'Exécution arrêtée ou non vérifiée. Consulter la carte avant toute reprise.' + (pr?.url ? ' ' + pr.url : '');
  const row = { ruleId: 'pipeline_brief', ruleName: 'Pipeline', status: 'active', fingerprint: key,
    severity: passed ? 'info' : 'warning', title: 'Pipeline ' + pipelineId + (passed ? ' · PR prête' : ' · À vérifier'),
    message, channels: [], firstOccurrence: now, lastOccurrence: now,
    context: { component: 'pipeline', relatedEvents: [a.queueRequestId], additionalData: {
      pipelineId, path: '/pipeline?task=' + pipelineId, queueRequestId: a.queueRequestId, kind: 'coding_result' } } };
  const id = digest(key).slice(0, 24);
  try { await Alert.updateOne({ _id: id }, { $setOnInsert: row }, { upsert: true, writeConcern: { w: 1, j: true } }); }
  catch (error) { if (error.code !== 11000 || !await Alert.exists({ _id: id, fingerprint: key })) throw error; }
  return { id, message: row.title + '\n' + message };
}
async function finish(id, input) {
  const task = await load(id);
  const a = identity(task, input);
  if (!a.queueRequestId) throw fail('This decision has no dispatch.');
  const answer = { pipelineId: id, completed: true };
  if (a.finishedAt) return { ...answer, ...(a.ownerMessage && { ownerMessage: a.ownerMessage }) };
  const job = await queue.get(a.queueRequestId);
  const run = task.codingAutonomy;
  const receipt = job.releaseReceipt;
  if (job.dispatchId !== a.dispatchId || job.id !== a.queueRequestId || !['completed', 'failed'].includes(job.state)
    || receipt?.operationId !== a.dispatchId || receipt.authority !== 'operator-attestation' || receipt.state !== job.state
    || receipt.confirmation !== 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED' || task.automationLease || task.codingCapacity
    || (!a.refused && run?.queueRequestId !== a.queueRequestId)
    || run?.runs?.some(x => !x.finishedAt || x.pendingInferences?.length)) throw fail('Wait for native campaign release.');
  const passed = job.state === 'completed';
  const last = run?.codexReviews?.at(-1);
  if (passed && (a.refused || run?.state !== 'ready_for_review' || !run.pr?.url || last?.verdict !== 'approve'
    || last.head !== run.pr.head || last.codingRequestId !== run.runs.at(-1)?.requestId
    || last.pullRequest !== run.pr.number || run.delivery?.ci !== 'success' || !run.delivery?.headMatches))
    throw fail('Latest publication and review do not agree.');
  const { id: alertId, message } = await publish(task, a, passed);
  if (a.notifyTelegram) answer.ownerMessage = message;
  await change(task, { ...(a.notifyTelegram && { [path + '.ownerMessage']: message }), [path + '.outcome']: passed ? 'ready_for_review' : 'needs_attention',
    [path + '.finishedAt']: new Date().toISOString(), [path + '.alertId']: alertId }, { [path + '.finishedAt']: null });
  return answer;
}
module.exports = { discover, authorize, finish };
