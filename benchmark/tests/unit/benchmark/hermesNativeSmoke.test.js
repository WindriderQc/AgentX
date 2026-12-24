'use strict';

const { smoke } = require('../../../scripts/hermes-native-smoke');

const host = 'http://candidate.test:11434';
const args = ['pilot-native', host, 'a'.repeat(64)];
const candidate = {
  id: 'hermes-local', adapter: { name: 'hermes-native' }, tier: 'local', mode: 'native_agent',
  nativePolicy: { networkDestinations: ['http:candidate.test:11434', 'ollama'] },
  fingerprint: args[2], available: true
};

function setup() {
  const events = [], steps = [];
  const heartbeat = {
    ready: Promise.resolve(), assertActive: jest.fn(),
    drainHosts: async () => steps.push('stop-hosts'), drain: async () => steps.push('stop-admission')
  };
  const claim = { claimBatchId: args[0], claimGeneration: 'claim', workloadAdmissionId: 'admission', workloadGeneration: 'generation' };
  const release = { released: 1, details: [{ releaseReceipt: { verified: true } }], workloadAdmission: { released: true } };
  const claims = {
    acquireBenchmarkClaims: jest.fn(async () => [host]),
    startBenchmarkClaimHeartbeat: jest.fn(() => heartbeat),
    releaseBenchmarkClaims: jest.fn(async () => { steps.push('release'); return release; })
  };
  const harness = {
    getHarnessTargets: async () => ({ targets: [candidate] }),
    executeHarnessTarget: jest.fn(async () => ({
      receipt: { finalState: 'succeeded', result: { contractSatisfied: true }, usage: { turns: 2, toolCalls: 1, costNanodollars: 0 } },
      coreCellBudget: { turns: 2 }
    }))
  };
  const core = { getBenchmarkClaimIdentity: () => claim };
  const deps = { claims, harness, core, emit: event => events.push(event) };
  return { deps, steps, claim, release, events, claims, harness };
}

test('a smoke run binds one fixture and stable intent to the claim and verifies release', async () => {
  const { deps, steps, claim, events, claims, harness } = setup();
  await smoke(args, deps);
  expect(events.map(e => e.event)).toEqual(['intent', 'admitted', 'cell', 'release', 'verified']);
  expect(steps).toEqual(['stop-hosts', 'release', 'stop-admission']);
  expect(claims.acquireBenchmarkClaims).toHaveBeenCalledWith([host], args[0], 600000, { requestId: 'benchmark:pilot-native' });
  expect(harness.executeHarnessTarget).toHaveBeenCalledWith(expect.objectContaining({
    batchId: args[0], cellId: 'pilot-native:hermes-local:sum-sign', batchFingerprint: events[0].batchFingerprint,
    repoFixture: { id: 'sum-sign', fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) },
    runtimeClaims: [{ host, ...claim }]
  }));
});

test('a different host or target cannot start the claim lifecycle', async () => {
  const { deps, claims } = setup();
  await expect(smoke([args[0], 'http://other.test:11434', args[2]], deps)).rejects.toThrow('drift');
  await expect(smoke([args[0], host, 'b'.repeat(64)], deps)).rejects.toThrow('drift');
  expect(claims.acquireBenchmarkClaims).not.toHaveBeenCalled();
});

test('a failed cell is released once without retry', async () => {
  const { deps, events, steps, harness } = setup();
  harness.executeHarnessTarget.mockRejectedValueOnce(new Error('ambiguous result'));
  await expect(smoke(args, deps)).rejects.toThrow('ambiguous result');
  expect(harness.executeHarnessTarget).toHaveBeenCalledTimes(1);
  expect(steps).toEqual(['stop-hosts', 'release', 'stop-admission']);
  expect(events.at(-1).event).toBe('release');
});

test('an incomplete release invalidates a successful result', async () => {
  const { deps, release, events } = setup();
  release.details[0].releaseReceipt = null;
  await expect(smoke(args, deps)).rejects.toThrow('release unverified');
  expect(events.at(-1).event).toBe('release');
});
