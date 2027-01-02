'use strict';

const { readVerifiedTurn } = require('./hermesVoiceDelivery');
const { nativeContent, failed } = require('./hermesMediaDelivery');

const toolKind = name => /^(?:mcp__agentx_core__|mcp_agentx_core_)(network_devices|ecosystem_snapshot)$/.exec(name)?.[1];
const count = n => Number.isSafeInteger(n) && n >= 0;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString();
const statuses = ['queued', 'in_progress', 'review', 'blocked', 'done'];

function extract(kind, data) {
  if (!data || failed(data)) return null;
  if (kind === 'network_devices') {
    const { total, online } = data.counts || {};
    const at = timestamp(data.lastScanAt);
    if (!at || !count(total) || !count(online) || online > total || typeof data.stale !== 'boolean') return null;
    return { at, total, online, stale: data.stale, partial: data.coverage?.status !== 'complete' };
  }
  const { pipeline } = data;
  const source = data.mode === 'pipeline' ? data.pipelineSource : data.sources?.pipeline;
  const at = timestamp(pipeline?.countsObservedAt || data.generatedAt);
  if (data.authority !== 'aio-ops-runtime-bridges' || data.schemaVersion !== 5 || data.readOnly !== true
      || source?.status !== 'ok' || source.authority !== 'mongodb-pipeline-api'
      || !at || pipeline?.countScope !== 'all-pipeline-statuses' || typeof pipeline.countsComplete !== 'boolean'
      || !statuses.every(s => count(pipeline.counts?.[s]))) return null;
  return { at, partial: !pipeline.countsComplete, ...Object.fromEntries(statuses.map(s => [s, pipeline.counts[s]])) };
}

// Only named numeric fields leave the verified run. A failed, ambiguous or
// truncated read must never turn into zero, or into a previous run's figures.
async function verifiedCounts(http, state, receipt, signal) {
  const receipts = state.toolReceipts || [];
  if (!receipts.some(r => toolKind(r.tool) || r.tool === 'tool_call') || receipts.some(r => r.runId !== state.runId || r.status !== 'completed')) return;
  const turn = await readVerifiedTurn(http, state, receipt, signal);
  if (!turn || signal?.aborted) return;
  const facts = {};
  for (const { name, row } of turn.results) {
    const kind = toolKind(name);
    if (!kind) continue;
    if (kind in facts || row.content_truncated || failed(row) || row.name && row.name !== name) return;
    try {
      const body = nativeContent(row.content, name);
      if (!body || failed(body) || body.content || body.structuredContent) return;
      const data = typeof body.result === 'string' ? JSON.parse(body.result) : body.result ?? body;
      facts[kind] = extract(kind, data);
    } catch { return; }
  }
  if (Object.values(facts).some(Boolean)) return facts;
}

module.exports = { verifiedCounts };
