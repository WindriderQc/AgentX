'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { getHermesProfileEvidence, operationsEvidence } = require('../agent-ops/native-supervision');
const { createAioOpsEvidenceService } = require('../evidence-service');
const { runtimePanelStatus } = require('../../../surfaces/household/panel-status');
const { codingSshCommand, credentialHostTarget, operationsSshCommand } = require('../host-ssh');
const { openClawRetired } = require('../../../src/services/openClawRetirement');

const env = {
  AGENTX_OPENCLAW_RETIRED: 'true',
  AGENTX_TEAM_HERMES_JSON: JSON.stringify({main: {profile: 'main', token: 'secret-main', url: 'http://main.internal'}}),
  HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND: 'hermes', HOUSEHOLD_HERMES_URL: 'http://personal.internal',
  HOUSEHOLD_HERMES_TOKEN: 'secret-personal',
  HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'hermes', HOUSEHOLD_FAMILY_HERMES_URL: 'http://127.0.0.1:8008',
  HOUSEHOLD_FAMILY_HERMES_TOKEN: 'secret-family-auth', HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN: 'secret-provider-auth',
  HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true'
};

test('health probes target only bound listeners and never send credentials or follow redirects', async () => {
  const calls = [];
  const fetch = async (url, options) => {
    calls.push([url, options.redirect, options.headers]);
    if (url.includes('personal')) throw new Error('secret internal address');
    return { ok: true, json: async () => ({ platform: url.includes('main') ? 'different' : 'hermes-agent', status: 'ok' }) };
  };
  const result = await getHermesProfileEvidence({ env, fetch });
  assert.deepEqual(calls, ['http://personal.internal/health', 'http://127.0.0.1:8008/health', 'http://main.internal/health']
    .map(url => [url, 'error', undefined]));
  assert.equal(result.available, false);
  assert.deepEqual(result.agents.filter(row => row.observed).map(row => row.id), ['family']);
  assert.doesNotMatch(JSON.stringify(result), /secret|internal|127\.0/);
  const invalid = await getHermesProfileEvidence({ env: { AGENTX_TEAM_HERMES_JSON: '{' }, fetch });
  assert.equal(invalid.available, false);
  assert.equal(calls.length, 3);
});

test('retirement blocks even injected inventory readers and shares listener evidence with Household', async () => {
  let reads = 0;
  const unexpected = async () => { throw new Error('legacy reader called'); };
  const service = createAioOpsEvidenceService({ env, openClawProvider: unexpected, cronProvider: unexpected,
    hermesProfileProvider: async () => { reads++; return { available: true, agents: [{ id: 'main', observed: true }] }; } });
  assert.equal((await service.getOpenClawStatusProjection()).retired, true);
  assert.equal((await service.getOpenClawCronProjection({ includeDisabled: true })).unavailable, true);
  assert.equal((await service.getOpenClawCronEvidence()).retired, true);
  await service.getHermesProfileEvidence();
  const status = await runtimePanelStatus(service, env);
  assert.equal(status.id, 'hermes');
  assert.equal(status.status, 'ok');
  assert.equal(reads, 1);
  assert.equal((await runtimePanelStatus(null, env)).status, 'unknown');
});

test('retired coding uses Operations credentials without inheriting a mail or calendar destination', () => {
  assert.equal(openClawRetired({}), false);
  assert.throws(() => openClawRetired({ AGENTX_OPENCLAW_RETIRED: 'enabled' }));
  const before = process.env;
  try {
    process.env = { ...before, AGENTX_OPENCLAW_RETIRED: 'true', OPENCLAW_INVENTORY_SSH_TARGET: 'old@host',
      OPENCLAW_INVENTORY_SSH_BIN: 'old-ssh', OPENCLAW_INVENTORY_SSH_KEY_PATH: '/old',
      AGENTX_OPERATIONS_SSH_TARGET: 'supervisor@host', AGENTX_OPERATIONS_SSH_BIN: 'ops-ssh',
      AGENTX_OPERATIONS_SSH_KEY_PATH: '/ops', AGENTX_OPERATIONS_SSH_STRICT_HOST_KEY_CHECKING: 'yes' };
    assert.equal(credentialHostTarget(), '');
    assert.equal(credentialHostTarget('mail@host'), 'mail@host');
    const coding = codingSshCommand('coder@host', 'status');
    assert.deepEqual(coding, operationsSshCommand('coder@host', 'status'));
    assert.equal(coding.bin, 'ops-ssh');
    assert.ok(coding.args.includes('/ops'));
    assert.ok(!coding.args.includes('/old'));
    assert.ok(coding.args.includes('StrictHostKeyChecking=yes'));
  } finally { process.env = before; }
});

test('a scheduled report is healthy only with a verified scheduled outcome', () => {
  const now = new Date('2026-11-22T12:00:00Z');
  const stamp = now.toISOString();
  const job = { id: 'report', kind: 'scheduled-report', enabled: true, state: 'completed',
    lastScheduledRun: { state: 'completed', trigger: 'scheduled', startedAt: stamp, finishedAt: stamp,
      metrics: { verified: true } } };
  const source = { available: true, supervisor: { lastTickAt: stamp }, jobs: [job] };
  const health = () => operationsEvidence(source, now).jobs[0].health;
  assert.equal(health(), 'unknown');
  job.lastScheduledRun.metrics.deliveryMuted = true;
  assert.equal(health(), 'healthy');
  job.lastScheduledRun.metrics.manualPreview = true;
  assert.equal(health(), 'unknown');
  job.enabled = false;
  assert.equal(health(), 'paused');
});

test('a retired bridge exposes neither health nor native launchers even with leftover config', () => {
  const before = process.env;
  try {
    process.env = { ...before, NODE_ENV: 'test', AGENTX_OPENCLAW_RETIRED: 'true',
      OPENCLAW_CONTROL_UI_PUBLIC_URL: 'https://control.invalid', OPENCLAW_GATEWAY_TOKEN: 'old-token',
      OPENCLAW_GATEWAY_URL: 'http://gateway.invalid' };
    const { configuredOpenClaw } = require('../../../surfaces/household/conversation-executor');
    assert.equal(configuredOpenClaw(), false);
    const express = require('express');
    const handlers = {};
    const app = { locals: {}, use: (route, handler) => { handlers[route] = handler; },
      get: (route, handler) => { handlers[route] = handler; } };
    require('../index').register({ contractVersion: 2, app, express, standardJsonParser: express.json(),
      runtimeServices: { contractVersion: 1, routing: {} }, logger: {} });
    const res = { status(code) { this.code = code; return this; }, json(data) { this.payload = data; } };
    handlers['/api/openclaw']({}, res);
    assert.equal(res.code, 410);
    assert.equal(res.payload.code, 'OPENCLAW_RETIRED');
    assert.ok(!app.locals.trustedRuntimeNavItems.some(row => row.id === 'openclaw-runtime'));
    handlers['/api/runtime-bridges/status']({}, res);
    assert.ok(!res.payload.data.routes.includes('openclaw-operations'));
  } finally { process.env = before; }
});
