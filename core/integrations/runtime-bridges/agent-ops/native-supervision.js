'use strict';

const { selectRoute } = require('../../../src/services/agentConsultationRoutes');
const { teamRouting } = require('./team');

// Use the same bindings as the team roster. Health requests carry no bearer,
// never follow redirects and cannot start an inference run. A dashboard
// heartbeat and each profile's HTTP listener are independent observations.
async function getHermesProfileEvidence({ env = process.env, fetch = globalThis.fetch } = {}) {
  const routing = teamRouting(env);
  const targets = [];
  const issues = [];
  for (const [id, url] of [['personal', env.HOUSEHOLD_HERMES_URL], ['family', env.HOUSEHOLD_FAMILY_HERMES_URL]]) {
    if (routing[id].runtime !== 'hermes') continue;
    targets.push({ id, url: routing[id].configured ? url : null });
  }
  if (!routing.consultations.length && env.AGENTX_TEAM_HERMES_JSON) issues.push('Invalid team configuration.');
  for (const { member, runtime } of routing.consultations) {
    if (runtime === 'hermes') targets.push({ id: member, url: selectRoute(env, member).config.url });
  }
  const agents = await Promise.all(targets.map(async ({ id, url }) => {
    let observed = false;
    if (url) {
      try {
        const response = await fetch(String(url).replace(/\/+$/, '') + '/health', {
          redirect: 'error', signal: AbortSignal.timeout(2_000)
        });
        const health = response.ok ? await response.json() : null;
        observed = health?.platform === 'hermes-agent' && health.status === 'ok';
      } catch { /* Omit network error details, URLs and credentials. */ }
    }
    return { id, runtime: 'hermes', observed };
  }));
  if (!agents.length) issues.push('No Hermes API profiles configured.');
  for (const agent of agents) if (!agent.observed) issues.push(`Hermes API unavailable for ${agent.id}.`);
  return { available: issues.length === 0, agents, issues };
}

function operationJob(job, history) {
  // For workflows with a distinct scheduled receipt, a manual preview never
  // proves delivery or replaces a scheduled failure.
  const scheduled = Object.hasOwn(job, 'lastScheduledRun');
  const run = scheduled ? job.lastScheduledRun : job.lastRun;
  const failed = job.failureCount > 0 || job.state === 'attention' || run?.state === 'failed';
  const running = job.state === 'running' && job.lastRun?.startedAt;
  const confirmed = run?.state === 'completed' && run.startedAt && run.finishedAt
    && (!scheduled || run.trigger === 'scheduled' && run.metrics?.verified === true && !run.metrics.manualPreview)
    && (job.kind !== 'scheduled-report' || run.metrics?.deliveryMuted || run.metrics?.suppressed || run.metrics?.delivered);
  const health = running ? 'running' : !job.enabled ? 'paused' : failed ? 'error'
    : job.state === 'completed' && confirmed ? 'healthy' : 'unknown';
  const schedule = job.schedule || {};
  const cadence = schedule.type === 'interval' ? `Every ${schedule.minutes} minutes`
    : [schedule.type, schedule.type === 'weekly' ? ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][schedule.weekday] : null,
      schedule.at, schedule.timezone].filter(Boolean).join(' ');
  const recent = history.filter(item => item.jobId === job.id && item.startedAt &&
    (!scheduled || item.trigger === 'scheduled' && !item.metrics?.manualPreview));
  if (run?.startedAt && !recent.some(item => item.startedAt === run.startedAt)) recent.unshift(run);
  return {
    id: job.id, name: job.name || job.id, ownerId: null, owner: 'AgentX Operations',
    trigger: 'AgentX Operations', cadence, purpose: job.description || '', source: 'agentx-operations',
    confidence: 'live', health, enabled: job.enabled, nextRunAt: job.nextRunAt,
    lastRun: run?.startedAt || null, runningSince: running || null, lastStatus: run?.state || null,
    lastError: failed ? run?.code || 'Supervisor requires attention.' : null,
    lastDurationMs: run?.durationMs ?? null, consecutiveErrors: job.failureCount || 0,
    history: recent.slice(0, 10).map(item => ({ at: item.startedAt, status: item.state,
      durationMs: item.durationMs, error: item.state === 'failed' ? item.code : null }))
  };
}

// peek() discards expired snapshots. An up-to-date inventory can still report
// a stopped scheduler, so verify its heartbeat before trusting job states.
function operationsEvidence(snapshot, now) {
  const age = now.getTime() - Date.parse(snapshot?.supervisor?.lastTickAt);
  if (snapshot?.available !== true || !Array.isArray(snapshot.jobs)) {
    return { jobs: [], issues: ['AgentX Operations snapshot unavailable.'] };
  }
  if (!Number.isFinite(age) || age < -60_000 || age >= 180_000) {
    return { jobs: [], issues: ['AgentX Operations heartbeat is stale or missing.'] };
  }
  return { jobs: snapshot.jobs.map(job => operationJob(job, snapshot.history || [])), issues: [] };
}

module.exports = { getHermesProfileEvidence, operationsEvidence };
