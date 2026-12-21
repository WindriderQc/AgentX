'use strict';

const path = require('path');
const { getHermesProfileEvidence, operationsEvidence } = require('./native-supervision');

const DEFAULT_MANIFEST_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const OPENCLAW_MANIFEST_SCHEMA_VERSION = 2;
const OPENCLAW_MANIFEST_GENERATOR = 'agentx-core/openclawAgentInventoryService';

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function cleanText(value) {
  return String(value || '')
    .replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1')
    .replace(/<br\s*\/?>/gi, ' · ')
    .replace(/[`*_]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function scalar(value) {
  const text = String(value || '').trim().replace(/\s+#.*$/, '').trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1);
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null') return null;
  return text;
}

function agentKey(value) {
  return String(value || '').trim().toLowerCase().replace(/[_\s]+/g, '-').replace(/[^a-z0-9-]/g, '');
}

function isoFrom(value) {
  if (value === null || value === undefined || value === '') return null;
  const date = typeof value === 'number' || /^\d+$/.test(String(value))
    ? new Date(Number(value))
    : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

async function settled(label, work) {
  const started = Date.now();
  try {
    const value = await work;
    return { label, ok: true, value, durationMs: Date.now() - started, error: null };
  } catch (error) {
    return { label, ok: false, value: null, durationMs: Date.now() - started, error: error.message };
  }
}

function sourceState(status, authority, durationMs, issues = []) {
  return { status, authority, durationMs, issues: asArray(issues).filter(Boolean) };
}

function parseAgentRegistry(source) {
  const agents = [];
  let inAgents = false;
  let current = null;
  let list = null;
  let inModel = false;

  for (const rawLine of String(source || '').split(/\r?\n/)) {
    if (/^agents:\s*$/.test(rawLine)) { inAgents = true; continue; }
    if (inAgents && /^\S/.test(rawLine) && !/^agents:/.test(rawLine)) break;
    if (!inAgents || /^\s*#/.test(rawLine)) continue;

    const start = rawLine.match(/^  ([a-z0-9_]+):\s*$/i);
    if (start) {
      current = { id: start[1], owns: [], defaultScope: [], model: { primary: null, fallbacks: [] } };
      agents.push(current);
      list = null;
      inModel = false;
      continue;
    }
    if (!current) continue;

    const property = rawLine.match(/^    ([a-z0-9_]+):(?:\s*(.*))?$/i);
    if (property) {
      const [, key, rawValue = ''] = property;
      list = ['owns', 'default_scope'].includes(key) ? key : null;
      inModel = key === 'model';
      if (rawValue) {
        if (key === 'default_scope') current.defaultScope = [scalar(rawValue)];
        else if (key !== 'model') current[key] = scalar(rawValue);
      }
      continue;
    }
    const modelProperty = inModel && rawLine.match(/^      (primary|current_primary|fallbacks):(?:\s*(.*))?$/);
    if (modelProperty) {
      const [, key, rawValue = ''] = modelProperty;
      if (key === 'fallbacks') list = 'model_fallbacks';
      else if (rawValue && !current.model.primary) current.model.primary = scalar(rawValue);
      continue;
    }
    const item = rawLine.match(/^      -\s+(.+)$/);
    const nestedItem = rawLine.match(/^        -\s+(.+)$/);
    if (item && list === 'owns') current.owns.push(scalar(item[1]));
    else if (item && list === 'default_scope') current.defaultScope.push(scalar(item[1]));
    else if (nestedItem && list === 'model_fallbacks') current.model.fallbacks.push(scalar(nestedItem[1]));
  }
  return agents;
}

function parseOpenClawManifest(source) {
  const agents = [];
  let inAgents = false;
  let current = null;
  let section = null;
  let list = null;
  for (const rawLine of String(source || '').split(/\r?\n/)) {
    if (/^agents:\s*$/.test(rawLine)) { inAgents = true; continue; }
    if (inAgents && /^\S/.test(rawLine)) break;
    if (!inAgents) continue;
    const start = rawLine.match(/^  - id:\s*(.+)$/);
    if (start) {
      current = { id: scalar(start[1]), name: null, active: true, default: false, model: { primary: null, fallbacks: [] } };
      agents.push(current);
      section = null;
      list = null;
      continue;
    }
    if (!current) continue;
    const top = rawLine.match(/^    (name|active|default):\s*(.+)$/);
    if (top) { current[top[1]] = scalar(top[2]); continue; }
    const sectionStart = rawLine.match(/^    (identity|model):\s*$/);
    if (sectionStart) { section = sectionStart[1]; list = null; continue; }
    const item = rawLine.match(/^        -\s+(.+)$/);
    if (item && list === 'fallbacks') { current.model.fallbacks.push(scalar(item[1])); continue; }
    const nested = rawLine.match(/^      (name|primary|fallbacks):(?:\s*(.*))?$/);
    if (!nested) continue;
    const [, key, rawValue = ''] = nested;
    if (section === 'identity' && key === 'name' && rawValue) current.name = scalar(rawValue);
    if (section === 'model' && key === 'primary' && rawValue) current.model.primary = scalar(rawValue);
    if (section === 'model' && key === 'fallbacks') list = 'fallbacks';
  }
  return agents;
}

function openClawManifestProvenance(source, { now = new Date(), maxAgeMs = DEFAULT_MANIFEST_MAX_AGE_MS } = {}) {
  const generatedAt = isoFrom(scalar(String(source || '').match(/^generated_at:\s*(.+)$/m)?.[1] || ''));
  const generatedBy = scalar(String(source || '').match(/^generated_by:\s*(.+)$/m)?.[1] || '') || null;
  const schemaVersion = Number(String(source || '').match(/^schema_version:\s*(\d+)\s*$/m)?.[1] || 0) || null;
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const generatedMs = generatedAt ? new Date(generatedAt).getTime() : NaN;
  const ageMs = Number.isFinite(generatedMs) && Number.isFinite(nowMs) ? nowMs - generatedMs : null;
  let status = 'fresh';
  const issues = [];
  if (!generatedAt
      || generatedBy !== OPENCLAW_MANIFEST_GENERATOR
      || schemaVersion !== OPENCLAW_MANIFEST_SCHEMA_VERSION) {
    status = 'invalid';
    issues.push('OPENCLAW_MANIFEST_PROVENANCE_INVALID');
  } else if (ageMs < -5 * 60 * 1000) {
    status = 'invalid';
    issues.push('OPENCLAW_MANIFEST_TIMESTAMP_IN_FUTURE');
  } else if (ageMs > maxAgeMs) {
    status = 'stale';
    issues.push('OPENCLAW_MANIFEST_STALE');
  }
  return {
    status,
    usable: status === 'fresh',
    schemaVersion,
    generatedAt,
    generatedBy,
    ageMs,
    maxAgeMs,
    authority: 'config/openclaw-agent-manifest.yml',
    issues
  };
}

function parseLead(source) {
  const heldBy = String(source || '').match(/^held_by:\s*(\S*)/m)?.[1] || 'none';
  const since = String(source || '').match(/^since:\s*(\S*)/m)?.[1] || null;
  const notes = String(source || '').match(/^notes:\s*(.+)$/m)?.[1] || '';
  return { heldBy, since: isoFrom(since), notes: scalar(notes) };
}

function parseScheduled(source) {
  const lines = String(source || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^## Active\s*$/.test(line));
  if (start < 0) return [];
  const rows = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^##\s/.test(line)) break;
    if (!/^\|/.test(line) || /^\|\s*(?:---|What\s*\|)/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map(cleanText);
    if (cells.length !== 6) continue;
    const [name, cadence, owner, trigger, purpose, sourceRef] = cells;
    rows.push({
      id: `documented-${agentKey(name)}`,
      name, cadence, owner, trigger, purpose, source: sourceRef,
      ownerId: inferOwnerId(owner, trigger),
      confidence: 'documented',
      health: 'documented',
      enabled: true,
      lastRun: null,
      nextRunAt: null,
      lastStatus: null,
      lastError: null,
    });
  }
  return rows;
}

function inferOwnerId(owner, trigger) {
  const text = `${owner} ${trigger}`.toLowerCase();
  for (const [needle, id] of [
    ['clawdx', 'clawdx-worker'],
    ['leadx', 'leadx'], ['openclaw `main`', 'main'], ['nestor', 'main'], ['secretary', 'main'],
    ['hermes', 'hermes'], ['codex', 'codex'], ['agentx-core', 'agentx-core']
  ]) if (text.includes(needle)) return id;
  return null;
}

async function runtimeInputs({ retired, options, read, repoRoot, now }) {
  if (retired) {
    const [operations, profiles] = await Promise.all([
      settled('operations', Promise.resolve().then(() => options.operationsSnapshot?.())),
      settled('profiles', Promise.resolve().then(() => options.getHermesProfileEvidence
        ? options.getHermesProfileEvidence() : getHermesProfileEvidence({ env: options.env }))),
    ]);
    const native = operationsEvidence(operations.value, now());
    return {
      jobs: native.jobs, runtimeEvidence: { agents: profiles.value?.agents || [] },
      manifestAgents: [], sessions: [], documented: [],
      sources: {
        operations: sourceState(native.issues.length ? 'degraded' : 'ok', 'AgentX Operations', operations.durationMs, native.issues),
        hermesProfiles: sourceState(profiles.value?.available ? 'ok' : 'degraded', 'Hermes profile /health', profiles.durationMs,
          profiles.value?.issues || ['Hermes profile evidence unavailable.'])
      }
    };
  }

  const [manifestInput, scheduledInput, openclaw] = await Promise.all([
    settled('manifest', read(path.join(repoRoot, 'config/openclaw-agent-manifest.yml'))),
    settled('schedules', read(path.join(repoRoot, 'SCHEDULED.md'))),
    settled('openclaw', options.getOpenClawRuntimeEvidence ? options.getOpenClawRuntimeEvidence() : Promise.resolve(options.openclawEvidence || null)),
  ]);
  const manifestProvenance = manifestInput.ok
    ? openClawManifestProvenance(manifestInput.value, {
      now: now(),
      maxAgeMs: Number(options.manifestMaxAgeMs || process.env.AGENTX_OPENCLAW_MANIFEST_MAX_AGE_MS)
        || DEFAULT_MANIFEST_MAX_AGE_MS
    })
    : {
      status: 'unavailable', usable: false, schemaVersion: null, generatedAt: null,
      generatedBy: null, ageMs: null, maxAgeMs: DEFAULT_MANIFEST_MAX_AGE_MS,
      authority: 'config/openclaw-agent-manifest.yml', issues: [manifestInput.error]
    };
  const manifestAgents = manifestProvenance.usable ? parseOpenClawManifest(manifestInput.value) : [];
  const documented = scheduledInput.ok ? parseScheduled(scheduledInput.value) : [];
  const runtimeEvidence = openclaw.value || { source: { degraded: true, issues: [openclaw.error || 'OpenClaw evidence unavailable'] }, agents: [], cron: { jobs: [] }, status: { sessions: { recent: [] }, online: false } };
  const runtimeJobs = asArray(runtimeEvidence.cron?.jobs);
  const sessions = asArray(runtimeEvidence.status?.sessions?.recent);
  const openclawIssues = [...asArray(runtimeEvidence.source?.issues), ...asArray(runtimeEvidence.knownGaps).map((gap) => gap.detail)];
  const sources = {
    manifest: {
      ...sourceState(
        manifestProvenance.usable ? 'ok' : 'degraded',
        manifestProvenance.authority,
        manifestInput.durationMs,
        manifestProvenance.issues
      ),
      provenance: {
        schemaVersion: manifestProvenance.schemaVersion,
        generatedAt: manifestProvenance.generatedAt,
        generatedBy: manifestProvenance.generatedBy
      },
      freshness: {
        status: manifestProvenance.status,
        ageMs: manifestProvenance.ageMs,
        maxAgeMs: manifestProvenance.maxAgeMs
      },
      usedForAgentModels: manifestProvenance.usable
    },
    schedules: sourceState(scheduledInput.ok ? 'ok' : 'degraded', 'SCHEDULED.md Active table', scheduledInput.durationMs, [scheduledInput.error]),
    openclaw: sourceState(runtimeEvidence.source?.degraded ? 'degraded' : 'ok', runtimeEvidence.authority || 'official-openclaw-cli', openclaw.durationMs, openclawIssues),
  };
  return { manifestAgents, documented, runtimeEvidence, runtimeJobs, sessions, sources };
}

module.exports = {
  DEFAULT_MANIFEST_MAX_AGE_MS, OPENCLAW_MANIFEST_GENERATOR, OPENCLAW_MANIFEST_SCHEMA_VERSION,
  agentKey, asArray, cleanText, isoFrom, parseAgentRegistry, parseLead, parseOpenClawManifest,
  openClawManifestProvenance, parseScheduled, runtimeInputs, settled, sourceState
};
