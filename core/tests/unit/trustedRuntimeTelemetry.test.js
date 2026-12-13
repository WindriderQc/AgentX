'use strict';

const { telemetryEntry } = require('../../src/services/routing/trustedRuntimeTelemetry');
const { decisionForTelemetry, sanitizeRoutingTrace } = require('../../src/services/routing/inferenceTelemetry');
const { projectInferenceLog } = require('../../src/services/routing/inferenceLogReadProjection');

test.each(['primary_busy', 'topology_none_active', 'topology_unresolved', 'topology_topology_switch_in_progress',
  'admission_blocked', 'host_down', 'hermes_active'])(
  'retains %s continuity evidence without relay identifiers at both boundaries', reason => {
    const expected = { state: 'backup', reason, limited: true, contextReduced: true };
    const raw = { ...expected, primaryRefusal: { cause: 'PRIVATE' }, relayFor: { runId: 'PRIVATE', sessionKey: 'PRIVATE' },
      detail: 'PRIVATE', lane: { group: 'PRIVATE' }, model: 'PRIVATE', messages: ['PRIVATE'] };
    const entry = telemetryEntry({ mode: 'chat' }, { conversationContinuity: raw }, Date.now(), 'success');
    expect(sanitizeRoutingTrace(entry.routingTrace).continuity).toEqual(expected);
    const projected = projectInferenceLog({ routingTrace: { continuity: raw } });
    expect(projected.routingTrace.continuity).toEqual(expected);
    expect(JSON.stringify(projected)).not.toContain('PRIVATE');
  }
);

test('retains a known state without coercing flags or accepting arbitrary reason codes', () => {
  const continuity = { state: 'backup', reason: 'topology_PRIVATE', limited: 'true', contextReduced: ['false'] };
  const row = projectInferenceLog({ routingTrace: { continuity } });
  expect(row.routingTrace.continuity).toEqual({ state: 'backup', reason: null, limited: null, contextReduced: null });
});

test.each([undefined, null, [], 'primary', { state: ['backup'] }, { state: 'PRIVATE' }, { state: 'status_only' }])(
  'does not infer continuity from absent or malformed evidence (%j)', value => {
    const row = projectInferenceLog({ fallbackUsed: true, routingTrace: { continuity: value } });
    expect(row.routingTrace).not.toHaveProperty('continuity');
    expect(row.fallbackUsed).toBe(true);
  }
);

test('trusted runtime outcome survives the persisted decision and public projection', () => {
  const entry = telemetryEntry({ mode: 'chat' }, { model: 'local/brain', hostUrl: 'http://192.0.2.1:11434',
    failure: { cause: 'workload_reserved', safeToRetry: true, holder: { principal: 'PRIVATE_OWNER' } },
  }, Date.now(), 'error');
  const row = projectInferenceLog({ ...entry, routeDecision: decisionForTelemetry(entry) });
  expect(row.routeDecision.outcome).toEqual({ stage: 'admission', code: 'pre_dispatch_error', reasonCode: 'workload_reserved' });
  expect(JSON.stringify(row)).not.toContain('PRIVATE_OWNER');
});

test.each([
  ['success', null, {}, 'execution', 'execution_succeeded', null],
  ['success', null, { failure: { cause: 'workload_reserved' } }, 'execution', 'execution_succeeded', null],
  ['error', 'cancelled', { failure: { cause: 'workload_reserved' } }, 'execution', 'caller_disconnected', 'caller_disconnected'],
  ['timeout', 'timeout_600000ms', {}, 'execution', 'upstream_timeout', 'upstream_timeout'],
  ['error', 'upstream_http_503', {}, 'execution', 'upstream_error', 'upstream_error'],
  ['error', 'PRIVATE_BODY', { failure: { cause: 'PRIVATE_CAUSE' } }, 'unknown', 'unknown', null],
])('classifies status=%s error=%s using closed evidence', (status, error, metadata, stage, code, reasonCode) => {
  const entry = telemetryEntry({ mode: 'chat' }, metadata, Date.now(), status, null, error);
  expect(decisionForTelemetry(entry).outcome).toEqual({ stage, code, reasonCode });
});
