'use strict';
const { playgroundConfiguration } = require('../../src/ui/playgroundConfiguration');
const { buildProductNavigation } = require('../../../shared/productNavigation');

const publicUrls = { core: 'https://fixture.test', rag: 'https://fixture.test/rag', benchmark: 'https://fixture.test/benchmark' };
const runtime = { id: 'fixture-runtime', label: 'Native tools', icon: 'fa-cubes', href: '/api/fixture/launch', owner: 'Fixture' };
const options = { publicUrls, agentxProfile: 'full', trustedRuntimeNavItems: [runtime] };
const entries = settings => playgroundConfiguration(settings).flatMap(group => group.entries);

test('every registered workspace and trusted runtime is reachable and links keep their native authority', () => {
  const all = entries(options);
  const destinations = buildProductNavigation(options).navItems.flatMap(group => group.children)
    .filter(item => item.href && item.id !== 'playground' && (!item.href.startsWith('/api/') || item.external));
  for (const { id, href } of destinations) expect(all).toContainEqual(expect.objectContaining({ id, href }));
  expect(all).toContainEqual(expect.objectContaining({ action: 'family-tools' }));
  expect(all).toContainEqual(expect.objectContaining({ href: runtime.href, owner: 'Fixture', embedded: false }));
  expect(all).toContainEqual(expect.objectContaining({ href: '/nerve-center#sectionRouting', embedded: true }));
  expect(all).toContainEqual(expect.objectContaining({ href: '/nerve-center?setting=HOUSEHOLD_FAMILY_TOOLS#sectionConfig', embedded: true }));
  expect(all).toContainEqual(expect.objectContaining({ href: 'https://fixture.test/rag/maintenance', embedded: true }));
  expect(all).toContainEqual(expect.objectContaining({ id: 'benchmark-setup', embedded: true }));
  for (const id of ['profiler', 'panel', 'pipeline', 'voice-lab']) expect(all.find(item => item.id === id).embedded).toBe(false);
});

test('directory and shortcuts respect the demo profile, device restrictions and independent service origins', () => {
  const demo = entries({ ...options, agentxProfile: 'demo' });
  expect(demo.some(item => item.id === 'nerve-center' || item.id === 'fixture-runtime')).toBe(false);
  expect(entries({ ...options, navAllowedRoute: route => route === '/panel' }).map(item => item.id)).toEqual(['panel']);
  const offOrigin = entries({ ...options, publicUrls: { ...publicUrls, rag: 'https://knowledge.test' } });
  expect(offOrigin.find(item => item.id === 'rag-maintenance')).toMatchObject({ href: 'https://knowledge.test/maintenance', embedded: false });
});
