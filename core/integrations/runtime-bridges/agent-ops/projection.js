'use strict';

const { openClawRetired } = require('../../../src/services/openClawRetirement');
const {
  DEFAULT_MANIFEST_MAX_AGE_MS, OPENCLAW_MANIFEST_GENERATOR, OPENCLAW_MANIFEST_SCHEMA_VERSION,
  agentKey, asArray, cleanText, isoFrom, parseAgentRegistry, parseLead, parseOpenClawManifest,
  openClawManifestProvenance, parseScheduled, runtimeInputs, settled, sourceState
} = require('./runtime-inputs');
const fs = require('fs/promises');
const { buildRuntimeLayers } = require('./runtime-layers');
const path = require('path');
const { NEW_MEMBER_TEMPLATE_PATH, buildHandoffs } = require('./handoffs');

const DEFAULT_REPO_ROOT = '/etc/agentx';
const DEFAULT_TIMEOUT_MS = 5_000;
const PIPELINE_LIST_LIMIT = 1_000;
const PIPELINE_LIST_ROUTE = `/api/pipeline/tasks?view=summary&includeDone=true&limit=${PIPELINE_LIST_LIMIT}`;
const ALERT_LIST_LIMIT = 100;
const ALERT_LIST_ROUTE = `/api/alerts?status=active&limit=${ALERT_LIST_LIMIT}&skip=0`;
const PIPELINE_STATUSES = ['queued', 'in_progress', 'review', 'blocked', 'done'];
const PIPELINE_ACTIVE_STATUSES = new Set(['queued', 'in_progress', 'review', 'blocked']);
function humanize(value) {
  return String(value || '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function safeDiagnostic(value, max = 500) {
  const text = cleanText(value)
    .replace(/\b(token|secret|password|authorization)\s*[:=]\s*\S+/gi, '$1=[redacted]');
  return text ? text.slice(0, max) : null;
}

function failedStatus(value) {
  return ['error', 'failed', 'failure'].includes(String(value || '').trim().toLowerCase());
}

function automationHistory(job) {
  const history = asArray(job.history).map((run) => ({
    at: isoFrom(run.atMs ?? run.runAtMs ?? run.startedAtMs ?? run.timestamp ?? run.at),
    status: run.status || run.runStatus || run.result || null,
    durationMs: Number(run.durationMs || run.elapsedMs || 0) || null,
    error: failedStatus(run.status || run.runStatus || run.result)
      ? safeDiagnostic(run.error || run.message)
      : null,
  })).filter((run) => run.at);
  const latestStatus = job.lastRunStatus || job.lastStatus || null;
  const latest = {
    at: isoFrom(job.lastRunAtMs),
    status: latestStatus,
    durationMs: Number(job.lastDurationMs || 0) || null,
    error: failedStatus(latestStatus) || Number(job.consecutiveErrors || 0) > 0
      ? safeDiagnostic(job.lastError || 'Runtime reported an automation failure.')
      : null,
  };
  if (latest.at && !history.some((run) => run.at === latest.at)) history.unshift(latest);
  return history
    .sort((left, right) => new Date(right.at).getTime() - new Date(left.at).getTime())
    .slice(0, 10);
}

async function readText(file) {
  return fs.readFile(file, 'utf8');
}

async function fetchJson(baseUrl, route, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);
  const started = Date.now();
  try {
    const response = await (options.fetchImpl || fetch)(`${baseUrl}${route}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const body = await response.json().catch(() => ({}));
    return {
      ok: response.ok,
      statusCode: response.status,
      body,
      durationMs: Date.now() - started,
      error: response.ok ? null : (body.message || body.error || `HTTP ${response.status}`),
    };
  } catch (error) {
    return { ok: false, statusCode: null, body: null, durationMs: Date.now() - started, error: error.message };
  } finally { clearTimeout(timer); }
}

function pipelineContract(result) {
  if (!result?.ok) {
    return { valid: false, issueCode: null, tasks: [], count: null };
  }
  const body = result.body;
  const data = body?.data;
  const count = data?.count;
  if (body?.status !== 'success' || !data || typeof data !== 'object' || Array.isArray(data)
    || !Array.isArray(data.tasks) || !Number.isInteger(count) || count < 0
    || count !== data.tasks.length) {
    return {
      valid: false,
      issueCode: 'AGENT_OPS_PIPELINE_SCHEMA_INVALID',
      tasks: [],
      count: null
    };
  }
  return { valid: true, issueCode: null, tasks: data.tasks, count };
}

function pipelineTasks(result) {
  return pipelineContract(result).tasks.map((task) => ({
    pipelineId: task?.pipelineId || null,
    title: String(task?.title || '').slice(0, 240),
    service: task?.service || '',
    status: task?.status || null,
    assignee: task?.assignee || null,
    heartbeatAt: task?.heartbeatAt || null,
    epic: String(task?.epic || '').slice(0, 240),
    source: task?.source || null,
    priority: task?.priority != null && Number.isFinite(Number(task.priority)) ? Number(task.priority) : null,
    dependsOn: asArray(task?.dependsOn).slice(0, 20),
    notBefore: task?.notBefore || null,
    dueAt: task?.dueAt || null,
    risk: task?.risk || null,
    planningItemIds: asArray(task?.planningItemIds).slice(0, 20),
    scheduleEntryIds: asArray(task?.scheduleEntryIds).slice(0, 20),
    createdAt: task?.createdAt || null,
    updatedAt: task?.updatedAt || null,
  }));
}

function pipelineCounts(result, tasks) {
  const counts = Object.fromEntries(PIPELINE_STATUSES.map((status) => [status, 0]));
  if (!result?.ok) return { counts, complete: false, basis: 'pipeline source unavailable' };
  const contract = pipelineContract(result);
  if (!contract.valid) {
    return {
      counts,
      complete: false,
      basis: 'pipeline response schema invalid',
      issueCode: contract.issueCode
    };
  }
  const data = result.body.data;
  const aggregate = require('./pipeline-aggregate').pipelineAggregate(data, PIPELINE_STATUSES);
  if (aggregate) return aggregate;
  const legacy = data.summary === undefined && data.evidence === undefined;
  for (const task of tasks) {
    const status = String(task?.status || 'unknown');
    if (/^[a-z][a-z0-9_-]{0,39}$/i.test(status)) counts[status] = (counts[status] || 0) + 1;
  }
  if (!legacy) return { counts, complete: false, basis: 'unverified status aggregation, page rows only',
    issueCode: 'PIPELINE_COUNTS_UNVERIFIED' };
  return {
    counts,
    complete: contract.count < PIPELINE_LIST_LIMIT,
    basis: contract.count < PIPELINE_LIST_LIMIT
      ? 'validated complete pipeline page below the route ceiling'
      : `summary rows capped at ${PIPELINE_LIST_LIMIT}`,
    issueCode: null
  };
}

function mergeAutomations(runtimeJobs, documented) {
  const live = asArray(runtimeJobs).map((job) => {
    const lastStatus = String(job.lastRunStatus || job.lastStatus || '').toLowerCase();
    const lastRun = isoFrom(job.lastRunAtMs);
    const failed = Number(job.consecutiveErrors || 0) > 0 || ['error', 'failed'].includes(lastStatus);
    const health = job.enabled === false ? 'paused'
      : isoFrom(job.runningAtMs) ? 'running'
      : failed ? 'error'
      : !lastRun ? 'unknown'
      : ['ok', 'success'].includes(lastStatus) ? 'healthy'
      : lastStatus === 'skipped' ? 'skipped' : 'unknown';
    return {
      id: job.id || `live-${agentKey(job.name)}`,
      name: job.name || job.id || 'Unnamed automation',
      ownerId: job.agentId || null,
      owner: job.agentId || null,
      cadence: typeof job.schedule === 'string' ? job.schedule : JSON.stringify(job.schedule || {}),
      trigger: 'Official OpenClaw cron',
      purpose: job.description || '',
      source: 'official-openclaw-cli',
      confidence: 'live',
      health,
      enabled: job.enabled !== false,
      lastRun,
      runningSince: isoFrom(job.runningAtMs),
      nextRunAt: isoFrom(job.nextRunAtMs),
      lastStatus: job.lastRunStatus || job.lastStatus || null,
      lastError: failed
        ? safeDiagnostic(job.lastError || 'Runtime reported an automation failure.')
        : null,
      lastDurationMs: safeMetricValue(job.lastDurationMs),
      consecutiveErrors: Number(job.consecutiveErrors || 0),
      history: automationHistory(job),
    };
  });
  const liveEvidence = live.map((item) => `${item.id} ${item.name}`.toLowerCase()).join('\n');
  const unmatched = documented.filter((item) => {
    const source = `${item.source} ${item.trigger}`.toLowerCase();
    return !live.some((liveItem) => source.includes(String(liveItem.id).toLowerCase())
      || source.includes(String(liveItem.name).toLowerCase())
      || liveEvidence.includes(item.name.toLowerCase()));
  });
  return [...live, ...unmatched];
}

function safeIdentifier(value, max = 120) {
  const text = String(value || '').trim().slice(0, max);
  return /^[a-z0-9][a-z0-9_.:-]*$/i.test(text) ? text : null;
}

function safeMetricValue(value) {
  if (typeof value === 'boolean') return value;
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function safeAlertRecord(alert) {
  return {
    id: safeIdentifier(alert?._id || alert?.id, 80),
    ruleId: safeIdentifier(alert?.ruleId, 120),
    severity: safeIdentifier(alert?.severity, 20) || 'unknown',
    status: safeIdentifier(alert?.status, 30) || 'active',
    source: safeIdentifier(alert?.source, 80),
    component: safeIdentifier(alert?.context?.component, 120),
    metric: safeIdentifier(alert?.context?.metric, 120),
    currentValue: safeMetricValue(alert?.context?.currentValue),
    threshold: safeMetricValue(alert?.context?.threshold),
    trend: safeIdentifier(alert?.context?.trend, 40),
    occurrenceCount: Math.max(1, Number(alert?.occurrenceCount) || 1),
    lastOccurrence: isoFrom(alert?.lastOccurrence || alert?.createdAt || alert?.timestamp),
    createdAt: isoFrom(alert?.createdAt),
    localLogRecorded: alert?.delivery?.local_log?.sent === true,
  };
}

function productAlertEvidence(result, ecosystemSnapshot) {
  const response = result?.ok ? result.value : null;
  const body = response?.body;
  const data = body?.data;
  if (response?.ok
    && body?.status === 'success'
    && Array.isArray(data?.alerts)
    && Number.isInteger(Number(data?.total))
    && Number(data.total) >= 0) {
    const total = Number(data.total);
    const records = data.alerts.slice(0, ALERT_LIST_LIMIT).map(safeAlertRecord);
    return {
      available: true,
      degraded: false,
      authority: 'agentx-product-alerts',
      basis: ALERT_LIST_ROUTE,
      activeCount: total,
      returnedCount: records.length,
      countComplete: records.length === total,
      records,
      issueCode: null,
    };
  }

  const records = asArray(ecosystemSnapshot?.alerts).map(safeAlertRecord);
  return {
    available: true,
    degraded: true,
    authority: 'agentx-product-ecosystem-alert-fallback',
    basis: '/api/nerve-center/ecosystem bounded active-alert fallback',
    activeCount: records.length,
    returnedCount: records.length,
    countComplete: false,
    records,
    issueCode: 'AGENT_OPS_ALERT_LIST_UNAVAILABLE',
  };
}

function belongsTo(agent, value) {
  const key = agentKey(value);
  return key === agent.id || key === agent.registryId;
}

function mergeAgents(registryAgents, manifestAgents, runtimeAgents, sessions, automations, tasks, lead, retired) {
  const declared = new Map();
  const listeners = new Set(retired ? runtimeAgents.filter(agent => agent.runtime === 'hermes').map(agent => agentKey(agent.id)) : []);
  const add = (agent, source) => {
    const registryId = agentKey(agent.id);
    let id = registryId;
    // Only a matching HTTP listener can resolve a registry alias. Telegram
    // gateways and CLI profiles have independent identities and evidence.
    if (source === 'agent-registry' && agent.runtime === 'hermes_gateway_api' && !listeners.has(id)) {
      const key = agent.type === 'personal_conversation_runtime' ? 'personal' : id.replace(/^hermes-/, '');
      if (listeners.has(key)) id = key;
    }
    if (!id) return;
    const existing = declared.get(id) || { id, registryId, model: { primary: null, fallbacks: [] } };
    declared.set(id, {
      ...existing,
      ...agent,
      id,
      registryId: existing.registryId || id,
      model: { ...existing.model, ...(agent.model || {}) },
      modelAuthority: agent.model?.primary || asArray(agent.model?.fallbacks).length
        ? source
        : existing.modelAuthority,
      declaredFrom: [...new Set([...(existing.declaredFrom || []), source])],
    });
  };
  for (const agent of registryAgents) {
    if (retired && /openclaw/i.test([agent.id, agent.runtime, agent.type].join(' '))) continue;
    add(agent, 'agent-registry');
  }
  manifestAgents.forEach((agent) => add({ ...agent, runtime: 'openclaw' }, 'openclaw-manifest'));
  for (const agent of runtimeAgents) {
    if (retired) add(agent, 'hermes-profile');
    else add({ ...agent, runtime: 'openclaw', observed: true }, 'openclaw-runtime');
  }

  return [...declared.values()].map((agent) => {
    const id = agentKey(agent.id);
    const ownedAutomations = automations.filter((item) => belongsTo(agent, item.ownerId || item.owner));
    const ownedWork = tasks.filter((item) => belongsTo(agent, item.assignee));
    const ownedSessions = sessions.filter((item) => belongsTo(agent, item.agentId));
    const isLead = belongsTo(agent, lead.heldBy);
    const hermes = agent.runtime === 'hermes';
    const status = isLead && !hermes ? 'lead' : agent.observed ? 'observed'
      : hermes || agent.runtime === 'openclaw' ? 'unobserved' : 'registered';
    const displayName = agent.identity?.name || agent.name || agent.persona || (id === 'main' && !retired ? 'Nestor' : humanize(id));
    return {
      id,
      registryId: agent.registryId,
      name: displayName,
      type: agent.type || (agent.runtime === 'openclaw' ? 'openclaw_agent' : 'agent'),
      runtime: agent.runtime || null,
      status,
      isLead,
      responsibility: agent.boundary || agent.responsibility || `${humanize(agent.type || 'agent')} operating role.`,
      owns: asArray(agent.owns),
      model: {
        primary: agent.model?.primary || agent.model?.current_primary || null,
        fallbacks: asArray(agent.model?.fallbacks),
        source: agent.modelAuthority || (agent.observed && !retired ? 'openclaw-runtime' : 'not declared'),
      },
      automationCount: ownedAutomations.length,
      workCount: ownedWork.length,
      blockedWorkCount: ownedWork.filter((item) => item.status === 'blocked').length,
      sessionCount: ownedSessions.length,
      lastSessionAt: ownedSessions.map((item) => isoFrom(item.updatedAt)).filter(Boolean).sort().reverse()[0] || null,
      observedFrom: agent.observed ? hermes ? 'Hermes profile /health' : 'official OpenClaw evidence' : agent.declaredFrom?.join(', '),
      confidence: agent.observed ? 'live' : 'configured',
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
}

function buildResponsibilities(agents, automations, tasks, capabilities) {
  const lanes = agents.map((agent) => {
    const ownedAutomations = automations.filter((item) => belongsTo(agent, item.ownerId || item.owner));
    const ownedWork = tasks.filter((item) => belongsTo(agent, item.assignee));
    const signalCount = ownedAutomations.length + ownedWork.length;
    return {
      agentId: agent.registryId,
      name: agent.name,
      status: agent.status,
      responsibility: agent.responsibility,
      scopes: agent.owns,
      automations: ownedAutomations.map((item) => ({ id: item.id, name: item.name, status: item.health })),
      work: ownedWork.map((item) => ({ id: item.pipelineId, name: item.title, status: item.status })),
      signalCount,
      blockedCount: ownedWork.filter((item) => item.status === 'blocked').length,
      load: signalCount > 6 ? 'high' : signalCount > 2 ? 'medium' : 'low',
    };
  });
  const unassigned = [
    ...automations.filter((item) => !item.ownerId && !item.owner).map((item) => ({ kind: 'automation', name: item.name, owner: 'none' })),
    ...tasks.filter((item) => !item.assignee).map((item) => ({ kind: 'work', name: `#${item.pipelineId} ${item.title}`, owner: 'none' })),
  ];
  const totalSignals = automations.length + tasks.length;
  const attributedSignals = totalSignals - unassigned.length;
  return {
    summary: {
      totalSignals,
      attributedSignals,
      coveragePct: totalSignals ? Math.round((attributedSignals / totalSignals) * 100) : 100,
      unassignedSignals: unassigned.length,
      duplicateScopes: 0,
      agentsWithoutSignals: lanes.filter((lane) => lane.signalCount === 0).length,
    },
    lanes,
    unassigned: unassigned.slice(0, 40),
    duplicateScopes: [],
    capabilities,
  };
}

function buildActivity(automations, tasks, sessions, sources) {
  const items = [];
  for (const item of automations) if (item.lastRun) items.push({
    id: `automation-${item.id}-${item.lastRun}`,
    kind: 'automation', targetId: item.id, ownerId: item.ownerId,
    title: `${item.name} · ${item.lastStatus || item.health}`,
    detail: item.lastError || (item.lastDurationMs ? `Completed in ${item.lastDurationMs} ms.` : 'Runtime receipt recorded.'),
    evidence: item.source, status: item.health, timestamp: item.lastRun,
  });
  for (const task of tasks) if (task.updatedAt) items.push({
    id: `work-${task.pipelineId}-${task.updatedAt}`,
    kind: 'work', targetId: task.pipelineId, ownerId: task.assignee,
    title: `#${task.pipelineId} ${task.title}`,
    detail: `${humanize(task.status)}${task.epic ? ` · ${task.epic}` : ''}`,
    evidence: 'Mongo pipeline', status: task.status, timestamp: task.updatedAt,
  });
  for (const [index, session] of sessions.entries()) if (session.updatedAt) items.push({
    id: `session-${index}-${session.updatedAt}`,
    kind: 'session', targetId: session.agentId, ownerId: session.agentId,
    title: `${humanize(session.agentId || 'OpenClaw')} session`,
    detail: `${session.model || session.configuredModel || 'model unknown'} · ${Number(session.totalTokens || 0).toLocaleString()} tokens`,
    evidence: 'official OpenClaw CLI', status: session.abortedLastRun ? 'error' : 'observed', timestamp: session.updatedAt,
  });
  for (const [id, source] of Object.entries(sources)) if (source.status !== 'ok') items.push({
    id: `source-${id}`, kind: 'source', targetId: id, ownerId: null,
    title: `${humanize(id)} source is ${source.status}`,
    detail: asArray(source.issues)[0] || 'Source evidence is incomplete.',
    evidence: source.authority || 'projection', status: source.status, timestamp: new Date().toISOString(),
  });
  items.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
  return { items: items.slice(0, 150), counts: items.reduce((out, item) => ({ ...out, [item.kind]: (out[item.kind] || 0) + 1 }), {}) };
}

const SUPPORTED_ECOSYSTEM_SNAPSHOT_SCHEMAS = new Set([1, 2]);

function requireEcosystemSnapshot(result) {
  const response = result?.ok ? result.value : null;
  const body = response?.body;
  const snapshot = body?.data;
  if (!response?.ok) {
    const reason = safeDiagnostic(result?.error || response?.error || `HTTP ${response?.statusCode || 'unavailable'}`);
    const error = new Error(`Required AgentX ecosystem snapshot is unavailable: ${reason || 'request failed'}`);
    error.code = 'AGENT_OPS_ECOSYSTEM_UNAVAILABLE';
    error.statusCode = 503;
    throw error;
  }
  const schemaVersion = snapshot?.schemaVersion;
  const v2EvidenceTrust = snapshot?.evidenceTrust;
  if (body?.status !== 'success'
    || !SUPPORTED_ECOSYSTEM_SNAPSHOT_SCHEMAS.has(schemaVersion)
    || snapshot?.authority !== 'agentx-product'
    || snapshot?.readOnly !== true
    || !snapshot?.health
    || !['ok', 'degraded'].includes(snapshot.health.status)
    || !Number.isInteger(snapshot.health.configuredHosts)
    || !Number.isInteger(snapshot.health.onlineHosts)
    || !Number.isInteger(snapshot.health.observedModels)
    || !Array.isArray(snapshot?.cluster)
    || !Array.isArray(snapshot?.alerts)
    || !snapshot?.routing
    || !snapshot?.routingConfig
    || (schemaVersion === 2 && (
      v2EvidenceTrust?.schemaVersion !== 1
      || !['verified', 'inconsistent', 'stale', 'partial', 'contradictory'].includes(v2EvidenceTrust?.status)
      || v2EvidenceTrust?.operationalStatus !== snapshot.health.status
      || v2EvidenceTrust?.contradictionBudget?.allowed !== 0
      || typeof v2EvidenceTrust?.contradictionBudget?.withinBudget !== 'boolean'
    ))) {
    const error = new Error('Required AgentX ecosystem snapshot failed contract validation');
    error.code = 'AGENT_OPS_ECOSYSTEM_INVALID';
    error.statusCode = 503;
    throw error;
  }
  return snapshot;
}

async function buildAgentOpsProjection(options = {}) {
  const repoRoot = options.repoRoot || process.env.AGENTX_INSTANCE_ROOT || process.env.AGENTX_REPO_ROOT || DEFAULT_REPO_ROOT;
  const coreBaseUrl = String(options.coreBaseUrl || `http://127.0.0.1:${process.env.PORT || 3080}`).replace(/\/$/, '');
  const read = options.readText || readText;
  const get = options.fetchJson || ((route) => fetchJson(coreBaseUrl, route, options));
  const now = options.now || (() => new Date());

  const retired = openClawRetired(options.env);
  const registryInput = await settled('registry', read(path.join(repoRoot, 'config/agent-registry.yml')));
  const [runtime, leadInput, pipeline, ecosystem, alerts, budget, hermes, newMemberInput] = await Promise.all([
    runtimeInputs({ retired, options, read, repoRoot, now }),
    settled('lead', read(path.join(repoRoot, 'LEAD.md'))),
    settled('pipeline', get(PIPELINE_LIST_ROUTE)),
    settled('ecosystem', get('/api/nerve-center/ecosystem')),
    settled('alerts', get(ALERT_LIST_ROUTE)),
    settled('budget', get('/api/budget/status')),
    settled('hermes', get('/api/hermes/status')),
    settled('newMember', Promise.resolve().then(() => read(path.join(repoRoot, NEW_MEMBER_TEMPLATE_PATH)))), // optional instance file
  ]);

  const registryAgents = registryInput.ok ? parseAgentRegistry(registryInput.value) : [];
  const lead = leadInput.ok ? parseLead(leadInput.value) : { heldBy: 'none', since: null, notes: '' };
  const ecosystemSnapshot = requireEcosystemSnapshot(ecosystem);
  const alertEvidence = productAlertEvidence(alerts, ecosystemSnapshot);
  const budgetStatus = budget.value?.body?.data || budget.value?.body || {};
  const cloudRequests = Math.max(0, Number(budgetStatus.cloud_requests) || 0);
  const cloudHealth = cleanText(budgetStatus.cloud_health).slice(0, 24) || 'unknown';
  const cloudObservability = cleanText(budgetStatus.cloud_spend_observability).slice(0, 40) || 'unknown';
  const pipelineEvidence = pipelineContract(pipeline.value);
  const tasks = pipeline.ok && pipelineEvidence.valid ? pipelineTasks(pipeline.value) : [];
  const pipelineCountEvidence = pipelineCounts(pipeline.value, tasks);
  const { runtimeEvidence, sessions, documented, manifestAgents } = runtime;
  const automations = runtime.jobs || mergeAutomations(runtime.runtimeJobs, documented);
  const agents = mergeAgents(registryAgents, manifestAgents, asArray(runtimeEvidence.agents), sessions, automations, tasks, lead, retired);

  const pipelineOk = pipeline.ok && pipelineEvidence.valid;
  const hermesOk = hermes.ok && hermes.value?.ok;
  const hermesGateway = hermes.value?.body?.gateway || {};
  const hermesReady = hermesOk && hermesGateway.running === true && hermesGateway.freshness?.fresh === true;
  const hermesIssues = [
    hermes.error,
    hermes.value?.error,
    hermesGateway.freshness?.fresh === false ? hermesGateway.freshness.reason : null
  ];
  const sources = {
    registry: sourceState(registryInput.ok ? 'ok' : 'degraded', 'config/agent-registry.yml', registryInput.durationMs, [registryInput.error]),
    ...runtime.sources,
    pipeline: sourceState(pipelineOk ? 'ok' : 'degraded', PIPELINE_LIST_ROUTE, pipeline.durationMs, [
      pipeline.error,
      pipeline.value?.error,
      pipelineEvidence.issueCode
    ]),
    hermes: sourceState(hermesReady ? 'ok' : 'degraded', '/api/hermes/status', hermes.durationMs, hermesIssues),
    ecosystem: sourceState('ok', '/api/nerve-center/ecosystem · agentx-product', ecosystem.durationMs),
    alerts: sourceState(
      alertEvidence.degraded ? 'degraded' : 'ok',
      alertEvidence.authority,
      alerts.durationMs,
      [alertEvidence.issueCode]
    ),
  };
  const counts = pipelineCountEvidence.counts;
  const activeTasks = tasks.filter((task) => PIPELINE_ACTIVE_STATUSES.has(task.status));
  const capabilities = [
    { id: 'nerve-center', name: 'Nerve Center', responsibility: 'Host, model, routing, inference, alert, and RAG posture.', service: 'core', ui: '/nerve-center' },
    { id: 'pipeline', name: 'AgentX Pipeline', responsibility: 'Mongo-owned work is canonical; the legacy Leantime board is currently disconnected.', service: 'core', ui: '/pipeline' },
    { id: 'memory-review', name: 'Memory Review', responsibility: 'Approval-first ecosystem memory governance.', service: 'core', ui: '/memory-review' },
  ];
  const responsibilities = buildResponsibilities(agents, automations, activeTasks, capabilities);
  const warnings = [];
  for (const [id, source] of Object.entries(sources)) if (source.status !== 'ok') warnings.push({
    id: `source-${id}`, type: 'source', severity: source.status === 'error' ? 'critical' : 'warning',
    title: `${humanize(id)} evidence is ${source.status}`,
    detail: source.issues[0] || 'The projection is using partial evidence.',
    impact: 'The cockpit remains available, but this slice may be incomplete.',
    source: source.authority, action: { kind: 'trace-sources' },
  });
  for (const item of automations.filter((entry) => ['error', 'unknown'].includes(entry.health))) warnings.push({
    id: `automation-${item.id}`, type: item.health === 'error' ? 'automation-error' : 'automation-unverified',
    severity: item.health === 'error' ? 'critical' : 'warning', ownerId: item.ownerId,
    title: item.health === 'error' ? `${item.name} is failing` : `${item.name} has no verified run result`,
    detail: item.lastError || item.lastStatus || 'No completed run result is available from the runtime.',
    impact: 'Scheduled delivery may be delayed.', source: item.source,
    action: { kind: 'inspect-automation', targetId: item.id },
  });
  const blocked = activeTasks.filter((task) => task.status === 'blocked');
  if (counts.blocked) warnings.push({
    id: 'blocked-work', type: 'blocked-work', severity: 'warning', title: `${counts.blocked} pipeline item${counts.blocked === 1 ? '' : 's'} blocked`,
    detail: blocked.slice(0, 3).map((task) => `#${task.pipelineId} ${task.title}`).join(' · '),
    impact: 'Delivery is waiting on evidence, authority, or an external condition.', source: 'Mongo pipeline',
    action: { kind: 'open-preset', tab: 'work', preset: 'work:blocked' },
  });
  if (!budget.ok || budget.value?.ok === false) warnings.push({
    id: 'budget-evidence', type: 'budget-evidence', severity: 'warning',
    title: 'LLM budget evidence is unavailable',
    detail: safeDiagnostic(budget.error || budget.value?.error || `HTTP ${budget.value?.statusCode || 'unavailable'}`),
    impact: 'Cloud spend and attribution cannot be assessed from current evidence.', source: '/api/budget/status',
    action: { kind: 'open-link', href: '/analytics' },
  });
  else if (cloudRequests > 0 && ['none-recorded', 'unknown'].includes(cloudObservability)) warnings.push({
    id: 'cloud-attribution', type: 'cloud-attribution', severity: 'warning',
    title: 'Cloud LLM attribution is incomplete',
    detail: `${cloudRequests} cloud call${cloudRequests === 1 ? '' : 's'} lack per-call spend attribution.`,
    impact: 'Recorded zero spend must not be interpreted as proof of zero cost.', source: '/api/budget/status',
    action: { kind: 'open-link', href: '/analytics' },
  });
  if (['yellow', 'red'].includes(cloudHealth)) warnings.push({
    id: 'cloud-budget', type: 'cloud-budget', severity: 'warning',
    title: cloudHealth === 'red' ? 'Cloud LLM budget needs attention' : 'Cloud LLM budget is approaching its policy line',
    detail: `${cloudRequests} attributed cloud call${cloudRequests === 1 ? '' : 's'} in ${cleanText(budgetStatus.period).slice(0, 24) || '24h'}.`,
    impact: 'Review attributed cloud calls before approving further escalation.', source: '/api/budget/status',
    action: { kind: 'open-link', href: '/analytics' },
  });

  const observedAgents = agents.filter((agent) => retired ? agent.confidence === 'live' : ['lead', 'observed'].includes(agent.status)).length;
  const observedAutomations = automations.filter((item) => item.confidence === 'live').length;
  const generatedAt = now().toISOString();
  return {
    schemaVersion: 5,
    openclawRetired: retired,
    generatedAt,
    readOnly: true,
    authority: 'aio-ops-runtime-bridges',
    lead,
    summary: {
      registeredAgents: agents.length,
      activeAgents: agents.filter((agent) => agent.status !== 'superseded').length,
      runtimeAgents: agents.filter((agent) => agent.runtime).length,
      observedAgents,
      automations: automations.length,
      observedAutomations,
      openWork: [...PIPELINE_ACTIVE_STATUSES].reduce((sum, status) => sum + counts[status], 0),
      blockedWork: counts.blocked,
    },
    coverage: {
      agents: { registered: agents.length, observed: observedAgents, runtimeUnobserved: agents.filter((agent) => agent.status === 'unobserved').length },
      automations: { documented: documented.length, observed: observedAutomations, documentedOnly: automations.filter((item) => item.confidence === 'documented').length, observedOnly: Math.max(0, observedAutomations - documented.length) },
    },
    sources,
    runtimeLayers: buildRuntimeLayers(ecosystemSnapshot, retired ? null : runtimeEvidence,
      sources.hermesProfiles?.status === 'degraded' ? 'degraded' : sources.hermes.status),
    handoffs: buildHandoffs(sources.openclaw?.status || 'retired', newMemberInput),
    warnings,
    utilization: {
      period: cleanText(budgetStatus.period).slice(0, 24) || '24h',
      localRequests: Math.max(0, Number(budgetStatus.local_requests) || 0),
      localTokens: Math.max(0, Number(budgetStatus.local_tokens) || 0),
      localHealth: cleanText(budgetStatus.budget_health).slice(0, 24) || 'unknown',
      localUsageRatio: Math.max(0, Number(budgetStatus.usage_ratio) || 0),
      cloudRequests,
      cloudTokens: Math.max(0, Number(budgetStatus.cloud_tokens) || 0),
      cloudHealth,
      cloudObservability,
      authority: '/api/budget/status'
    },
    alertEvidence,
    agents,
    automations,
    work: {
      counts,
      countsComplete: pipelineCountEvidence.complete,
      countsBasis: pipelineCountEvidence.basis,
      countsObservedAt: pipelineCountEvidence.observedAt,
      rowsComplete: pipelineCountEvidence.rowsComplete ?? pipelineCountEvidence.complete,
      countScope: 'all pipeline statuses',
      active: activeTasks,
      recent: tasks.slice().sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 50)
    },
    capabilities,
    responsibilities,
    activity: buildActivity(automations, tasks, sessions, sources),
    links: {
      nerveCenter: '/nerve-center',
      pipeline: '/pipeline',
      leantime: String(process.env.LEANTIME_BASE_URL || '').replace(/\/$/, '') || null,
      openclaw: retired ? null : '/api/openclaw/control-launch/overview',
      dsh: process.env.DSH_STUDIO_PUBLIC_URL ? '/api/dsh/control-launch' : null,
    },
  };
}

module.exports = {
  ALERT_LIST_LIMIT,
  ALERT_LIST_ROUTE,
  DEFAULT_MANIFEST_MAX_AGE_MS,
  OPENCLAW_MANIFEST_GENERATOR,
  OPENCLAW_MANIFEST_SCHEMA_VERSION,
  SUPPORTED_ECOSYSTEM_SNAPSHOT_SCHEMAS,
  agentKey,
  buildAgentOpsProjection,
  fetchJson,
  mergeAutomations,
  parseAgentRegistry,
  parseLead,
  parseOpenClawManifest,
  openClawManifestProvenance,
  parseScheduled,
  pipelineCounts,
  pipelineContract,
  pipelineTasks,
  productAlertEvidence,
  requireEcosystemSnapshot,
};
