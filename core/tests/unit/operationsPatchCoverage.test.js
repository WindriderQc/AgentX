'use strict';
const {projectPatchHosts, patchCoverage, patchIssues} = require('../../src/services/operationsPatchCoverage');

const now = Date.parse('2026-01-03T00:00:00Z');
const run = {requestId: 'fc94584e-fd87-4da7-99c5-d3b300d2667a', finishedAt: new Date(now).toISOString(), state: 'completed'};
const host = {id: 'one', label: 'Machine de test', maxAgeHours: 24,
  observation: {...run, metrics: {pendingPackages: 1, heldPackages: 1, indexUpdatedAtSeconds: now / 1000}},
  plan: {...run, metrics: {verified: true, simulationOnly: true, excludedPackages: 3, privateDetail: 'hidden'}}};
test('separates installed upgrades, selected policy, indexes and unknown hosts', () => {
  const hosts = projectPatchHosts([host, {id: 'two', label: 'Second', maxAgeHours: 24}]);
  const result = patchCoverage(hosts, true, now);
  expect(result).toMatchObject({total: 2, known: 1, rows: [
    {state: 'pending', observation: {confirmedUpgrades: null, rebootMarker: null}, plan: {excludedPackages: 3}},
    {state: 'unknown', observation: null, plan: null}]});
  expect(JSON.stringify(hosts)).not.toContain('hidden');
  expect(patchCoverage(hosts, false, now).known).toBe(0);
  expect(patchCoverage(hosts, true, now + 86400001).known).toBe(0);
});
test.each([null, Math.floor((now - 86400001) / 1000), now / 1000 + 1])('a fresh observation cannot renew an old, missing or future index (%p)', marker => {
  const input = {...host, observation: {...run, metrics: {pendingPackages: 0, indexUpdatedAtSeconds: marker}}};
  expect(patchCoverage(projectPatchHosts([input]), true, now).known).toBe(0);
});
test('confirmed zero is distinct from unknown or a failed read', () => {
  const observation = {...run, metrics: {...host.observation.metrics, pendingPackages: 0, confirmedUpgrades: 0}};
  const data = patchCoverage(projectPatchHosts([{...host, observation}]), true, now);
  expect(data.rows[0]).toMatchObject({state: 'current', observation: {confirmedUpgrades: 0}});
  expect(projectPatchHosts([{...host, observation: {...observation, state: 'failed'}}])[0].observation).toBeNull();
  expect(patchCoverage(projectPatchHosts(undefined), true, now)).toBeNull();
});

test('active monitoring uses evidence, including an unavailable host or stale plan', () => {
  const hosts = projectPatchHosts([{...host, monitored: true, unavailableAt: new Date(now).toISOString()}]);
  const coverage = patchCoverage(hosts, true, now);
  expect(coverage.rows[0]).toMatchObject({state: 'unknown', planCurrent: false});
  expect(patchIssues(coverage)).toMatchObject([{hostKey: 'one', code: 'linux_patch_unknown'}]);
  expect(patchIssues(patchCoverage(projectPatchHosts([host]), true, now))).toEqual([]);
  expect(patchCoverage(projectPatchHosts([host]), true, now).rows[0].planCurrent).toBe(false);
});

test('a recently received plan cannot renew the native index validity window', () => {
  const plan = {...host.plan, metrics: {...host.plan.metrics, indexesFresh: true, indexValidUntilSeconds: now / 1000 + 10}};
  const hosts = projectPatchHosts([{...host, plan}]);
  expect(patchCoverage(hosts, true, now).rows[0].planCurrent).toBe(true);
  expect(patchCoverage(hosts, true, now + 11000).rows[0].planCurrent).toBe(false);
});
