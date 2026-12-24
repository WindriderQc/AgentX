'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const household = require('../briefing');
const { projectSnapshot } = require('../../../src/services/operationsJobsService');

const now = new Date('2030-01-01T12:00:00Z');
const id = 'gmail-secretary-health-watchdog';
const receipt = {
  requestId: '00000000-0000-4000-8000-000000000001', jobId: id, state: 'completed',
  finishedAt: '2030-01-01T11:55:00Z', metrics: { verified: true }
};
function operations(job = {}, snapshot = {}) {
  return projectSnapshot({
    contract: 'agentx.operations/v1', revision: 1, observedAt: now.toISOString(),
    supervisor: { lastTickAt: now.toISOString() },
    jobs: [{ id, kind: 'secretary-health', enabled: true, schedule: { type: 'interval', minutes: 15 },
      state: 'completed', lastRun: receipt, lastSuccessAt: receipt.finishedAt, ...job }],
    ...snapshot
  });
}
function watchdogDesk(snapshot, legacyEnabled = false, cron = {}) {
  const ok = { lastRunStatus: 'ok', lastRunAtMs: now.getTime(), schedule: { everyMs: 900000 } };
  const data = [{ ...ok, id: 'triage', name: 'gmail-oldest-backlog-triage', enabled: true }];
  if (legacyEnabled !== null) data.push({ ...ok, id: 'old', name: id, enabled: legacyEnabled });
  return household.dadDesk({}, [], { data, ...cron }, now, {}, {}, {}, {}, null, snapshot);
}

function reportDesk({ legacy = false, enabled = true, deliveryMuted = false, lastScheduledRun = null, heartbeat, unavailable = false } = {}) {
  const ids = ['nestor-personal-morning', 'morning-briefing'];
  const cron = { unavailable, data: ids.map(name => ({ name: 'Display title', nativeName: name, enabled: legacy,
    lastRunAtMs: now.getTime(), lastRunStatus: 'ok' })) };
  const jobs = ids.map((jobId, index) => ({
    id: jobId, kind: 'scheduled-report', enabled, deliveryMuted, state: 'completed',
    schedule: {type: index ? 'weekdays' : 'daily', at: '07:45', timezone: 'UTC'},
    nextRunAt: '2030-01-02T07:45:00Z',
    lastRun: { ...receipt, jobId, trigger: 'manual', metrics: { verified: true, manualPreview: true } },
    lastScheduledRun: lastScheduledRun && { ...receipt, jobId, trigger: 'scheduled', ...lastScheduledRun }
  }));
  const snapshot = operations({}, {jobs, supervisor: {lastTickAt: heartbeat || now.toISOString()}});
  const activation = require('../readiness').householdActivation({cron, operations: snapshot}, now);
  return { ...household.dadDesk({}, [], cron, now, {}, activation, {}, {}, null, snapshot),
    gate: activation.items.find(row => row.id === 'reminder') };
}

test('report handover shows the real owner and never treats a manual preview as an automatic delivery', () => {
  const pending = reportDesk();
  assert.equal(pending.reminder.status, 'pending');
  assert.equal(pending.gate.status, 'waiting');
  assert.equal(pending.reminder.schedule, '07:45 UTC');
  assert.equal(pending.reminder.job.nextRunAt, '2030-01-02T07:45:00.000Z');
  assert.equal(pending.reminder.href, '/automations');
  assert.equal(pending.reminder.job.lastRunAt, null);
  assert.equal(pending.mail.morning.healthy, false);
  const sent = reportDesk({ lastScheduledRun: { metrics: { verified: true, delivered: true } } });
  assert.equal(sent.reminder.status, 'active');
  assert.equal(sent.gate.status, 'ready');
  assert.equal(sent.gate.href, '/automations');
  assert.equal(sent.mail.morning.healthy, true);
  const rollback = reportDesk({ enabled: false, legacy: true });
  assert.equal(rollback.reminder.status, 'active');
  assert.equal(rollback.reminder.href, '/api/openclaw/control-launch/cron');
  assert.equal(reportDesk({ enabled: false }).reminder.status, 'off');
});

test('muted schedules keep historical delivery evidence separate from current reminder consent', () => {
  const muted = { metrics: { verified: true, deliveryMuted: true, delivered: false } };
  const sent = { metrics: { verified: true, delivered: true } };
  for (const lastScheduledRun of [null, muted, sent]) {
    const desk = reportDesk({ deliveryMuted: true, lastScheduledRun });
    assert.equal(desk.reminder.status, 'muted');
    assert.match(desk.reminder.consent, /requires explicit approval/);
    assert.equal(desk.gate.status, 'waiting');
    assert.equal(desk.mail.morning.deliveryMuted, true);
    assert.equal(desk.mail.morning.lastStatus, !lastScheduledRun ? 'unknown' : lastScheduledRun === muted ? 'muted' : 'success');
  }
  assert.equal(reportDesk({ lastScheduledRun: muted }).reminder.status, 'pending');
  assert.equal(reportDesk({ legacy: true, deliveryMuted: true }).reminder.status, 'attention');
  for (const lastScheduledRun of [{ state: 'failed' }, { metrics: { ...muted.metrics, delivered: true } }]) {
    assert.equal(reportDesk({ deliveryMuted: true, lastScheduledRun }).reminder.status, 'attention');
  }
});

test('only the technical briefing accepts an intentionally empty report and conflicting owners are visible', () => {
  const quiet = reportDesk({ lastScheduledRun: { metrics: { verified: true, suppressed: true, delivered: false } } });
  assert.equal(quiet.mail.morning.lastStatus, 'suppressed');
  assert.equal(quiet.mail.morning.healthy, true);
  assert.equal(quiet.reminder.status, 'attention');
  const sent = { metrics: { verified: true, delivered: true } };
  for (const lastScheduledRun of [{ state: 'failed' }, { state: 'unknown' }, { metrics: { delivered: true } },
    { metrics: { verified: true, delivered: true, suppressed: true } }, { ...sent, finishedAt: '2030-01-01T12:40:00Z' }]) {
    const failed = reportDesk({ lastScheduledRun });
    assert.equal(failed.reminder.status, 'attention');
    assert.equal(failed.mail.morning.healthy, false);
  }
  const duplicate = reportDesk({ legacy: true, lastScheduledRun: sent });
  assert.equal(duplicate.gate.status, 'attention');
  assert.equal(duplicate.reminder.job.lastStatus, 'duplicate');
  assert.equal(duplicate.mail.morning.lastStatus, 'duplicate');
  assert.equal(reportDesk({ heartbeat: '2030-01-01T11:55:00Z', lastScheduledRun: sent }).reminder.status, 'unavailable');
  assert.equal(reportDesk({ unavailable: true, lastScheduledRun: sent }).reminder.status, 'active');
  assert.equal(reportDesk({ unavailable: true, legacy: true, lastScheduledRun: sent }).reminder.status, 'attention');
});

const triageId = 'gmail-oldest-backlog-triage';
const memoryId = 'memory-review-shadow';
const financeId = 'comptable-daily-alerts';
function localDesk({ cron = { unavailable: true }, mutate = () => {}, snapshot = {} } = {}) {
  const jobs = [[id, 'secretary-health'], [triageId, 'gmail-triage'], [memoryId, 'memory-review-synthesis'],
    [financeId, 'finance-alert-refresh']].map(([jobId, kind], index) => {
    const job = {
      id: jobId, kind, state: 'completed', enabled: true,
      schedule: index < 2 ? { type: 'interval', minutes: 15 } : { type: 'daily', at: '08:00' },
      lastRun: { ...receipt, jobId, trigger: 'scheduled', metrics: { verified: true, noModelCall: true }, private: 'secret' }
    };
    mutate(job);
    return job;
  });
  return household.dadDesk({}, [], cron, now, {}, {}, {}, {}, null, operations({}, { jobs, ...snapshot }));
}

test('the desk follows scheduled Operations evidence without an OpenClaw inventory', () => {
  for (const cron of [null, {}, { unavailable: true }, { error: 'retired' }]) {
    const desk = localDesk({ cron });
    assert.equal(desk.mail.status, 'ready');
    assert.equal(desk.mail.triage.scheduler, 'agentx-operations');
    assert.equal(desk.mail.watchdog.scheduler, 'agentx-operations');
    assert.equal(desk.finance.alertRefresh.healthy, true);
    assert.equal(desk.memoryReview.provenance.authority, 'agentx-operations');
    assert.equal(desk.memoryReview.provenance.status, 'ready');
    assert.equal(desk.memoryReview.provenance.scope, 'memory-review-synthesis');
    assert.equal(desk.memoryReview.provenance.receiptAvailable, true);
    assert.doesNotMatch(JSON.stringify(desk), /secret"|private"/);
  }
});

test('the Gmail desk distinguishes hourly triage from catch-up while keeping the watchdog independent', () => {
  for (const minutes of [60, 5]) {
    const desk = localDesk({ mutate(job) {
      if (job.id !== triageId) return;
      job.schedule.minutes = minutes;
      job.lastRun.metrics = { verified: true };
      job.lastRun.exitCode = 0;
      job.nextRunAt = new Date(now.getTime() + minutes * 60000).toISOString();
    } });
    assert.equal(desk.mail.status, 'ready');
    assert.equal(desk.mail.triage.scheduler, 'agentx-operations');
    assert.equal(desk.mail.triage.cadenceMinutes, minutes);
    assert.equal(Date.parse(desk.mail.triage.nextRunAt) - now.getTime(), minutes * 60000);
    assert.equal(desk.mail.watchdog.cadenceMinutes, 15);
    assert.match(desk.mail.summary, minutes === 60 ? /tri toutes les heures/ : /rattrapage toutes les 5 min/);
    assert.notEqual(desk.reminder.status, 'active');
  }
});

test('native jobs cannot claim a scheduled success from stale, absent, manual or conflicting evidence', () => {
  for (const mutate of [
    job => { job.lastRun = null; }, job => { job.lastRun.trigger = 'manual'; }, job => { job.enabled = false; },
    job => { job.lastRun.metrics.verified = false; }, job => { job.lastRun.state = 'unknown'; },
    job => { job.lastRun.requestId = 'invalid'; }, job => { job.lastRun.jobId = 'other'; },
    job => { job.state = 'attention'; }, job => { job.lastRun.exitCode = 1; },
    job => { job.lastRun.finishedAt = '2030-01-01T12:01:00Z'; }, job => { job.lastRun.finishedAt = '2029-12-25T12:01:00Z'; }
  ]) {
    const desk = localDesk({ mutate });
    assert.notEqual(desk.mail.status, 'ready');
    assert.notEqual(desk.memoryReview.provenance.status, 'ready');
    assert.notEqual(desk.finance.alertRefresh.healthy, true);
  }
  const stale = '2030-01-01T11:56:00Z';
  for (const snapshot of [{ observedAt: stale }, { supervisor: { lastTickAt: stale } }]) {
    const desk = localDesk({ snapshot });
    assert.notEqual(desk.mail.status, 'ready');
    assert.notEqual(desk.memoryReview.provenance.status, 'ready');
    assert.notEqual(desk.finance.alertRefresh?.healthy, true);
  }
  const manual = localDesk({ mutate(job) {
    if (job.id === financeId) {
      job.lastScheduledRun = { ...job.lastRun, state: 'failed' };
      job.lastRun.trigger = 'manual';
    }
  } });
  assert.equal(manual.finance.alertRefresh.lastStatus, 'error');
});

test('overlapping owners are visible and absent Operations jobs fall back to the original receipt', () => {
  const cron = { data: [triageId, id, memoryId, financeId].map(nativeName => ({
    id: nativeName === memoryId ? process.env.MEMORY_REVIEW_JOB_ID?.trim() || 'legacy' : 'legacy',
    name: 'Display title', nativeName, enabled: true, lastRunStatus: 'ok',
    lastRunAtMs: now.getTime(), schedule: { everyMs: 900000 }
  })) };
  const duplicate = localDesk({ cron });
  assert.equal(duplicate.mail.triage.lastStatus, 'duplicate');
  assert.equal(duplicate.mail.status, 'attention');
  assert.equal(duplicate.finance.alertRefresh.lastStatus, 'duplicate');
  assert.equal(duplicate.memoryReview.provenance.issues[0].id, 'collector-duplicate');
  const fallback = localDesk({ cron, snapshot: { jobs: [] } });
  assert.equal(fallback.mail.status, 'ready');
  assert.equal(fallback.memoryReview.provenance.authority, 'official-openclaw-cli');
  assert.equal(fallback.memoryReview.provenance.status, 'ready');
  assert.equal(fallback.finance.alertRefresh.id, 'legacy');
  const draining = localDesk({ cron, mutate: job => Object.assign(job, { enabled: false, state: 'running' }) });
  assert.equal(draining.mail.triage.lastStatus, 'duplicate');
  assert.equal(draining.memoryReview.provenance.issues[0].id, 'collector-duplicate');
  for (const job of cron.data) Object.assign(job, { enabled: false, runningAtMs: now.getTime() });
  assert.equal(localDesk({ cron }).mail.triage.lastStatus, 'duplicate');
});

test('the desk follows the enabled Gmail watchdog through adoption and rollback', () => {
  const legacy = watchdogDesk(undefined, true).mail;
  assert.equal(legacy.status, 'ready');
  for (const snapshot of [{ available: false, code: 'NOT_CONFIGURED' }, operations({}, { jobs: [] }),
    operations({ kind: 'other' }), operations({ id: 'other' }), operations({ enabled: false })]) {
    assert.deepEqual(watchdogDesk(snapshot, true).mail.watchdog, legacy.watchdog);
  }
  for (const old of [false, null]) {
    const desk = watchdogDesk(operations(), old);
    assert.equal(desk.mail.status, 'ready');
    assert.equal(desk.mail.watchdog.scheduler, 'agentx-operations');
    assert.equal(desk.mail.watchdog.lastRunAt, new Date(receipt.finishedAt).toISOString());
    assert.equal(desk.mail.watchdog.cadenceMinutes, 15);
    assert.equal(desk.mail.watchdog.healthy, true);
  }
  const duplicate = watchdogDesk(operations(), true);
  assert.equal(duplicate.status, 'attention');
  assert.equal(duplicate.mail.status, 'attention');
  assert.equal(duplicate.mail.watchdog.lastStatus, 'duplicate');
  assert.equal(duplicate.mail.watchdog.healthy, false);
  assert.match(duplicate.mail.summary, /AgentX et OpenClaw/);
});

test('friendly cron titles do not hide an active legacy watchdog, including during rollback', () => {
  const { buildOpenClawCronEvidence } = require('../../../integrations/runtime-bridges/openclaw/runtimeEvidence');
  const rows = ['gmail-oldest-backlog-triage', id].map((name, i) => ({
    id: String(i), displayName: 'Friendly title ' + i, name, enabled: true,
    state: { lastRunStatus: 'ok', lastRunAtMs: now.getTime() }, schedule: { everyMs: 900000 }
  }));
  const { jobs: data } = buildOpenClawCronEvidence({ jobs: rows }).cron;
  assert.equal(data[1].name, 'Friendly title 1');
  assert.equal(watchdogDesk(operations(), true, { data }).mail.watchdog.lastStatus, 'duplicate');
  assert.equal(watchdogDesk(operations({ enabled: false }), true, { data }).mail.status, 'ready');
});

test('a past success never masks a disabled or unhealthy supervisor, failed or unverified receipt', () => {
  for (const job of [{ enabled: false }, { state: 'attention' }, { lastRun: null }, { schedule: {} },
    ...[{ state: 'failed' }, { state: 'running' }, { requestId: 'invalid' }, { jobId: 'other' },
      { metrics: {} }, { metrics: { verified: false } }, { metrics: { verified: 1 } },
      { finishedAt: null }, { finishedAt: '2030-01-01T12:05:00Z' }, { finishedAt: '2030-01-01T11:29:00Z' }]
      .map(fields => ({ lastRun: { ...receipt, ...fields } }))]) {
    const desk = watchdogDesk(operations(job));
    assert.equal(desk.mail.status, 'attention', JSON.stringify(job));
    assert.equal(desk.mail.watchdog.healthy, false);
  }
  const stale = '2030-01-01T11:56:00Z';
  for (const snapshot of [operations({}, { supervisor: { lastTickAt: stale } }),
    operations({}, { observedAt: stale }), { available: false }]) {
    const desk = watchdogDesk(snapshot);
    assert.equal(desk.mail.status, 'attention');
    assert.notEqual(desk.mail.watchdog?.healthy, true);
  }
  assert.equal(watchdogDesk({ available: false }, true).mail.status, 'attention');
  assert.equal(watchdogDesk(operations(), false, { unavailable: true }).mail.status, 'unavailable');
});

test("Dad's Desk calls a stopped Gmail triage by its name and counts the mail it left unlabelled", () => {
  const now = new Date('2026-09-19T20:00:00Z');
  const lastRun = Date.parse('2026-09-16T17:07:00Z');
  const jobs = (triage) => ({ data: [
    { id: 'triage', name: 'gmail-oldest-backlog-triage', schedule: { everyMs: 300000 }, ...triage },
    { id: 'watch', name: 'gmail-secretary-health-watchdog', enabled: true, lastRunStatus: 'ok', lastRunAtMs: now.getTime(), schedule: { everyMs: 900000 } }
  ] });
  const desk = (triage, backlog) => household.dadDesk({ data: { alerts: {}, memoryReview: { pending: 0 } } }, [], jobs(triage), now, {}, {}, {}, backlog);

  // The September 2026 outage: enabled, last status ok, silent for three days.
  const silent = desk({ enabled: true, lastRunStatus: 'ok', lastRunAtMs: lastRun }, { unlabelled: 61, capped: false, days: 7, checkedAt: '2026-09-19T19:58:00.000Z' });
  assert.equal(silent.mail.status, 'stopped');
  assert.equal(silent.mail.triage.late, true);
  assert.equal(silent.mail.triage.ageHours, 74.9);
  assert.match(silent.mail.summary, /Dernier tri Gmail : il y a 74\.9 h · attendu toutes les 5 min/);
  assert.deepEqual(silent.mail.backlog, { unlabelled: 61, capped: false, days: 7, checkedAt: '2026-09-19T19:58:00.000Z' });
  const decision = silent.decisions.find((entry) => entry.id === 'mail-triage');
  assert.equal(decision.severity, 'warning');
  assert.match(decision.detail, /61 courriels récents de la boîte de réception sont sans étiquette/);
  assert.equal(silent.status, 'attention');

  const paused = desk({ enabled: false, lastRunStatus: 'error', lastRunAtMs: lastRun }, { error: 'Gmail authorization is missing or revoked; the owner must run gog auth add' });
  assert.equal(paused.mail.status, 'stopped');
  assert.match(paused.mail.summary, /désactivé · dernière exécution il y a 74\.9 h/);
  assert.equal(paused.mail.backlog.unlabelled, null);
  assert.match(paused.mail.backlog.error, /gog auth add/);

  // One long catch-up turn is not an outage: nothing is late before thirty minutes.
  const busy = desk({ enabled: true, lastRunStatus: 'ok', lastRunAtMs: now.getTime() - 25 * 60000 }, { unlabelled: 100, capped: true, days: 7 });
  assert.equal(busy.mail.status, 'ready');
  assert.equal(busy.mail.triage.late, false);
  assert.equal(busy.mail.backlog.capped, true);
  assert.equal(busy.decisions.some((entry) => entry.id === 'mail-triage'), false);

  const failing = desk({ enabled: true, lastRunStatus: 'error', lastRunAtMs: now.getTime() - 60000 });
  assert.equal(failing.mail.status, 'attention');
  assert.equal(desk(undefined).mail.status, 'stopped');
});

test('personal tasks say whether they came from chat, email or the desk', () => {
  const origin = (task) => household.publicTask({ pipelineId: '0700', title: 'x', status: 'queued', ...task }).origin;
  assert.equal(origin({ source: 'nestor-secretary' }), 'chat');
  assert.equal(origin({ source: 'nestor-secretary', spec: 'Secretary deep review / action containers-20260916. Demande du 16 septembre.' }), 'email');
  assert.equal(origin({ source: 'household-dad-desk' }), 'manual');
  assert.equal(origin({ source: 'household-secretary' }), 'manual');
  assert.equal(origin({}), 'manual');
  assert.equal(origin({ source: 'household-dad-desk', origin: 'email' }), 'email', 'a stored origin wins over the legacy derivation');
  assert.equal(origin({ source: 'nestor-secretary', origin: 'telepathy' }), 'chat', 'an unknown stored value falls back');
  assert.equal(household.publicTask({ pipelineId: '0700', title: 'x', source: 'idea-drop' }).source, 'idea-drop');
});

test('the desk separates pending journal delivery from the latest historical review that needs attention', () => {
  const desk = reviews => household.dadDesk({ data: { alerts: {}, memoryReview: {} } }, [], {},
    new Date('2030-01-01T00:00:00Z'), {}, {}, {}, {}, { known: true, journalPending: 2, objectiveReviews: reviews });
  const old = { objectiveId: 'life-timeline', version: 'v9', phase: 'failed' };
  const current = { ...old, version: 'v10', phase: 'reviewing' };
  const active = desk([old, current]);
  assert.equal(active.decisions.some(item => item.id === 'mail-history-review'), false);
  assert.match(active.decisions.find(item => item.id === 'mail-journal-delivery').detail, /sans reclasser/);
  const stopped = desk([old, { ...current, phase: 'source-error' }, { ...current, version: 'v11', phase: 'superseded' }]);
  assert.equal(stopped.decisions.find(item => item.id === 'mail-history-review').severity, 'warning');
  assert.equal(stopped.mail.catchup.objectiveReviews[0].userConfirmed, false);
});
