'use strict';

const { MEMORY_REVIEW_JOB_NAME, memoryReviewCollectorPosture } = require('./memory-coverage');
const { TASK_ORIGINS, taskOrigin, publicTask, sortedPersonalTasks } = require('../../src/services/personalTaskView');
const { composePersonalBriefing } = require('../../src/services/personalBriefing');
const { catchupProjection } = require('./secretary-catchup');

function boundedText(value, max = 4000) {
  return String(value || '').trim().slice(0, max);
}

function cronItems(cronBody = {}) {
  if (Array.isArray(cronBody)) return cronBody;
  if (Array.isArray(cronBody.data)) return cronBody.data;
  if (Array.isArray(cronBody.data?.jobs)) return cronBody.data.jobs;
  return [];
}

function publicCron(job, now = new Date()) {
  if (!job) return null;
  const lastStatus = boundedText(job.lastRunStatus || job.lastStatus, 32) || 'unknown';
  const lastRunAtMs = Number(job.lastRunAtMs) || 0;
  const everyMs = Number(job.schedule?.everyMs) || 0;
  const fresh = everyMs > 0 ? lastRunAtMs > 0 && now.getTime() - lastRunAtMs <= Math.max(everyMs * 3, 1800000) : true;
  const ageMs = lastRunAtMs > 0 ? Math.max(0, now.getTime() - lastRunAtMs) : null;
  // Two missed cycles is late. One catch-up turn may itself run ten minutes at a
  // five-minute cadence, so nothing is called late before thirty minutes.
  const late = everyMs > 0 && (ageMs === null || ageMs > Math.max(everyMs * 2, 1800000));
  return {
    id: boundedText(job.id, 120),
    name: boundedText(job.name, 120),
    enabled: job.enabled !== false,
    healthy: job.enabled !== false && ['ok', 'success'].includes(lastStatus) && fresh,
    fresh,
    late,
    ageHours: ageMs === null ? null : Math.round(ageMs / 360000) / 10,
    lastStatus,
    lastRunAt: Number(job.lastRunAtMs) > 0 ? new Date(Number(job.lastRunAtMs)).toISOString() : null,
    nextRunAt: Number(job.nextRunAtMs) > 0 ? new Date(Number(job.nextRunAtMs)).toISOString() : null,
    cadenceMinutes: everyMs > 0 ? Math.round(everyMs / 60000) : null
  };
}

function recent(stamp, now) {
  const age = now.getTime() - Date.parse(stamp);
  return age >= 0 && age < 180000;
}

function jobOwner(id, kind, inventory, operations, now) {
  const legacy = inventory.rows.filter(job => (job?.nativeName || job?.name) === id);
  const active = legacy.find(job => job.enabled !== false);
  const fallback = inventory.unavailable ? { job: null, unavailable: true } : { job: publicCron(active || legacy[0], now) };
  if (operations === undefined || operations?.code === 'NOT_CONFIGURED') return fallback;

  // The observer and supervisor run every minute. A stale snapshot cannot
  // establish that only one scheduler is enabled, even during a rollback.
  if (operations?.available !== true || !Array.isArray(operations.jobs) || !recent(operations.observedAt, now)) {
    return { job: null, unavailable: true };
  }
  const installed = operations.jobs.filter(job => job?.id === id && job.kind === kind);
  const [native] = installed;
  if (installed.length > 1) return { native, duplicate: true };
  if (!native) return fallback;
  const ownsRun = ['accepted', 'running', 'waiting-host', 'unknown'].includes(native.state);
  if (!native.enabled && !ownsRun && active && !inventory.unavailable) return fallback;
  return { native, duplicate: (native.enabled || ownsRun) && (active || legacy.some(job => job.runningAtMs)),
    unavailable: !recent(operations.supervisor?.lastTickAt, now) };
}

function activity(id, kind, jobs, operations, now) {
  const owner = jobOwner(id, kind, jobs, operations, now);
  const { native } = owner;
  if (!native) return owner;

  // The watchdog is a read probe. Manual checks cannot establish a scheduled
  // Gmail, synthesis or alert refresh occurrence.
  const probe = kind === 'secretary-health';
  const run = probe || native.lastRun?.trigger === 'scheduled' ? native.lastRun
    : kind === 'finance-alert-refresh' && native.lastRun?.trigger === 'manual' ? native.lastScheduledRun : null;
  const cadence = native.schedule?.type === 'interval' ? native.schedule.minutes
    : native.schedule?.type === 'daily' && native.schedule.at ? 1440 : null;
  const finished = run?.jobId === id ? Date.parse(run.finishedAt) : NaN;
  const verified = native.state === 'completed' && run?.state === 'completed' && run.requestId && run.metrics?.verified === true
    && (probe || run.trigger === 'scheduled') && run.metrics.manualPreview !== true
    && (run.exitCode == null || run.exitCode === 0) && (kind !== 'finance-alert-refresh' || run.metrics.noModelCall === true)
    && finished > 0 && finished <= now.getTime() && (!run.startedAt || Date.parse(run.startedAt) <= finished)
    && Number.isInteger(cadence) && cadence > 0 && cadence <= 1440;
  let status = verified ? 'success' : 'unknown';
  if (owner.duplicate) status = 'duplicate';
  else if (owner.unavailable) status = 'unavailable';
  else if (['accepted', 'running'].includes(native.state) || ['accepted', 'running'].includes(run?.state)) status = 'running';
  else if ((run && !verified) || ['unknown', 'failed', 'attention', 'waiting-host'].includes(native.state)) status = 'error';
  const job = publicCron({
    id, name: id, enabled: native.enabled === true,
    lastRunStatus: status,
    lastRunAtMs: finished,
    nextRunAtMs: Date.parse(native.nextRunAt),
    schedule: { everyMs: cadence * 60000 }
  }, now);
  return { job: { ...job, scheduler: 'agentx-operations', healthy: job.healthy && !job.late },
    unavailable: status === 'unavailable' };
}

function morningReport(id, jobs, operations, now) {
  const owner = jobOwner(id, 'scheduled-report', jobs, operations, now);
  const { native } = owner;
  if (!native) return owner;
  const run = native.lastScheduledRun;
  const finished = Date.parse(run?.finishedAt);
  const sent = run?.metrics?.delivered === true;
  const muted = run?.metrics?.deliveryMuted === true;
  const suppressed = run?.metrics?.suppressed === true;
  const verified = run?.jobId === id && run.trigger === 'scheduled' && run.state === 'completed'
    && run.metrics?.manualPreview !== true && run.metrics?.verified === true && finished <= now.getTime();
  let status = 'unknown';
  if (owner.duplicate) status = 'duplicate';
  else if (owner.unavailable) status = 'unavailable';
  else if (['unknown', 'attention', 'waiting-host'].includes(native.state)) status = 'error';
  else if (['accepted', 'running'].includes(run?.state)) status = 'running';
  else if (verified && muted && run.metrics.delivered === false) status = 'muted';
  else if (verified && !muted && sent && !suppressed) status = 'success';
  else if (verified && !muted && !sent && suppressed && id === 'morning-briefing') status = 'suppressed';
  else if (run) status = 'error';
  const job = publicCron({ id, name: id, enabled: native.enabled, lastRunStatus: status,
    lastRunAtMs: finished, nextRunAtMs: Date.parse(native.nextRunAt) }, now);
  job.scheduler = 'agentx-operations';
  job.deliveryMuted = native.deliveryMuted === true;
  job.healthy = job.healthy || (job.enabled && ['suppressed', 'muted'].includes(status));
  return { job, unavailable: status === 'unavailable', schedule: native.schedule };
}

function reminderState({ unavailable, job }) {
  if (unavailable) return 'unavailable';
  if (!job) return 'missing';
  if (job.lastStatus === 'duplicate') return 'attention';
  if (!job.enabled) return 'off';
  if (job.lastStatus === 'error') return 'attention';
  if (job.deliveryMuted) return 'muted';
  if (['ok', 'success'].includes(job.lastStatus)) return 'active';
  if (['running', 'muted'].includes(job.lastStatus) || (job.lastStatus === 'unknown' && !job.lastRunAt)) return 'pending';
  return 'attention';
}

function familyDesk(familyBody = {}) {
  const profiles = Array.isArray(familyBody.profiles) ? familyBody.profiles : [];
  const chores = Array.isArray(familyBody.chores) ? familyBody.chores : [];
  const active = chores.filter((chore) => ['queued', 'in_progress', 'review'].includes(chore?.status));
  const waiting = active.filter((chore) => chore?.status === 'review');
  const status = profiles.length === 0
    ? 'setup'
    : active.length === 0
      ? 'needs_routine'
      : waiting.length > 0
        ? 'review'
        : 'ready';
  const summary = status === 'setup'
    ? 'Kids Room is safe and open; add the first family profile and routines when you are ready.'
    : status === 'needs_routine'
      ? `${profiles.length} profile${profiles.length === 1 ? '' : 's'} ready · add the first household routine.`
      : status === 'review'
        ? `${waiting.length} child check-in${waiting.length === 1 ? '' : 's'} waiting for Dad.`
        : `${profiles.length} profile${profiles.length === 1 ? '' : 's'} · ${active.length} active household routine${active.length === 1 ? '' : 's'}.`;
  return {
    status,
    summary,
    profiles: profiles.length,
    routines: active.length,
    waiting: waiting.length,
    href: '/lecture/parents'
  };
}

function dadDesk(reportBody = {}, taskItems = [], cronBody = {}, now = new Date(), familyBody = {}, activationBody = {}, budgetBody = {}, mailBacklogBody = {}, mailCatchupBody = null, operations) {
  const briefing = dadBriefing(reportBody, taskItems, now);
  const open = sortedPersonalTasks(taskItems, now).filter((task) => !['done', 'cancelled'].includes(task.status) && task.lane !== 'dismissed');
  const review = open.filter(task => task.needsReview);
  const tasks = open.filter(task => !task.needsReview);
  const inbox = tasks.filter((task) => task.unscheduled);
  const stale = inbox.filter((task) => task.stale);
  const weekEnd = new Date(now);
  weekEnd.setDate(weekEnd.getDate() + 7);
  const upcoming = tasks.filter((task) => task.lane === 'upcoming' && new Date(task.dueAt) <= weekEnd);
  const focus = [...tasks.filter((task) => task.overdue), ...tasks.filter((task) => task.dueToday), ...upcoming]
    .filter((task, index, values) => values.findIndex((candidate) => candidate.id === task.id) === index)
    .slice(0, 30);

  // A missing legacy inventory cannot prove legacy health. Keep any active
  // legacy rows for conflict detection while checking Operations independently.
  const jobs = { rows: cronItems(cronBody || {}), unavailable: !cronBody || cronBody.unavailable === true || !!cronBody.error };
  const memory = activity(MEMORY_REVIEW_JOB_NAME, 'memory-review-synthesis', jobs, operations, now);
  const memoryProvenance = memoryReviewCollectorPosture(jobs.unavailable ? [] : jobs.rows, memory);
  const provenanceNeedsAttention = ['attention', 'unavailable'].includes(memoryProvenance.status);
  const provenanceDetail = memoryProvenance.issues[0]?.detail || 'Memory collector provenance is unavailable.';
  const memoryReview = {
    ...briefing.memoryReview,
    queueStatus: briefing.memoryReview.status,
    status: briefing.memoryReview.status === 'unavailable'
      ? 'unavailable'
      : provenanceNeedsAttention
        ? 'attention'
        : briefing.memoryReview.status,
    summary: briefing.memoryReview.status === 'unavailable' || memoryProvenance.status === 'ready'
      ? briefing.memoryReview.summary
      : `${briefing.memoryReview.summary} ${provenanceDetail}`,
    provenance: memoryProvenance
  };
  const triageOwner = activity('gmail-oldest-backlog-triage', 'gmail-triage', jobs, operations, now);
  const triage = triageOwner.job;
  const watchdog = activity('gmail-secretary-health-watchdog', 'secretary-health', jobs, operations, now).job;
  const alertRefresh = activity('comptable-daily-alerts', 'finance-alert-refresh', jobs, operations, now).job;
  const morning = morningReport('morning-briefing', jobs, operations, now).job;
  const reminder = morningReport('nestor-personal-morning', jobs, operations, now);
  const reminderJob = reminder.job || null;
  const reminderStatus = reminderState(reminder);
  const reminderSummary = {
    off: 'Installed and off by choice. Review delivery before enabling it.',
    muted: 'The reminder is scheduled. Telegram delivery is muted.',
    active: 'The read-only morning reminder is active.',
    pending: 'Enabled. Waiting for the scheduled delivery receipt.',
    attention: reminderJob?.lastStatus === 'duplicate' ? 'AgentX and OpenClaw are both active for this reminder.' : 'Check the scheduled reminder delivery.',
    missing: 'The consent-gated reminder declaration is not installed.',
    unavailable: 'Personal reminder evidence is unavailable.'
  }[reminderStatus];
  const family = familyDesk(familyBody);
  const activationItems = Array.isArray(activationBody.items) ? activationBody.items : [];
  const activationOpen = activationItems.filter((item) => ['waiting', 'attention'].includes(item?.status));
  const budget = budgetBody.data || budgetBody;
  const budgetUnavailable = budgetBody.unavailable === true || Boolean(budgetBody.error);
  const localUsageRatio = Math.max(0, Number(budget.usage_ratio) || 0);
  const cloudRequests = Math.max(0, Number(budget.cloud_requests) || 0);
  const cloudHealth = boundedText(budget.cloud_health, 24) || 'unknown';
  const cloudObservability = boundedText(budget.cloud_spend_observability, 40) || 'unknown';
  const utilization = {
    status: budgetUnavailable ? 'unavailable' : ['yellow', 'red'].includes(cloudHealth) ? 'attention' : 'clear',
    period: boundedText(budget.period, 24) || '24h',
    localRequests: Math.max(0, Number(budget.local_requests) || 0),
    localTokens: Math.max(0, Number(budget.local_tokens) || 0),
    localHealth: boundedText(budget.budget_health, 24) || 'unknown',
    localActivity: localUsageRatio >= 1 ? 'high' : localUsageRatio >= 0.7 ? 'active' : 'light',
    localUsageRatio,
    cloudRequests,
    cloudTokens: Math.max(0, Number(budget.cloud_tokens) || 0),
    cloudHealth,
    cloudObservability,
    attributionMissing: cloudRequests > 0 && ['none-recorded', 'unknown'].includes(cloudObservability),
    href: '/analytics'
  };
  const mailUnavailable = jobs.unavailable && (!triage || !watchdog);
  const mailReady = triage?.healthy === true && watchdog?.healthy === true;
  // A stopped triage is not a nuance: it left three days of mail unlabelled in
  // September 2026 while this block only said "check".
  const triageStopped = !mailUnavailable && !triageOwner.unavailable
    && (!triage || !triage.enabled || (triage.late && (!!triage.lastRunAt || !triage.scheduler)));
  const mailStatus = mailUnavailable ? 'unavailable' : triageStopped ? 'stopped' : mailReady ? 'ready' : 'attention';
  const backlogKnown = Number.isInteger(mailBacklogBody.unlabelled) && !mailBacklogBody.error;
  const backlog = backlogKnown
    ? {
        unlabelled: mailBacklogBody.unlabelled,
        capped: mailBacklogBody.capped === true,
        days: Number(mailBacklogBody.days) || 7,
        checkedAt: boundedText(mailBacklogBody.checkedAt, 40) || null
      }
    : { unlabelled: null, capped: false, days: 7, checkedAt: null, error: boundedText(mailBacklogBody.error, 200) || 'Le nombre de courriels sans étiquette est indisponible.' };
  const triageAge = !triage
    ? 'Le tri Gmail est absent des automatisations.'
    : !triage.enabled
      ? `Le tri Gmail est désactivé${triage.ageHours === null ? '' : ` · dernière exécution il y a ${triage.ageHours} h`}.`
      : `Dernier tri Gmail : ${triage.ageHours === null ? 'aucune exécution' : `il y a ${triage.ageHours} h`}${triage.cadenceMinutes ? ` · attendu toutes les ${triage.cadenceMinutes} min` : ''}.`;
  const rhythm = triage?.cadenceMinutes === 60 ? 'tri toutes les heures'
    : triage?.cadenceMinutes ? `rattrapage toutes les ${triage.cadenceMinutes} min` : '';
  const mailSummary = mailUnavailable
    ? 'L’état du tri Gmail est indisponible.'
    : triageStopped
      ? triageAge
      : mailReady
        ? `Le tri Gmail et sa surveillance sont actifs${rhythm ? ` · ${rhythm}` : ''}.`
        : triage?.lastStatus === 'duplicate'
          ? 'AgentX et OpenClaw lancent tous deux le tri Gmail. Vérifie les deux planificateurs.'
          : watchdog?.lastStatus === 'duplicate'
            ? 'AgentX et OpenClaw surveillent tous deux le tri Gmail. Désactivez un des deux planificateurs.'
            : 'Le tri Gmail ou sa surveillance doit être vérifié.';
  const mailReading = catchupProjection(mailCatchupBody);
  const historyReview = (mailReading?.objectiveReviews || []).filter(review => review.objectiveId === 'life-timeline'
    && !['superseded', 'cancelled'].includes(review.phase)).sort((a, b) => String(b.version).localeCompare(String(a.version), 'en', { numeric: true }))[0];
  const historyStopped = ['uncertain', 'failed', 'source-error', 'stopped'].includes(historyReview?.phase);
  const decisions = [
    ...(historyStopped ? [{ id: 'mail-history-review', audience: 'dad', severity: 'warning', title: 'Relecture historique arrêtée',
      detail: 'Les preuves de la dernière tranche doivent être examinées avant une reprise.', href: '/atlas/' }] : []),
    ...(mailReading?.journalPending ? [{ id: 'mail-journal-delivery', audience: 'dad', severity: 'warning',
      title: `${mailReading.journalPending} résumé(s) de courriel en attente`,
      detail: 'Le classement est conservé. Secrétaire réessaiera la livraison au journal sans reclasser les messages.', href: '#dad-mail' }] : []),
    ...(review.length ? [{ id: 'personal-review', audience: 'dad', severity: 'info', title: `${review.length} requests and follow-ups by category`, detail: 'Email requests, technical follow-ups and Secretary reading remain available with their sources.', href: '#dad-proposals' }] : []),
    ...(stale.length ? [{ id: 'schedule-stale', audience: 'dad', severity: 'warning', title: `${stale.length} ${stale.length === 1 ? 'task has' : 'tasks have'} been waiting for a date for a long time`, detail: 'Give it a date, finish it, or leave it undated on purpose.', href: '#dad-inbox' }] : []),
    ...(tasks.some((task) => task.expired) ? [{ id: 'expired', audience: 'dad', severity: 'info', title: `${tasks.filter((task) => task.expired).length} ${tasks.filter((task) => task.expired).length === 1 ? 'task whose activity has passed' : 'tasks whose activity has passed'}`, detail: 'Review the latest sources and remaining work. A passed date does not establish completion or cancellation.', href: '#dad-triage' }] : []),
    ...(tasks.some((task) => task.recheck) ? [{ id: 'recheck', audience: 'dad', severity: 'info', title: `${tasks.filter((task) => task.recheck).length} ${tasks.filter((task) => task.recheck).length === 1 ? 'old due date' : 'old due dates'} to confirm`, detail: 'Reconcile recent exchanges, calendar and documents before proposing an update. Age and silence do not establish the current obligation.', href: '#dad-triage' }] : []),
    ...(tasks.some((task) => task.overdue) ? [{ id: 'overdue', audience: 'dad', severity: 'warning', title: `${tasks.filter((task) => task.overdue).length} ${tasks.filter((task) => task.overdue).length === 1 ? 'overdue task' : 'overdue tasks'}`, detail: 'Finish it or reschedule it; the desk never moves a due date silently.', href: '#dad-focus' }] : []),
    ...(triageStopped ? [{ id: 'mail-triage', audience: 'dad', severity: 'warning', title: 'Le tri Gmail est arrêté', detail: `${triageAge}${backlog.unlabelled ? ` ${backlog.unlabelled}${backlog.capped ? '+' : ''} courriels récents de la boîte de réception sont sans étiquette.` : ''}`, href: '#dad-mail' }] : []),
    ...(family.status === 'review' ? [{ id: 'family-review', audience: 'dad', severity: 'warning', title: 'Review the kids’ follow-ups', detail: family.summary, href: family.href }] : []),
    ...(memoryReview.queueStatus === 'pending' ? [{ id: 'memory-review', audience: 'dad', severity: 'info', title: `${memoryReview.pending} ${memoryReview.pending === 1 ? 'memory proposal waiting' : 'memory proposals waiting'}`, detail: 'Review each proposal one by one; nothing is promoted silently.', href: '/memory-review' }] : []),
    ...(activationOpen.length ? [{ id: 'household-activation', audience: 'dad', severity: activationOpen.some((item) => item.status === 'attention') ? 'warning' : 'info', title: `${activationOpen.length} ${activationOpen.length === 1 ? 'setup step awaits' : 'setup steps await'} your decision`, detail: activationOpen.slice(0, 3).map((item) => boundedText(item.label, 80)).filter(Boolean).join(' · '), href: activationOpen[0]?.href || '/dad' }] : []),
    ...(['yellow', 'red'].includes(cloudHealth) ? [{ id: 'cloud-budget', audience: 'dad', severity: 'warning', title: cloudHealth === 'red' ? 'The cloud LLM budget needs your attention' : 'The cloud LLM budget is nearing its limit', detail: `${cloudRequests} ${cloudRequests === 1 ? 'attributed cloud call' : 'attributed cloud calls'} over ${utilization.period}.`, href: '/analytics' }] : [])
  ].slice(0, 6);

  return {
    generatedAt: new Date(now).toISOString(),
    status: decisions.length || mailStatus !== 'ready' ? 'attention' : 'clear',
    headline: focus.length
      ? `${focus.length} in focus · ${inbox.length} undated.`
      : inbox.length
        ? `Nothing scheduled · ${inbox.length} undated.`
        : 'Your personal list is empty.',
    focus,
    inbox: inbox.slice(0, 12),
    upcoming: upcoming.slice(0, 8),
    metrics: {
      open: open.length,
      actionable: tasks.length,
      review: review.length,
      categories: Object.fromEntries(['action', 'email', 'platform', 'assistant'].map(category => [category, open.filter(task => task.category === category).length])),
      today: tasks.filter((task) => task.dueToday).length,
      overdue: tasks.filter((task) => task.overdue).length,
      inbox: inbox.length,
      stale: stale.length
    },
    mail: {
      status: mailStatus,
      summary: mailSummary,
      triage,
      watchdog,
      morning,
      backlog,
      catchup: mailReading,
      authority: 'The secretary agent owns Gmail; every send and destructive mutation remains approval-gated.'
    },
    reminder: {
      status: reminderStatus,
      summary: reminderSummary,
      job: reminderJob,
      schedule: reminder.schedule?.at ? `${reminder.schedule.at} ${reminder.schedule.timezone}` : '07:30 America/Toronto',
      consent: reminderJob?.enabled && !reminderJob.deliveryMuted
        ? 'Enabled by Dad for the approved private destination.'
        : 'Delivery requires explicit approval from Dad.',
      href: reminderJob?.scheduler === 'agentx-operations' || reminder.unavailable ? '/automations' : '/api/openclaw/control-launch/cron',
      preview: morningReminderPreview(taskItems, now)
    },
    family,
    utilization,
    finance: { alertRefresh },
    operations: briefing.operations,
    memoryReview,
    decisions,
    actions: decisions
  };
}

function morningReminderPreview(taskItems = [], now = new Date()) {
  const brief = composePersonalBriefing(sortedPersonalTasks(taskItems, now), now);
  return {
    status: 'preview-only',
    generatedAt: brief.generatedAt,
    message: brief.text,
    lines: brief.lines,
    counts: brief.counts,
    contract: {
      language: 'fr',
      maximumLines: 6,
      composer: 'core personal_briefing',
      delivery: 'none',
      mutations: 'none'
    },
    note: 'The scheduled morning reminder uses this same Core brief.'
  };
}

function dadBriefing(reportBody = {}, taskItems = [], now = new Date()) {
  const report = reportBody.data || reportBody;
  const reportUnavailable = reportBody.unavailable === true || Boolean(reportBody.error);
  const alerts = report.alerts || {};
  const memoryReview = report.memoryReview || {};
  const tasks = sortedPersonalTasks(taskItems, now).filter(task => !task.needsReview && !['done', 'dismissed'].includes(task.lane));
  const overdue = tasks.filter((task) => task.overdue);
  const dueToday = tasks.filter((task) => task.dueToday);
  const priorities = [...overdue, ...dueToday, ...tasks.filter((task) => !task.overdue && !task.dueToday)]
    .filter((task, index, values) => values.findIndex((candidate) => candidate.id === task.id) === index)
    .slice(0, 3);
  const critical = Math.max(0, Number(alerts.critical) || 0);
  const warning = Math.max(0, Number(alerts.warning) || 0);
  const activeAlerts = Math.max(0, Number(alerts.active) || critical + warning);
  const pendingMemory = Math.max(0, Number(memoryReview.pending) || 0);
  const memoryAttention = memoryReview.attention === true || memoryReview.activeRun?.reconciliation?.overdue === true;
  const needsAttention = reportUnavailable || overdue.length > 0 || critical > 0 || warning > 0 || pendingMemory > 0 || memoryAttention;
  const recentAlert = Array.isArray(alerts.recent) && alerts.recent[0] && typeof alerts.recent[0] === 'object'
    ? boundedText(alerts.recent[0].title || alerts.recent[0].message, 180)
    : '';
  const taskSummary = tasks.length === 0
    ? 'Your personal list is clear.'
    : `${tasks.length} open personal task${tasks.length === 1 ? '' : 's'} · ${dueToday.length} due today · ${overdue.length} overdue.`;
  const opsSummary = reportUnavailable
    ? 'Ecosystem morning report is unavailable.'
    : critical > 0
      ? `${critical} critical ecosystem alert${critical === 1 ? '' : 's'}${recentAlert ? ` · ${recentAlert}` : ''}`
      : warning > 0
        ? `${warning} ecosystem warning${warning === 1 ? '' : 's'}${recentAlert ? ` · ${recentAlert}` : ''}`
        : activeAlerts > 0
          ? `${activeAlerts} active ecosystem alert${activeAlerts === 1 ? '' : 's'}`
          : 'Ecosystem reports all clear.';
  return {
    generatedAt: new Date(now).toISOString(),
    status: needsAttention ? 'attention' : 'clear',
    headline: taskSummary,
    priorities,
    tasks: {
      open: tasks.length,
      dueToday: dueToday.length,
      overdue: overdue.length
    },
    operations: {
      status: reportUnavailable ? 'unavailable' : critical > 0 ? 'critical' : warning > 0 || activeAlerts > 0 ? 'warning' : 'clear',
      activeAlerts,
      critical,
      warning,
      summary: opsSummary,
      href: '/agent-ops'
    },
    memoryReview: {
      status: reportUnavailable ? 'unavailable' : memoryAttention ? 'attention' : pendingMemory > 0 ? 'pending' : 'clear',
      pending: pendingMemory,
      runId: boundedText(memoryReview.runId, 120) || null,
      summary: reportUnavailable
        ? 'Dreaming Review status is unavailable.'
        : memoryAttention
          ? 'Dreaming Review reconciliation needs attention.'
          : pendingMemory > 0
            ? `${pendingMemory} memory proposal${pendingMemory === 1 ? '' : 's'} waiting for individual review.`
            : 'No memory proposals are waiting for review.',
      href: '/memory-review'
    }
  };
}

module.exports = { TASK_ORIGINS, dadBriefing, dadDesk, familyDesk, morningReminderPreview, publicTask, sortedPersonalTasks, taskOrigin };
