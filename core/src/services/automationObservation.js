'use strict';

const { createCronCalendar } = require('./backupSchedulerState');

const SOURCE_MS = 120000;

// Native supervision uses ISO offsets and microseconds. Reject ambiguous local
// times and calendar overflows before converting to the scene's UTC timestamps.
function instant(value) {
  const parts = typeof value === 'string' && /^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)$/.exec(value);
  if (!parts) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(parts[1]).toISOString().slice(0, 10) === parts[1] ? ms : null;
}
const iso = ms => ms === null ? null : new Date(ms).toISOString();

function sourceTime(source, generated) {
  const at = instant(source?.observedAt);
  return source?.available === true && !source.stale && at !== null && at <= generated && generated - at < SOURCE_MS ? at : null;
}

function cadence(job, generated) {
  const schedule = job.schedule || {};
  let seconds = job.cadenceSeconds;
  if (seconds == null) {
    if (schedule.type === 'weekly') seconds = 604800;
    if (['daily', 'weekdays'].includes(schedule.type)) seconds = 86400;
    if (['interval', 'cron'].includes(schedule.type) && Number.isFinite(schedule.minutes)) seconds = schedule.minutes * 60;
    if (schedule.type === 'cron' && seconds == null && schedule.cron) {
      try {
        seconds = createCronCalendar(schedule.cron, schedule.timezone || 'UTC').normalEveryMs(new Date(generated)) / 1000;
      } catch { return null; }
    }
  }
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : null;
}

function execution(job, observedAt) {
  const unknown = { observed: false, lastRunAt: null, lastResult: 'unknown' };
  const run = Object.hasOwn(job, 'lastScheduledRun') ? job.lastScheduledRun : job.lastRun;
  if (observedAt === null || job.observed === false || job.declared || !run || run.metrics?.manualPreview || run.metrics?.simulationOnly
    || (run.jobId && run.jobId !== job.id && run.jobId !== job.nativeId)) return unknown;
  const state = run.state ?? run.result;
  if (state === 'missed') return { ...unknown, lastResult: 'missed' };
  // An uncertain outcome stays fenced until an operator reconciles it. It
  // confirms no start, but it must not read like a job never observed.
  if (state === 'unknown' && job.owner === 'operations') return { ...unknown, lastResult: 'fenced' };
  const start = instant(run.startedAt ?? run.at);
  const finish = instant(run.finishedAt);
  if (start === null || start > observedAt
    || (run.finishedAt != null && (finish === null || finish < start || finish > observedAt))) return unknown;
  let lastResult = 'unknown';
  if (['success', 'completed'].includes(state)) lastResult = 'success';
  else if (['failure', 'failed'].includes(state)) lastResult = 'failure';
  // The supervisor marks a dispatch running before the remote host accepts it.
  else if (state !== 'running' || job.owner === 'operations') return unknown;
  return { observed: true, lastRunAt: iso(start), lastResult };
}

function observation(job, source, generated) {
  const at = sourceTime(source, generated);
  const next = instant(job.nextRunAt);
  const { observed, lastRunAt, lastResult } = execution(job, at);
  return {
    cadenceSeconds: cadence(job, generated),
    lastRun: { startedAt: lastRunAt, result: lastResult },
    nextRunAt: job.enabled && at !== null && next !== null && next >= generated ? iso(next) : null,
    observed, observedAt: iso(instant(source.observedAt)), stale: at === null
  };
}

module.exports = { instant, iso, observation, sourceTime, SOURCE_MS };
