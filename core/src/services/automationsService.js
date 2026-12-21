'use strict';

const { patchCoverage } = require('./operationsPatchCoverage');
const { getAllEntries } = require('./clusterScheduleService');
const { loadComposition } = require('./ecosystemComposition');
const { loadScopes, declaredJob, placement } = require('./automationPlacement');
const { instant, iso, observation, sourceTime } = require('./automationObservation');

const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : '';

function backupJob(schedule) {
  const lastAt = iso(instant(schedule.lastStartedAt));
  const state = { success: 'completed', partial: 'failed', failed: 'failed', running: 'running' }[schedule.lastStatus] || 'never';
  return {
    id: 'core:backup', nativeId: 'backup', owner: 'core', ownerLabel: 'Core', name: 'Sauvegarde Core',
    description: 'Crée les sauvegardes des services. La copie hors hôte attend une sauvegarde complète réussie.',
    enabled: schedule.enabled === true, state: !schedule.enabled ? 'paused' : schedule.scheduleValid === false ? 'attention' : state,
    kind: 'backup', hostLabel: 'Services AgentX', supervisorLabel: 'Core', agentId: null,
    schedule: { type: schedule.anchor === 'interval' ? 'interval' : 'cron', cron: text(schedule.cron, 100),
      timezone: text(schedule.timezone, 80) || 'UTC', minutes: Number(schedule.normalEveryMs || schedule.intervalMs) / 60000 || null },
    nextRunAt: schedule.nextRunAt, lastSuccessAt: iso(instant(schedule.lastSuccessAt)),
    // An attempt without a recorded start cannot light a satellite.
    lastRun: lastAt ? { jobId: 'core:backup', startedAt: lastAt, state, metrics: {} } : null,
    gateType: null, source: {}, controlUrl: '/backup', archived: false
  };
}

function archiveReferences(mirrors) {
  const archives = new Map();
  for (const mirror of mirrors) {
    if (mirror.metadata?.scheduler !== 'openclaw') continue;
    const original = mirror.metadata.originalJobId;
    const nativeId = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(original || '') ? original : null;
    const id = 'openclaw:' + (nativeId || 'archive:' + text(mirror.sourceId, 180));
    if (!archives.has(id)) archives.set(id, {
      id, nativeId, owner: 'openclaw', ownerLabel: 'OpenClaw', name: text(mirror.name, 120),
      description: 'Ancienne projection conservée pour référence.', enabled: false, state: 'archived',
      archived: true, kind: 'archive', schedule: {}, source: {}
    });
  }
  return [...archives.values()];
}

function createAutomationsService({
  operations, env = process.env, composition = () => loadComposition(env), readScopes = () => loadScopes(env),
  readMirrors = () => getAllEntries({ source: 'agentx-system' }),
  readBackup = () => require('./backupSchedulerService').getStatus(), now = Date.now
} = {}) {
  let cached = null;
  async function catalogue(options = {}, live = false) {
    const offset = options.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100000) {
      throw Object.assign(new Error('Invalid history page.'), { status: 400 });
    }
    const [supervisor, backup, mirrors] = await Promise.allSettled([
      Promise.resolve().then(() => live ? operations.peek() : operations.status({ ...options, readOnly: true })),
      Promise.resolve().then(readBackup),
      live ? [] : Promise.resolve().then(readMirrors)
    ]);
    const generated = now();
    const observedAt = iso(generated);
    const available = supervisor.value?.available === true;
    const native = available ? supervisor.value : cached?.snapshot || {};
    const operationsSource = { id: 'operations', label: 'AgentX', available, observedAt: native.observedAt || null };
    operationsSource.stale = sourceTime(operationsSource, generated) === null;
    const operationsAvailable = available && !operationsSource.stale;
    if (operationsAvailable && (!cached || instant(native.observedAt) >= instant(cached.snapshot.observedAt))) {
      cached = { snapshot: native, offset };
    }
    const core = { id: 'core', label: 'Core', available: !!backup.value, stale: !backup.value, observedAt: backup.value ? observedAt : null };
    const sources = [operationsSource, core];
    const nodes = composition()?.data.nodes || [];
    const scopes = readScopes();
    const jobs = [];
    const seen = new Set();
    function add(job, source) {
      if (seen.has(job.id)) return;
      seen.add(job.id);
      jobs.push({ ...job, lastNativeRun: job.lastRun || null, ...placement(job, nodes, scopes), ...observation(job, source, generated) });
    }
    for (const job of native.jobs || []) {
      add({ ...job, owner: 'operations', ownerLabel: 'AgentX', nativeId: job.id, archived: false }, operationsSource);
    }
    for (const row of native.declarations || []) add(declaredJob(row, scopes), operationsSource);
    if (core.available) add(backupJob(backup.value), core);
    const view = { contract: 'agentx.automations/v1', available: available || core.available,
      openclawRetired: true, sources, jobs, observedAt };
    if (live) return view;
    const { patchHosts, declarations, ...snapshot } = native;
    return {
      ...snapshot, ...view, patchCoverage: patchCoverage(patchHosts, operationsAvailable, generated), operationsAvailable,
      history: available || cached?.offset === offset ? native.history || [] : [], historyTotal: native.historyTotal || 0,
      inventory: { rows: [], unavailable: [], ...native.inventory }, supervisor: native.supervisor || {},
      archives: archiveReferences(mirrors.value || []), archiveAvailable: mirrors.status === 'fulfilled'
    };
  }
  return { status: options => catalogue(options), readOnly: () => catalogue({}, true) };
}

module.exports = { createAutomationsService };
