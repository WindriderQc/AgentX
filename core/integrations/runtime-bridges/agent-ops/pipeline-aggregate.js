'use strict';

// Core samples a bounded page and a separate all-record status aggregation.
// Only accept totals for this exact unfiltered read. Never infer a total
// from a truncated list or claim complete priority coverage from counts.
function pipelineAggregate({ summary, evidence, count, tasks }, statuses) {
  const { scope, rows, observedAt } = evidence || {};
  const counts = summary?.byStatus;
  if (evidence?.authority !== 'core.pipeline' || evidence.source?.store !== 'mongodb'
      || scope?.taskScope !== 'all' || scope.includesDone !== true
      || scope.timeWindow?.kind !== 'all_time' || scope.timeWindow.from !== null
      || scope.timeWindow.to != null && scope.timeWindow.to !== observedAt
      || !scope.filters || typeof scope.filters !== 'object' || Array.isArray(scope.filters) || Object.keys(scope.filters).length
      || !Array.isArray(scope.statuses) || scope.statuses.length !== statuses.length
      || !statuses.every(s => scope.statuses.includes(s))
      || typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt))
      || !counts || Object.keys(counts).length !== statuses.length
      || !statuses.every(s => Number.isSafeInteger(counts[s]) && counts[s] >= 0)) return null;

  const total = statuses.reduce((sum, status) => sum + counts[status], 0);
  if (!Number.isSafeInteger(total) || summary.matchedCount !== total
      || summary.doneCount !== counts.done || summary.openCount !== total - counts.done
      || rows?.returnedCount !== count || rows.matchedCount !== total
      || rows.truncated !== (count < total) || count > total) return null;

  // Counts and rows are sampled separately. Reject a raced update that
  // makes even the visible subset larger than the advertised population.
  const remaining = { ...counts };
  for (const task of tasks) {
    if (!statuses.includes(task?.status) || --remaining[task.status] < 0) return null;
  }
  return { counts: { ...counts }, complete: true, basis: 'Core all-status aggregation',
    rowsComplete: !rows.truncated, observedAt: new Date(observedAt).toISOString(), issueCode: null };
}

module.exports = { pipelineAggregate };
