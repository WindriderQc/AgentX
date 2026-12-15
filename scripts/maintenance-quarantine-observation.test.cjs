'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { targetFor, listenerProbe, parseObservation, provedCandidates, quietObservationRows, observeWindowsRestart, reconcileQuarantine } = require('./maintenance-quarantine-observation.cjs');

const host = 'http://192.0.2.12:11434';
const config = { windowsObservers: { [host]: { ssh: 'test-box' } } };
const target = targetFor(host, config.windowsObservers);
const at = Date.parse('2026-01-01T15:30:00Z');
const sample = { address: target.address, port: target.port, pid: 17, bootAt: '2026-01-01T15:00:00Z',
  startedAt: '2026-01-01T15:00:12Z', hostNow: new Date(at).toISOString() };
const obs = parseObservation(JSON.stringify(sample), target, at, at + 50);
const pin = { id: 'pin', generation: 'gen', kind: 'pin-warm', principal: 'core-startup-pin-warm',
  state: 'UNKNOWN', unknownAt: '2026-01-01T14:00:00Z', resourceIds: ['gpu-1'] };
const state = { unknown: [pin], active: [], workloads: [] };
const snapshot = { maintenance: null, inferences: [{ host, quarantined: true, kind: 'pin-warm', resourceIds: ['gpu-1'] }], workloads: [] };

test('proof uses only a configured literal endpoint and strict SSH, never a caller command', () => {
  for (const wrong of [host.replace('11434', '11435'), host.replace('http:', 'https:'), 'http://lan-host:11434', host + '/api/version']) {
    assert.throws(() => targetFor(wrong, { [wrong]: { ssh: 'test-box' } , ...config.windowsObservers, [host.replace('11434', '11435')]: undefined }));
  }
  assert.throws(() => targetFor(host, { [host]: { ssh: '-oProxyCommand=bad' } }));
  const args = listenerProbe(target);
  assert.ok(args.includes('StrictHostKeyChecking=yes'));
  const script = Buffer.from(args.at(-1).split(' ').at(-1), 'base64').toString('utf16le');
  assert.ok(script.includes('Get-NetIPAddress'));
  assert.ok(script.includes('Get-NetTCPConnection -State Listen -LocalPort $port'));
  assert.ok(script.includes("ProcessName -ne 'ollama'"));
});

test('valid native observation must be fresh and from the exact address and port', () => {
  assert.equal(obs.pid, 17);
  for (const bad of [{ port: 11435 }, { address: '192.0.2.13' }, { pid: 0 }, { hostNow: sample.bootAt },
    { startedAt: '2026-01-01T14:00:00Z' }, { startedAt: '2026-01-01T15:40:00Z' }]) {
    assert.throws(() => parseObservation(JSON.stringify({ ...sample, ...bad }), target, at, at + 50));
  }
});

test('new listener alone, old boot, skew margin, expiry and non-pin or workload claims do not qualify', () => {
  assert.deepEqual(provedCandidates([pin], obs), [pin]);
  for (const bad of [
    { unknownAt: '2026-01-01T15:00:01Z' }, { unknownAt: '2026-01-01T14:59:30Z' },
    { unknownAt: null }, { principal: 'someone-else' }, { kind: undefined, principal: undefined },
    { state: 'ACTIVE' }, { kind: 'probe' }, { workloadAdmissionId: 'owner-1' }, { workloadGeneration: 'claim' }
  ]) assert.deepEqual(provedCandidates([{ ...pin, ...bad }], obs), []);
});

test('other active owner, alias/resource overlap, maintenance, or stale read keeps the fence', () => {
  assert.deepEqual(quietObservationRows(state, snapshot, host, obs), [pin]);
  assert.throws(() => quietObservationRows({ ...state, active: [pin] }, snapshot, host, obs));
  for (const bad of [{ maintenance: 'maintenance' }, { inferences: [] }, { physicalResources: { mappingChangeBlocked: true } },
    { hostControls: [{ active: true, resourceIds: ['gpu-1'] }] },
    { inferences: [...snapshot.inferences, { host: 'http://192.0.2.12:11435', resourceIds: ['gpu-1'] }] },
    { workloads: [{ hosts: ['http://192.0.2.12:11435'], resourceIds: ['gpu-1'] }] }]
    ) assert.throws(() => quietObservationRows(state, { ...snapshot, ...bad }, host, obs));
});

test('observations bracket a no-redirect, read-only version probe', async () => {
  let reads = 0;
  const env = { target, host, now: () => at,
    run: () => ({ output: JSON.stringify({ ...sample, pid: ++reads === 2 ? 18 : 17 }) }),
    http: async (url, opts) => {
      assert.equal(url, host + '/api/version');
      assert.equal(opts.noRedirect, true);
      return { ok: true, json: { version: '0.0.1' } };
    } };
  await assert.rejects(observeWindowsRestart(env), /identity changed/);
  await assert.rejects(observeWindowsRestart({ ...env, http: async () => ({ ok: false }) }), /not ready/);
});

test('settles the original admission through Core; no model calls or anonymous retries', async () => {
  const path = '/api/runtime/inference-admissions/pin/recover-runtime-restart';
  const events = [];
  const env = {
    run: () => ({ output: JSON.stringify({ ...sample, hostNow: new Date().toISOString() }) }),
    http: async (url, opts) => {
      if (url === host + '/api/version') return { ok: true, json: { version: '0.0.1' } };
      assert.equal(url, 'http://core' + path);
      assert.equal(opts.body.generation, 'gen');
      assert.equal(opts.body.restartedAt, obs.startedAt);
      events.push('post');
      return { ok: true, json: { data: { recovered: true, admissionId: 'pin', generation: 'gen', releasedAt: 'later' } } };
    },
    coreUrl: 'http://core', takeLead: () => events.push('lease'), refuse: message => Error(message),
    activeWork: async () => snapshot, quarantinedOn: async () => state
  };
  const run = env => reconcileQuarantine(config, { host }, env);
  assert.equal((await run(env)).recovered[0].id, 'pin');
  assert.deepEqual(events, ['lease', 'post']);
  events.length = 0;
  assert.equal((await run({ ...env, activeWork: async () => ({ ...snapshot, inferences: [] }) })).noChange, true);
  assert.deepEqual(events, []);
  let gets = 0;
  await assert.rejects(run({ ...env, quarantinedOn: async () => ++gets === 1 ? state
    : { ...state, unknown: [{ ...pin, generation: 'another' }] } }), /changed during/);
  assert.deepEqual(events, ['lease']);
});
