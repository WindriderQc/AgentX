'use strict';

const express = require('express');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const { loadConfig } = require('../../src/services/hostInventory');
const createRouter = require('../../routes/nerve-center-host-inventory');

const route = '/api/nerve-center/inventory/live';
const time = Date.parse('2030-05-01T12:00:00Z');
const iso = (delta = 0) => new Date(time + delta).toISOString();
const revision = 'a'.repeat(64);
const config = { revision, observer: { script: '/synthetic/inventory.py', config: '/synthetic/host-inventory.json' }, hosts: ['node-a', 'node-b'] };
const env = { AGENTX_OPERATIONS_SSH_TARGET: 'observer@synthetic' };
const web = { name: 'shop-web-1', state: 'running', health: 'healthy', image: 'shop-web:1.2' };
const shop = { id: 'node-a/shop', name: 'Shop', kind: 'compose', state: 'online', members: [web] };
const observation = (hosts, extra = {}) => ({ contract: 'agentx.host-inventory-observation/v1', configurationRevision: revision, hosts, ...extra });

function setup(answers, { familyDevice, clock = { now: time }, load = () => config, environment = env } = {}) {
  const runner = jest.fn(async () => {
    const next = answers.length > 1 ? answers.shift() : answers[0];
    if (next instanceof Error) throw next;
    return { stdout: JSON.stringify(next) };
  });
  const server = express();
  server.use((req, res, next) => { req.familyDevice = familyDevice; next(); });
  server.use('/api/nerve-center', createRouter({ env: environment, runner, load, now: () => clock.now }));
  return { api: request(server), runner, clock };
}

test('the owner receives names and states in the scene contract, with nothing else from the observer', async () => {
  const leaky = { ...shop, env: ['TOKEN=secret'], ports: '3000', members: [{ ...web, command: 'run --key secret', mounts: '/private' }] };
  const { api, runner } = setup([observation([{ id: 'node-a', observedAt: iso(-1000), stacks: [leaky], address: '10.0.0.1' }])]);
  const response = await api.get(route).expect(200);
  expect(response.headers['cache-control']).toBe('private, no-store');
  expect(response.body).toEqual({ ok: true, status: 'success', data: {
    contract: 'agentx.host-inventory/v1', generatedAt: iso(), expiresAt: iso(30000),
    hosts: [{ id: 'node-a', observedAt: iso(-1000), freshness: 'current', stacks: [shop] }]
  } });
  expect(runner).toHaveBeenCalledWith('observer@synthetic',
    `python3 '/synthetic/inventory.py' --config '/synthetic/host-inventory.json' --revision '${revision}'`, { maxBuffer: 262144 });
});

test('concurrent and close reads share one observation without renewing its date', async () => {
  const { api, runner, clock } = setup([observation([{ id: 'node-a', observedAt: iso(), stacks: [shop] }])]);
  await Promise.all([api.get(route).expect(200), api.get(route).expect(200)]);
  clock.now += 20000;
  const later = await api.get(route).expect(200);
  expect(later.body.data.hosts[0].observedAt).toBe(iso());
  expect(runner).toHaveBeenCalledTimes(1);
  clock.now += 6000;
  await api.get(route).expect(200);
  expect(runner).toHaveBeenCalledTimes(2);
});

test('a silent host keeps its dated reading, turns stale, and never empties the others', async () => {
  const both = observation([{ id: 'node-a', observedAt: iso(), stacks: [shop] },
    { id: 'node-b', observedAt: iso(), stacks: [{ id: 'node-b/engine', name: 'Engine', kind: 'native', state: 'online', members: [] }] }]);
  const partial = observation([{ id: 'node-a', observedAt: iso(130000), stacks: [shop] }, { id: 'node-b', observedAt: null, stacks: [] }]);
  const { api, clock } = setup([both, partial, new Error('ssh private-address refused')]);
  await api.get(route).expect(200);
  clock.now += 130000;
  const response = await api.get(route).expect(200);
  expect(response.body.data.hosts.map(host => [host.id, host.freshness, host.stacks.length])).toEqual([['node-a', 'current', 1], ['node-b', 'stale', 1]]);
  clock.now += 130000;
  const failed = await api.get(route).expect(200);
  expect(failed.body.data.hosts.map(host => host.freshness)).toEqual(['stale', 'stale']);
  expect(JSON.stringify(failed.body)).not.toContain('private-address');
});

test('malformed, foreign or future rows are dropped and an unusable answer is unavailable', async () => {
  const rows = [
    { id: 'node-a', observedAt: iso(), stacks: [shop, shop, { ...shop, id: 'node-b/shop' }, { ...shop, id: 'node-a/x', kind: 'shell' }, { ...shop, id: 'node-a/y', name: 'a\nb' }] },
    { id: 'node-b', observedAt: iso(60000), stacks: [] }, { id: 'node-z', observedAt: iso(), stacks: [] }
  ];
  const { api } = setup([observation(rows)]);
  const response = await api.get(route).expect(200);
  expect(response.body.data.hosts).toEqual([{ id: 'node-a', observedAt: iso(), freshness: 'current', stacks: [shop] }]);
  for (const answer of [observation(rows, { configurationRevision: 'b'.repeat(64) }), { contract: 'other' }, new Error('ssh private-address')]) {
    const failed = await setup([answer]).api.get(route).expect(503);
    expect(failed.body).toEqual({ status: 'error', code: 'HOST_INVENTORY_UNAVAILABLE', message: 'Host inventory is unavailable.' });
  }
});

test('a pinned family device, parameters and a missing configuration are refused without a read', async () => {
  const pinned = setup([observation([])], { familyDevice: { unlockedUntil: null } });
  await pinned.api.get(route).expect(403);
  const owner = setup([observation([])]);
  await owner.api.get(route + '?host=node-a').expect(400);
  const absent = setup([observation([])], { load: () => loadConfig({}) });
  expect((await absent.api.get(route).expect(503)).body.code).toBe('HOST_INVENTORY_NOT_CONFIGURED');
  const untargeted = setup([observation([])], { environment: {} });
  expect((await untargeted.api.get(route).expect(503)).body.code).toBe('HOST_INVENTORY_NOT_CONFIGURED');
  for (const { runner } of [pinned, owner, absent, untargeted]) expect(runner).not.toHaveBeenCalled();
});

test('the private manifest is bounded and its paths cannot leave the quoted command', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-inventory-'));
  const file = path.join(root, 'config/host-inventory.json');
  const write = value => fs.writeFileSync(file, JSON.stringify(value));
  const load = () => loadConfig({ AGENTX_INSTANCE_ROOT: root });
  const manifest = { version: 1, observer: config.observer, hosts: [{ id: 'node-a' }] };
  try {
    fs.mkdirSync(path.dirname(file));
    expect(load).toThrow(expect.objectContaining({ code: 'HOST_INVENTORY_NOT_CONFIGURED' }));
    write(manifest);
    expect(load()).toEqual({ revision: expect.stringMatching(/^[a-f0-9]{64}$/), observer: config.observer, hosts: ['node-a'] });
    for (const change of [{ version: 2 }, { hosts: [] }, { hosts: [{ id: 'node-a' }, { id: 'node-a' }] }, { hosts: [{ id: '../x' }] },
      { observer: { ...config.observer, script: "/x'; id; '" } }]) {
      write({ ...manifest, ...change });
      expect(load).toThrow(expect.objectContaining({ code: 'HOST_INVENTORY_CONFIG_INVALID' }));
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
