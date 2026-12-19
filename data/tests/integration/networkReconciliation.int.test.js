'use strict';

const express = require('express');
const request = require('supertest');
const { MongoClient, ObjectId } = require('mongodb');
const { ensureIndexes } = require('../../utils/indexes');
const routes = require('../../routes/network.routes');
const { applyScanResults } = require('../../services/networkAgentService');
const { classifyDevice } = require('../../services/networkObservation');

const uri = process.env.MONGODB_URI_TEST;
const name = uri && new URL(uri).pathname.slice(1);
if (!name?.startsWith('agentx_data_test_')) throw Error('Requires disposable Data test launcher');

const a = { mac: '02:AA:00:00:00:01', ip: '192.0.2.1', hostname: 'printer' };
const b = { mac: '02:AA:00:00:00:02', ip: '192.0.2.2' };
const cidr = '192.0.2.0/24';
let db, client, devices, history, app, clock;
const scan = (list, source = 'one', extra = {}) => applyScanResults(db, list, {
  scanSource: source, pruneMissing: true, sweepStartedAt: ++clock, cidr, ...extra
});
const get = device => devices.findOne({ mac: device.mac });
const events = async () => (await history.find().sort({ _id: 1 }).toArray()).map(e => e.type);

beforeAll(async () => {
  client = await MongoClient.connect(uri);
  db = client.db(name + '_observations');
  await ensureIndexes(db);
  devices = db.collection('network_devices');
  history = db.collection('network_device_history');
  app = express();
  app.locals.db = db;
  app.use(express.json());
  app.use('/network', routes);
});
beforeEach(async () => {
  clock = Date.now() - 60000;
  for (const table of ['network_devices', 'network_device_history', 'network_sweep_state', 'network_scanners', 'appevents']) {
    await db.collection(table).deleteMany({});
  }
});
afterAll(async () => {
  if (db) await db.dropDatabase();
  if (client) await client.close();
});

test('legacy identity, owner fields and unknown extensions survive a move and an incomplete observation', async () => {
  const legacy = {
    _id: new ObjectId(), firstSeen: new Date('2021-01-01'), mac: '02-aa-00-00-00-01',
    alias: 'P', notes: 'keep', location: 'office', knownAt: new Date('2022-03-04'),
    hardware: { type: 'printer', os: 'embedded' }, vendor: 'Example', hostname: 'printer',
    custom: { tags: [1, 2] }, openPorts: [443], ipHistory: [{ ip: '192.0.2.9' }]
  };
  await devices.insertOne({ ...legacy, ip: a.ip, scanSource: 'old', status: 'online', lastSeen: new Date('2021-02-01') });
  await scan([{ mac: a.mac, ip: b.ip }]);
  await scan([{ mac: legacy.mac, ip: b.ip }, { mac: a.mac, ip: b.ip }]);
  const row = await get(legacy);
  expect(row).toMatchObject({ ...legacy, ip: b.ip });
  expect(await devices.countDocuments()).toBe(1);
  expect(row.sightings.map(s => s.source)).toEqual(['old', 'one']);
  expect(await events()).toEqual(['network.device_ip_changed']);
  expect(await history.findOne()).toMatchObject({ previousIp: a.ip, ip: b.ip, deviceId: legacy._id });
  expect(await db.collection('appevents').countDocuments({ type: 'network.device_ip_changed' })).toBe(1);
});

test('conflicting legacy spellings are preserved without merging, renaming or duplicate events', async () => {
  const alt = { ...a, mac: a.mac.toLowerCase().replaceAll(':', '-') };
  await devices.insertMany([{ ...a, alias: 'one' }, { ...alt, alias: 'two' }]);
  await scan([a]); await scan([a]);
  expect(await devices.countDocuments()).toBe(2);
  expect(await get(a)).toMatchObject({ alias: 'one', identityConflict: true });
  expect(await get(alt)).toMatchObject({ alias: 'two', identityConflict: true });
  expect(await history.countDocuments({ type: 'network.device_identity_conflict' })).toBe(2);
});

test('concurrent observations retain both sources and one missing viewpoint cannot evict a device', async () => {
  await Promise.all([scan([a], 'one'), scan([a], 'two')]);
  const before = await get(a);
  expect(before.sightings).toHaveLength(2);
  expect(classifyDevice(before).confirmed).toBe(true);
  await scan([b], 'one'); await scan([b], 'one');
  expect((await get(a)).status).toBe('online');
  expect(await events()).toEqual([]);
  await scan([b], 'two');
  expect((await get(a)).status).toBe('online');
  await scan([b], 'two'); await scan([b], 'two');
  expect((await get(a)).status).toBe('offline');
  await scan([a, b], 'one'); await scan([a, b], 'one');
  expect(await events()).toEqual(['network.device_offline', 'network.device_returned']);
});

test('empty, invalid, manual, narrower, stale, replayed and partial reports cannot manufacture a departure', async () => {
  await scan([a, b]);
  const firstMiss = ++clock;
  await scan([b], 'one', { sweepStartedAt: firstMiss });
  expect((await scan([b], 'one', { sweepStartedAt: firstMiss })).replayed).toBe(true);
  await scan([b], 'one', { sweepStartedAt: firstMiss - 1 });
  await scan([]);
  await scan([b, { ip: 'bad' }]);
  await scan([b], 'one', { requestId: 'manual' });
  await scan([b], 'one', { cidr: '192.0.2.2/31' });
  await scan([b], 'one', { complete: false });
  await scan([b], 'one', { sweepStartedAt: undefined });
  expect((await get(a)).sightings[0].misses).toBe(1);
  expect((await get(a)).status).toBe('online');
  await scan([a, b]);
  expect((await get(a)).sightings[0].misses).toBe(0);
  expect(await events()).toEqual([]);
});

test('a reassignment retires only the previous identity and never transfers notes', async () => {
  await scan([a]);
  await devices.updateOne({ mac: a.mac }, { $set: { alias: 'saved', notes: 'private' } });
  const replacement = { ...b, ip: a.ip };
  await scan([replacement]); await scan([replacement]);
  expect(await get(a)).toMatchObject({ status: 'offline', notes: 'private', alias: 'saved' });
  expect(await get(b)).toMatchObject({ status: 'online', notes: '', alias: '' });
  expect(await events()).toEqual(['network.ip_reassigned', 'network.device_offline']);
  expect(await history.findOne({ type: 'network.ip_reassigned' })).toMatchObject({ previousMac: a.mac, mac: b.mac });
});

test('a simultaneous swap records both old addresses without false departures', async () => {
  await scan([a, b]);
  await scan([{ ...a, ip: b.ip }, { ...b, ip: a.ip }]);
  expect(await devices.countDocuments({ status: 'online' })).toBe(2);
  expect(await history.countDocuments({ type: 'network.device_ip_changed' })).toBe(2);
  expect(await history.countDocuments({ type: 'network.ip_reassigned' })).toBe(2);
  expect(await history.countDocuments({ type: 'network.device_offline' })).toBe(0);
});

test('contradictory reports do not overwrite good values, confirm an alert or generate repeated changes', async () => {
  await scan([a]);
  await scan([{ ...a, ip: b.ip }], 'other');
  await scan([{ ...a, ip: b.ip }], 'other');
  expect(await get(a)).toMatchObject({ ip: a.ip, identityConflict: true });
  expect(classifyDevice(await get(a)).confirmed).toBe(false);
  expect(await events()).toEqual(['network.device_identity_conflict']);
  await scan([a], 'other');
  expect((await get(a)).identityConflict).toBe(false);
});

test('history recovery after an interrupted flush is idempotent and supports cursor reads', async () => {
  await scan([a]);
  const broken = { collection: key => key === 'network_device_history'
    ? { updateOne: async () => { throw Error('unavailable'); } } : db.collection(key) };
  await expect(applyScanResults(broken, [{ ...a, ip: b.ip }], { scanSource: 'one' })).rejects.toThrow('unavailable');
  const pending = await get(a);
  expect(pending.pendingNetworkEvents[0].previousIp).toBe(a.ip);
  await scan([a]);
  expect((await get(a)).pendingNetworkEvents).toBeUndefined();
  expect(await events()).toEqual(['network.device_ip_changed', 'network.device_ip_changed']);
  const route = '/network/devices/' + pending._id + '/history?limit=1';
  const first = (await request(app).get(route).expect(200)).body.data;
  const second = (await request(app).get(route + '&before=' + first.next).expect(200)).body.data;
  expect(first.events[0].ip).toBe(a.ip);
  expect(second.events[0].ip).toBe(b.ip);
  expect(second.next).toBeNull();
  await request(app).get(route + '&before=bad').expect(400);
  await request(app).get('/network/devices/no/history').expect(400);
});

test('a manual result and an empty sweep do not advance full-inventory freshness', async () => {
  const post = extra => request(app).post('/network/scan-results').send({
    scannerId: 'one', cidr, devices: [a], sweepStartedAt: ++clock, ...extra
  }).expect(200);
  await post({ devices: [] });
  await post({ requestId: new ObjectId().toString() });
  const scanner = () => db.collection('network_scanners').findOne({ scannerId: 'one' });
  expect((await scanner()).lastScanAt).toBeUndefined();
  await post({});
  expect((await scanner()).lastScanAt).toBeInstanceOf(Date);
});

test('reduces repeated evidence inside one sweep, refuses stale confirmations, and waits for two sweeps', async () => {
  await scan([a, { ...a, mac: a.mac.toLowerCase() }]);
  expect(classifyDevice(await get(a)).confirmed).toBe(false);
  await scan([a], 'one', { requestId: 'manual' });
  expect(classifyDevice(await get(a)).confirmed).toBe(false);
  await scan([a]);
  expect(classifyDevice(await get(a)).confirmed).toBe(true);
  expect(classifyDevice(await get(a), { now: Date.now() + 86400000 }).confirmed).toBe(false);
  await scan([b]);
  expect(classifyDevice(await get(a)).confirmed).toBe(false);
});

test('losing MAC visibility neither creates a phantom nor assigns a name to a new address owner', async () => {
  await scan([a]);
  await devices.updateOne({ mac: a.mac }, { $set: { alias: 'existing' } });
  await scan([{ ip: a.ip }]); await scan([{ ip: a.ip }]);
  expect(await devices.countDocuments()).toBe(1);
  expect((await get(a)).sightings[0].misses).toBe(0);
  await scan([{ ...b, ip: a.ip }]);
  expect((await get(b)).alias).toBe('');
  expect((await get(a)).alias).toBe('existing');
});

test('a single IP claimed by different collectors is not a confirmed arrival', async () => {
  await scan([a]);
  await scan([{ ...b, ip: a.ip }], 'two');
  await scan([{ ...b, ip: a.ip }], 'two');
  expect((await get(b)).identityConflict).toBe(true);
  expect(classifyDevice(await get(b)).confirmed).toBe(false);
  expect(await events()).toEqual(['network.device_identity_conflict']);
});

test('an incomplete XML subnet sweep cannot mark other records missing even with pruning requested', async () => {
  await scan([a, b]);
  const post = total => request(app).post('/network/scan-results').send({
    scannerId: 'one', cidr, format: 'nmap-xml', pruneMissing: true, sweepStartedAt: ++clock,
    xml: '<nmaprun><host><status state="up"/><address addrtype="ipv4" addr="' + b.ip +
      '"/><address addrtype="mac" addr="' + b.mac + '"/></host><runstats><finished exit="success"/>' +
      '<hosts up="1" total="' + total + '"/></runstats></nmaprun>'
  }).expect(200);
  expect((await post(1)).body.data.complete).toBe(false);
  expect((await get(a)).sightings[0].misses).toBe(0);
  expect((await post(256)).body.data.complete).toBe(true);
  expect((await get(a)).sightings[0].misses).toBe(1);
});

test('dropping an activity entry does not truncate durable history or reassign an IP-only identity', async () => {
  await scan([{ ip: a.ip }]);
  await devices.updateOne({ mac: '' }, { $set: { alias: 'unverified', notes: 'legacy' } });
  await scan([a]);
  expect(await get(a)).toMatchObject({ alias: '', notes: '' });
  expect(await devices.findOne({ mac: '' })).toMatchObject({ alias: 'unverified', notes: 'legacy', status: 'offline' });
  await scan([{ ...a, ip: b.ip }]);
  await db.collection('appevents').deleteMany({});
  expect(await history.countDocuments({ type: 'network.device_ip_changed' })).toBe(1);
});

test('a simultaneous identity collision is recorded once and neither claimant can trigger an arrival', async () => {
  const both = [a, { ...b, ip: a.ip }];
  await scan(both); await scan(both);
  expect(await devices.countDocuments({ identityConflict: true })).toBe(2);
  expect(classifyDevice(await get(a)).state).not.toBe('online');
  expect(classifyDevice(await get(b)).confirmed).toBe(false);
  expect(await history.countDocuments({ type: 'network.device_identity_conflict' })).toBe(2);
});

test('bounded changes distinguish first records, returns and reassigned addresses across page boundaries', async () => {
  await scan([a, b]);
  await scan([b]);
  await scan([b]);
  await scan([a, b]);
  await scan([{ ...b, ip: a.ip }]);
  const rows = [];
  let before;
  do {
    const page = await request(app).get('/network/changes').query({ since: '0', limit: 1, before }).expect(200);
    expect(page.body.data.events).toHaveLength(1);
    rows.push(...page.body.data.events);
    before = page.body.data.next;
    expect(rows.length).toBeLessThan(12);
  } while (before);
  expect(rows.filter(e => e.type === 'network.first_record')).toHaveLength(2);
  expect(rows).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'network.first_record', ip: b.ip, scanSource: 'one' }),
    expect.objectContaining({ type: 'network.device_returned', ip: a.ip }),
    expect.objectContaining({ type: 'network.ip_reassigned', previousMac: a.mac }),
    expect.objectContaining({ type: 'network.device_offline', reason: 'address_reassigned' })
  ]));
  expect(new Set(rows.map(r => r._id)).size).toBe(rows.length);
  expect(rows.map(r => r.at)).toEqual(rows.map(r => r.at).sort().reverse());
  for (const query of [{}, { since: 0, before: 'wrong' }, { since: 1, limit: 21 }]) {
    await request(app).get('/network/changes').query(query).expect(400);
  }
});

test('retirement preserves history and identity, refuses replays and removes the scanner from coverage', async () => {
  const { registerScanner, retireScanner, hasActiveScanner } = require('../../services/networkAgentService');
  const registry = db.collection('network_scanners');
  await registerScanner(db, { scannerId: 'old', lastScanAt: new Date() });
  await expect(retireScanner(db, 'old')).rejects.toThrow(/heartbeat/);
  await expect(retireScanner(db, 'missing')).rejects.toThrow(/Unknown/);
  await scan([a], 'old');
  await scan([{ ...a, ip: b.ip }], 'old');
  const row = await get(a);
  const transitions = await history.find().toArray();
  expect(transitions.length).toBeGreaterThan(0);
  await registry.updateOne({ scannerId: 'old' }, { $set: { lastSeen: new Date(Date.now() - 360000) } });
  const prior = await registry.findOne({ scannerId: 'old' });
  expect(await retireScanner(db, 'old')).toBe('retired');
  const archived = await registry.findOne({ scannerId: 'old' });
  expect(archived).toEqual({ ...prior, retiredAt: expect.any(Date) });
  expect(await retireScanner(db, 'old')).toBe('already retired');
  await request(app).get('/network/scan-requests?scannerId=old').expect(410);
  for (const [scannerId, scanSource] of [['old', 'other'], ['other', 'old']]) {
    await request(app).post('/network/scan-results').send({ scannerId, scanSource, devices: [b] }).expect(410);
  }
  expect(await registry.find().toArray()).toEqual([archived]);
  expect(await devices.find().toArray()).toEqual([row]);
  expect(await history.find().toArray()).toEqual(transitions);
  expect(await hasActiveScanner(db)).toBe(false);
  const read = async () => (await request(app).get('/network/agents').expect(200)).body.data;
  expect((await read()).coverage).toEqual({ expected: 0, retired: 1, covered: 0, active: 0, fresh: 0, status: 'unconfigured' });
  await registerScanner(db, { scannerId: 'current', lastScanAt: new Date() });
  expect((await read()).coverage).toEqual({ expected: 1, retired: 1, covered: 1, active: 1, fresh: 1, status: 'complete' });
  expect((await read()).scanners.find(s => s.scannerId === 'old')).toMatchObject({ state: 'retired', active: false, alertReason: null });
  const sweep = require('../../services/activityWatch').sweep;
  expect((await sweep(db, new Date(), new Date(0))).collectorsSilent).toBe(0);
});
