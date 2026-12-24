'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { PNG } = require('pngjs');
const { createAgentXProfileGuard } = require('../../../shared/agentxRuntimeProfile');
const { allowedForFamilyDevice } = require('../../surfaces/household/family-device');
const createRouter = require('../../routes/station-clouds');

const route = '/api/station/clouds';
const acquiredAt = '2030-04-05T00:00:00.000Z';
const image = PNG.sync.write({ width: 2, height: 1, data: Buffer.alloc(8, 255) });
let directory, clock;
beforeEach(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'clouds-'));
  clock = Date.parse(acquiredAt) + 3600000;
});
afterEach(() => fs.rm(directory, { recursive: true, force: true }));

function server({ profile = 'full', familyDevice, location = directory } = {}) {
  const app = express();
  app.use(createAgentXProfileGuard(profile));
  app.use((req, res, next) => { req.familyDevice = familyDevice; next(); });
  app.use('/api/station', createRouter({ directory: location, now: () => clock }));
  return request(app);
}

async function publish(bytes = image, date = acquiredAt) {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const file = path.join(directory, sha256 + '.img');
  await fs.writeFile(file, bytes);
  await fs.writeFile(path.join(directory, 'current.json'), JSON.stringify({ sha256, acquiredAt: date }));
  return file;
}

test('metadata and the original image use acquisition time, including the six-hour expiry boundary', async () => {
  await publish();
  const owner = server();
  const [map, meta] = await Promise.all([owner.get(route).expect(200), owner.get(route + '/meta').expect(200)]);
  expect(map.body).toEqual(image);
  expect(map.headers['content-type']).toBe('image/png');
  expect(map.headers['x-clouds-acquired-at']).toBe(acquiredAt);
  for (const result of [map, meta]) expect(result.headers['cache-control']).toBe('private, no-store');
  expect(meta.body.data).toEqual({ mimeType: 'image/png', width: 2, height: 1, acquiredAt,
    expiresAt: '2030-04-05T06:00:00.000Z', stale: false, attribution: 'Contains modified EUMETSAT data' });
  clock = Date.parse(meta.body.data.expiresAt);
  expect((await owner.get(route + '/meta')).body.data).toEqual({ ...meta.body.data, stale: true });
  expect((await owner.get(route)).body).toEqual(image);
});

test('invalid, missing and older publications cannot replace or refresh a valid map', async () => {
  const owner = server();
  const file = await publish();
  await owner.get(route).expect(200);
  await fs.unlink(file);
  await owner.get(route).expect(200);
  await publish(image.subarray(0, 40), '2030-04-05T00:05:00Z');
  expect((await owner.get(route)).body).toEqual(image);
  await publish(image, '2030-04-04T23:59:59Z');
  expect((await owner.get(route + '/meta')).body.data.acquiredAt).toBe(acquiredAt);
  const next = PNG.sync.write({ width: 2, height: 1, data: Buffer.alloc(8, 50) });
  await publish(next, '2030-04-05T00:59:00Z');
  const updated = await owner.get(route).expect(200);
  expect(updated.body).toEqual(next);
  expect(updated.headers['x-clouds-acquired-at']).toBe('2030-04-05T00:59:00.000Z');
});

test.each([route, route + '/meta'])('reports unavailable without exposing file details on %s', async endpoint => {
  for (const location of ['', 'relative', directory]) {
    const result = await server({ location }).get(endpoint).expect(503);
    expect(result.body).toMatchObject({ status: 'error', code: 'STATION_CLOUDS_UNAVAILABLE', message: expect.stringMatching(/indisponible/) });
    expect(result.text).not.toContain(directory);
  }
});

test('rejects invalid dates, truncated bytes, hash mismatches, symlinks and oversized input', async () => {
  const owner = server();
  for (const date of ['2030-02-30T00:00:00Z', '2030-04-05T02:00:00Z', 'yesterday', null]) {
    await publish(image, date);
    await owner.get(route).expect(503);
  }
  await publish(image.subarray(0, 45));
  await owner.get(route).expect(503);
  const file = await publish();
  await fs.appendFile(file, 'extra');
  await owner.get(route).expect(503);
  await fs.unlink(file);
  await fs.writeFile(path.join(directory, 'target'), image);
  await fs.symlink('target', file);
  await owner.get(route).expect(503);
  await fs.unlink(file);
  await publish();
  await fs.truncate(file, 16 * 1024 * 1024 + 1);
  await owner.get(route).expect(503);
});

test.each([route, route + '/meta'])('owner-only and read-only on %s', async endpoint => {
  await publish();
  expect(allowedForFamilyDevice({ method: 'GET', path: endpoint })).toBe(false);
  await server({ familyDevice: {} }).get(endpoint).expect(403);
  await server({ familyDevice: { unlockedUntil: clock + 1000 } }).get(endpoint).expect(200);
  await server({ profile: 'demo' }).get(endpoint.toUpperCase()).expect(404);
  await server().get(endpoint + '?file=other').expect(400);
  await server().post(endpoint).expect(404);
});
