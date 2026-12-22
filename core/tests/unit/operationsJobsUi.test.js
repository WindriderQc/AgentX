'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const view = fs.readFileSync(path.join(root, 'views/pages/operations-jobs.ejs'), 'utf8');
const script = fs.readFileSync(path.join(root, 'public/js/operations-jobs.js'), 'utf8');
const {productSpaces} = require('../../../shared/productSpaces');
const {demoSurfaceDisabled} = require('../../../shared/agentxRuntimeProfile');

test('the operations destination is reachable from shared navigation and confined to the full profile', () => {
  const links = productSpaces((_service, route) => route).flatMap(group => group.children);
  expect(links.some(link => link.href === '/automations')).toBe(true);
  expect(demoSurfaceDisabled('/automations')).toBe(true);
  expect(demoSurfaceDisabled('/api/automations')).toBe(true);
  expect(demoSurfaceDisabled('/operations-jobs')).toBe(true);
  expect(demoSurfaceDisabled('/api/operations/jobs')).toBe(true);
});
test('settings and inventory have explicit keyboard and screen-reader contracts', () => {
  expect(view).toContain('role="tablist"');
  expect(view).toContain('aria-labelledby="settingsTitle"');
  expect(view).toContain('role="status"');
  expect(script).toContain("'ArrowLeft', 'ArrowRight', 'Home', 'End'");
  expect(script).toContain('editRevision = state.snapshot.revision');
});
test('browser execution preserves an unresolved request identity across refresh', () => {
  expect(script.indexOf('savePending();\n        await api')).toBeGreaterThan(-1);
  expect(script).toContain('state.pending[identifier] || crypto.randomUUID()');
  expect(script).toContain("new Set(['accepted', 'running', 'unknown', 'waiting-host'])");
});

test('a confirmed Telegram quarantine stays visible outside collapsed details and in history', async () => {
  const elements = {};
  const element = id => elements[id] ||= {
    addEventListener() {}, setAttribute() {}, querySelectorAll: () => [], closest: () => ({}),
    classList: {toggle() {}}, parentElement: {classList: {toggle() {}}}, elements: {type: {addEventListener() {}}},
  };
  const jobs = [1, 2, 0, true, 4].map((telegramQuarantined, index) => {
    const id = 'wrapper-' + index;
    const run = {jobId: id, state: 'completed', trigger: 'scheduled', finishedAt: '2026-01-01T01:00:00Z',
      exitCode: 0, metrics: {verified: index !== 4, telegramQuarantined}};
    return {id, owner: 'operations', kind: 'local-wrapper', enabled: true, state: 'completed', schedule: {}, lastNativeRun: run};
  });
  const data = {available: true, jobs, sources: [], supervisor: {}, inventory: {rows: [], unavailable: []},
    history: jobs.map(job => job.lastNativeRun)};
  vm.runInNewContext(script, {
    document: {getElementById: element, hidden: true, addEventListener() {}},
    window: {AutomationsHub: {update() {}, decorate() {}, stale: () => false, details: () => ''}},
    URL, URLSearchParams, location: {href: 'https://example.test/automations'}, history: {replaceState() {}},
    AbortController, setTimeout, clearTimeout, fetch: async () => ({ok: true, json: async () => ({status: 'success', data})}),
  });
  await new Promise(setImmediate);
  const cards = elements.operationsJobs.innerHTML;
  expect(cards).toContain('<span class="oj-badge oj-badge-warning">1 message Telegram en quarantaine</span>');
  for (const html of [cards, elements.operationsHistory.innerHTML]) {
    expect(html).toContain('2 messages Telegram en quarantaine');
    expect(html.match(/en quarantaine/g)).toHaveLength(2);
  }
});
