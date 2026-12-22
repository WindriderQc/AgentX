'use strict';

const { createHash } = require('node:crypto');
const policy = require('./pipelineCodingAutonomyPolicy');

const exact = (value, keys) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const identifier = value => typeof value === 'string' && /^[\w.-]{1,128}$/.test(value);
function parse(text) {
  try { return JSON.parse(text); }
  catch { throw policy.fail('Malformed Codex review evidence', 'CODING_CODEX_REVIEW_INVALID', 400); }
}

function decision(text, scope) {
  if (typeof text !== 'string' || text.length > 18000)
    throw policy.fail('A complete bounded Codex review is required');
  const review = parse(text);
  if (!exact(review, ['verdict', 'findings']) || !['approve', 'needs_human', 'request_changes'].includes(review.verdict)
    || !Array.isArray(review.findings) || (review.verdict === 'request_changes'
      ? !review.findings.length || review.findings.length > 5 : review.findings.length !== 0))
    throw policy.fail('Codex must provide a structured verdict with findings only for requested changes');
  for (const finding of review.findings) {
    if (!exact(finding, ['path', 'line', 'comment']) || !scope.includes(finding.path)
      || !Number.isSafeInteger(finding.line) || finding.line < 1
      || typeof finding.comment !== 'string' || !finding.comment.trim() || finding.comment.length > 500
      || /[\x00-\x08\x0b-\x1f\x7f]/.test(finding.comment))
      throw policy.fail('Codex findings must name a reviewed path, positive line and bounded comment');
  }
  return review;
}

// The operator CLI hashes the file bytes, including the final newline. A
// parsed and re-serialized receipt is not evidence of the same queue release.
async function evidence(task, requestId, raw, receiptSha256, UUID) {
  const job = await require('./heavyWorkQueueService').get(requestId);
  const release = job.releaseReceipt;
  if (job.id !== requestId || job.state !== 'completed' || job.kind !== 'diagnostic'
    || job.executor?.mode !== 'operator' || job.source?.type !== 'coding' || job.source.taskId !== task.pipelineId
    || !UUID.test(job.dispatchId) || release?.authority !== 'operator-attestation' || release.operationId !== job.dispatchId
    || release.state !== 'completed' || release.confirmation !== 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED'
    || release.receiptRef !== job.executor.receiptRef || release.receiptSha256 !== receiptSha256)
    throw policy.fail('The review needs its exact completed diagnostic and operator release receipt');
  const manifest = parse(job.source.ref);
  const pr = task.codingAutonomy.pr;
  if (!exact(manifest, ['schema', 'format', 'repository', 'pullRequest', 'head', 'chat'])
    || manifest.schema !== 'agentx.codex-review/v1' || manifest.format !== 'pipeline-v1'
    || typeof manifest.chat !== 'string' || !manifest.chat.trim()
    || manifest.repository !== pr.repository || manifest.pullRequest !== pr.number || manifest.head !== pr.head)
    throw policy.fail('The review campaign differs from the published PR and commit');
  const receipt = parse(raw);
  const result = receipt?.evidence;
  if (receipt?.contract !== 'agentx.operator-heavy-work/v1' || receipt.queueRequestId !== requestId
    || receipt.dispatchId !== job.dispatchId || receipt.receiptRef !== release.receiptRef || receipt.actor !== release.actor
    || receipt.state !== 'completed' || receipt.runtimeReleased !== true || result?.requestId !== requestId
    || result.head !== pr.head || result.pullRequest !== pr.number || result.state !== 'completed'
    || !identifier(result.threadId) || !identifier(result.turnId))
    throw policy.fail('The submitted receipt does not verify a completed Codex turn on this PR commit');
  const { verdict, findings } = decision(result.review, task.automation.scope);
  const summary = { requestId, dispatchId: job.dispatchId, receiptSha256, threadId: result.threadId, turnId: result.turnId,
    head: pr.head, pullRequest: pr.number, codingRequestId: task.codingAutonomy.runs.at(-1).requestId,
    verdict, findingCount: findings.length, at: new Date().toISOString() };
  return { summary, findings };
}

async function verify(task, input, { control, campaign, settings, UUID }) {
  if (!exact(input, ['confirm', 'requestId', 'receipt']) || input.confirm !== true
    || typeof input.requestId !== 'string' || !UUID.test(input.requestId) || typeof input.receipt !== 'string'
    || !input.receipt || Buffer.byteLength(input.receipt) > 65536)
    throw policy.fail('Confirm the review request and supply its original operator receipt', 'CODING_CODEX_REVIEW_INVALID', 400);
  const { requestId, receipt } = input;
  const receiptSha256 = createHash('sha256').update(receipt).digest('hex');
  const state = task.codingAutonomy;
  const reviews = state?.codexReviews || [];
  // A lost reply may be retried even after the next worker has started.
  const prior = reviews.find(review => review.requestId === requestId);
  if (prior?.receiptSha256 === receiptSha256) return null;
  const pr = state?.pr;
  const run = state?.runs.at(-1);
  if (!pr || !/^[\w.-]+\/[\w.-]+$/.test(pr.repository) || !Number.isSafeInteger(pr.number) || pr.number < 1 || pr.branch !== 'agentx/coding-task-' + task.pipelineId
    || pr.base !== 'main' || !/^[a-f0-9]{40}$/.test(pr.head)
    || state.authorized !== true || state.state !== 'ready_for_review' || task.status !== 'review'
    || task.automationLease || task.codingCapacity || !control || state.delivery?.merged || state.delivery?.state === 'closed'
    || run?.harness !== 'hermes' || !run.executorId || !run.finishedAt || run.result !== 'review' || run.head !== pr.head
    || run.pendingInferences?.length || state.basis !== policy.basis(task))
    throw policy.fail('The review must match the authorized, released Hermes publication awaiting human review');
  policy.assertTask(task);
  if (prior || reviews.length >= 10 || reviews.some(review => review.head === pr.head || review.receiptSha256 === receiptSha256))
    throw policy.fail('This request or commit already has a Codex verdict');
  const { summary, findings } = await evidence(task, requestId, receipt, receiptSha256, UUID);
  if (reviews.some(review => review.threadId === summary.threadId && review.turnId === summary.turnId))
    throw policy.fail('This Codex turn already supplied a verdict');
  if (findings.length && (task.automationAttemptCount >= task.automation.budgets.maxAttempts
    || policy.remaining(task).maxResumes < 1 || policy.exhausted(task)))
    throw policy.fail('The original coding budget cannot admit another correction');

  let observed;
  try {
    observed = await control.observe({ pipelineId: task.pipelineId, requestId: run.requestId, executorId: run.executorId, pr });
  } catch { throw policy.fail('Cannot verify the current PR for this Codex verdict'); }
  if (observed?.number !== pr.number || observed.state !== 'open' || observed.merged !== false
    || policy.verdict(observed, pr) !== 'success')
    throw policy.fail('Codex needs a fresh open PR with green checks on the same commit');
  if (!(await settings()).enabled) throw policy.fail('Coding autonomy is paused');
  const original = await campaign(task);
  if (original.id !== state.queueRequestId || original.source.taskId !== task.pipelineId)
    throw policy.fail('The active coding campaign is not linked to this task');

  const next = { ...state, codexReviews: [...reviews, summary] };
  if (findings.length) {
    // Findings are untrusted data for the bounded worker manifest, never commands.
    const text = findings.map(({ path, line, comment }) => path + ':' + line + ' — ' + comment).join('\n');
    if (text.length > 4000) throw policy.fail('Codex feedback exceeds the correction limit');
    Object.assign(next, { state: 'correction', reason: null,
      correction: { kind: 'codex_review', head: pr.head, text, by: 'codex' } });
  }
  return next;
}

module.exports = { verify };
