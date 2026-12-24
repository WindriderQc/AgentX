'use strict';

// The station's dock (Nestor VR, V3D-A1): exact counts for the cockpit's own
// engineering scope, the tasks that wait for a human decision with Core's
// next action, the executors and the heavy-work convoys. Observation only.
const Task = require('../../models/PipelineTask');
const workerScope = require('../../src/helpers/workerTaskScope');
const { SUMMARY_FIELDS } = require('../../src/services/pipelineTaskProjectionReadService');
const { loadDependencyStatuses } = require('../../src/services/pipelineTaskService');
const { taskNextAction } = require('../../src/services/pipelineNextAction');

const OPEN = ['queued', 'in_progress', 'review', 'blocked'];
const OPEN_LIMIT = 1000;
const WAITING_LIMIT = 48;
const RECENT_LIMIT = 12;
const CONVOY_LIMIT = 16;
const text = (value, length) => (typeof value === 'string' ? value.slice(0, length) : null);
const instant = value => (value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);

function actionView(next) {
  return { code: next.code, actor: next.actor, attention: next.attention === true, rank: next.rank, tone: next.tone,
    label: text(next.label, 160), detail: text(next.detail, 400), action: text(next.action, 300),
    reference: next.reference, lastEvidenceAt: next.lastEvidenceAt };
}

function taskView(task, next) {
  const attempts = Array.isArray(task.automationAttempts) ? task.automationAttempts : [];
  const latest = attempts.reduce((found, row) => (!found || Number(row.attempt) > Number(found.attempt) ? row : found), null);
  return { pipelineId: task.pipelineId, title: text(task.title, 160), status: task.status, epic: text(task.epic, 80) || '',
    priority: Number.isFinite(task.priority) ? task.priority : null, attempts: task.automationAttemptCount ?? attempts.length,
    startedAt: instant(latest?.acquiredAt), nextAction: actionView(next) };
}

/** The heavy-work convoys: one per group of requests with the same phase, slot, start mode and next action. */
function convoys(list, overview) {
  if (!list) return null;
  const grouped = overview({ summary: list.summary, jobs: list.jobs });
  const live = list.jobs.filter(job => ['dispatching', 'running', 'uncertain'].includes(job.presentation?.phase))
    .slice(0, CONVOY_LIMIT).map(job => ({ id: job.id, title: text(job.title, 120), phase: job.presentation.phase, kind: job.kind }));
  return { observedAt: list.summary.observedAt, summary: list.summary, live,
    convoys: grouped.examples.slice(0, CONVOY_LIMIT).map(row => ({ id: row.id, title: text(row.title, 120), phase: row.phase,
      requestCount: row.requestCount, actor: row.nextAction?.actor || null, code: row.nextAction?.code || null,
      detail: text(row.nextAction?.detail, 300) })) };
}

async function readDock({ services }, { now = () => new Date(), heavyList = async () => null, overview, executors = () => null } = {}) {
  const at = now();
  const scope = { $and: [workerScope(), { service: { $in: services } }] };
  const [groups, open, delivered] = await Promise.all([
    Task.aggregate([{ $match: scope }, { $group: { _id: { status: '$status', epic: { $ifNull: ['$epic', ''] } }, count: { $sum: 1 } } }])
      .option({ maxTimeMS: 3500 }),
    // The spec is read only so Core's next action can check the intake scope; it is never emitted.
    Task.find({ $and: [scope, { status: { $in: OPEN } }] }).select(SUMMARY_FIELDS).sort({ pipelineId: 1 })
      .limit(OPEN_LIMIT + 1).maxTimeMS(3500).lean(),
    Task.aggregate([{ $match: { $and: [scope, { status: 'done' }] } }, { $sort: { updatedAt: -1, pipelineId: -1 } },
      { $limit: RECENT_LIMIT }, { $project: { _id: 0, pipelineId: 1, title: 1, updatedAt: 1 } }]).option({ maxTimeMS: 3500 }),
  ]);
  const counts = Object.fromEntries([...OPEN, 'done'].map(status => [status, 0]));
  const piles = new Map();
  for (const { _id, count } of groups) {
    if (Object.hasOwn(counts, _id.status)) counts[_id.status] += count;
    if (_id.status === 'queued') piles.set(_id.epic || '', (piles.get(_id.epic || '') || 0) + count);
  }
  const rows = open.slice(0, OPEN_LIMIT);
  const dependencyStatuses = await loadDependencyStatuses(rows);
  const viewed = rows.map(task => taskView(task, taskNextAction(task, { now: at, dependencyStatuses })));
  const waitsForHuman = row => row.nextAction.attention && row.nextAction.actor === 'human';
  const waiting = viewed.filter(waitsForHuman)
    .sort((a, b) => a.nextAction.rank - b.nextAction.rank || (a.priority ?? 9) - (b.priority ?? 9) || a.pipelineId.localeCompare(b.pipelineId));
  let heavy = null;
  try { heavy = convoys(await heavyList(), overview); } catch { heavy = null; }
  let registry = null;
  try {
    const read = executors();
    registry = read && { checkedAt: read.checkedAt, executors: read.executors.map(row => ({ id: row.id, label: text(row.label, 40),
      capacity: row.capacity, enabled: row.enabled === true, acceptNewWork: row.acceptNewWork === true })) };
  } catch { registry = null; }
  return {
    observedAt: at.toISOString(), services, counts, hasMore: open.length > OPEN_LIMIT,
    piles: [...piles].map(([epic, count]) => ({ epic, count })).sort((a, b) => b.count - a.count || a.epic.localeCompare(b.epic)),
    waitingCount: waiting.length, waiting: waiting.slice(0, WAITING_LIMIT),
    archived: viewed.filter(row => ['review', 'blocked'].includes(row.status) && !waitsForHuman(row)).length,
    running: viewed.filter(row => row.status === 'in_progress'),
    delivered: { count: counts.done, recent: delivered.map(row => ({ pipelineId: row.pipelineId, title: text(row.title, 160), at: instant(row.updatedAt) })) },
    heavyWork: heavy, executors: registry,
  };
}

module.exports = { readDock };
