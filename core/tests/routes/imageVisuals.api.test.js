'use strict';
const { randomUUID, createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');
const { createRouter } = require('../../routes/local-images');
const parsers = require('../../src/middleware/productRequestParsers');
const Revision = require('../../models/ImageVisualRevision');
const family = require('../../surfaces/household/family-device');
const { createAgentXProfileGuard } = require('../../../shared/agentxRuntimeProfile');

const app = express();
parsers(app, express);
app.use('/api/images', createRouter());
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ message: err.type }));
const endpoint = '/api/images/visuals';
const post = (suffix, body) => request(app).post(endpoint + suffix).send(body);
const get = suffix => request(app).get(endpoint + suffix);
const bytes = (seed = 1, width = 340, height = 128) => sharp({ create: { width, height, channels: 4,
  background: { r: seed, g: 55, b: 17, alpha: .5 } } });
const url = (file, mime = 'png') => 'data:image/' + mime + ';base64,' + file.toString('base64');
const input = (file, extra = {}) => ({ requestId: randomUUID(), name: 'Écusson', aliases: ['Club'], category: 'logo', dataUrl: url(file), ...extra });
const v = (id, version = 1) => '/' + id + '/versions/' + version;
const save = async (file, extra) => (await post('', input(file, extra)).expect(201)).body.item;

beforeEach(async () => { await Revision.deleteMany({}); });

test('a transparent PNG remains byte-identical and the separate thumbnail is bounded and private', async () => {
  const png = await bytes().png().toBuffer();
  const item = await save(png);
  expect(item).toEqual({ id: expect.any(String), name: 'Écusson', aliases: ['Club'], category: 'logo',
    width: 340, height: 128, mime: 'image/png', sha256: createHash('sha256').update(png).digest('hex'), version: 1, archived: false });
  const listed = await get('').expect(200);
  expect(listed.body).toEqual({ ok: true, items: [item], total: 1 });
  const original = await get(v(item.id) + '/image').expect('Content-Type', 'image/png').expect(200);
  expect(original.body.equals(png)).toBe(true);
  const thumb = await get(v(item.id) + '/thumbnail').expect('Content-Type', 'image/png').expect(200);
  const { data, info } = await sharp(thumb.body).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ channels: 4, width: 256 });
  expect(data[3]).toBeGreaterThan(120);
  expect(data[3]).toBeLessThan(135);
  for (const reply of [listed, original, thumb]) {
    expect(reply.headers['cache-control']).toBe('private, no-store');
    expect(reply.headers['x-content-type-options']).toBe('nosniff');
  }
});

test.each(['jpeg', 'png'])('oriented %s dimensions match the browser, keeping original metadata out of previews', async mime => {
  const file = await bytes(3)[mime]().withMetadata({ orientation: 6 }).toBuffer();
  const item = await save(file, { dataUrl: url(file, mime) });
  expect(item).toMatchObject({ width: 128, height: 340, mime: 'image/' + mime });
  const preview = (await get(v(item.id) + '/thumbnail').expect(200)).body;
  const meta = await sharp(preview).metadata();
  expect(meta.height).toBe(256);
  expect(meta.width).toBeLessThan(110);
  expect(meta.exif).toBeUndefined();
  const original = await get(v(item.id) + '/image').expect(200);
  expect(original.body.equals(file)).toBe(true);
});

test('an immutable file revision, a rename and an archive change the latest search only', async () => {
  const first = await bytes().png().toBuffer(), next = await bytes(2).png().toBuffer();
  const { id } = await save(first);
  const versions = '/' + id + '/versions', archive = '/' + id + '/archive';
  const update = input(next, { expectedVersion: 1 });
  const second = await post(versions, update).expect(201);
  expect(second.body.item.version).toBe(2);
  const rename = { requestId: randomUUID(), expectedVersion: 2, name: 'Ice', aliases: ['Gelée'], category: 'other' };
  const third = await post(versions, rename).expect(201);
  expect(third.body.item).toMatchObject({ version: 3, sha256: second.body.item.sha256 });
  expect((await get('?q=ecusson')).body.total).toBe(0);
  expect((await get('?q=geLee')).body.items).toEqual([third.body.item]);
  const hide = { requestId: randomUUID(), expectedVersion: 3, archived: true };
  const fourth = await post(archive, hide).expect(200);
  expect(fourth.body.item).toMatchObject({ version: 4, archived: true });
  expect((await get('')).body.total).toBe(0);
  expect((await get('?archived=1')).body.items).toEqual([fourth.body.item]);
  await post(versions, { ...rename, requestId: randomUUID(), expectedVersion: 4 }).expect(409);
  const restore = { requestId: randomUUID(), expectedVersion: 4, archived: false };
  const fifth = await post(archive, restore).expect(200);
  expect((await get('')).body.items).toEqual([fifth.body.item]);
  expect((await post(versions, update).expect(201)).body).toEqual(second.body);
  expect((await post(archive, hide).expect(200)).body).toEqual(fourth.body);
  for (let version = 1; version <= 5; version++) {
    const res = await get(v(id, version) + '/image').expect(200);
    expect(res.body.equals(version === 1 ? first : next)).toBe(true);
  }
  expect(await Revision.countDocuments({ original: { $exists: true } })).toBe(2);
  expect(await Revision.countDocuments()).toBe(5);
});

test('a concurrent replay converges, distinct requests conflict and no identical import is duplicated', async () => {
  const body = input(await bytes().png().toBuffer());
  const [a, b] = await Promise.all([post('', body), post('', body)]);
  expect(a.status).toBe(201);
  expect(a.body).toEqual(b.body);
  const id = a.body.item.id;
  const duplicate = await post('', { ...body, requestId: randomUUID(), name: 'Other' }).expect(409);
  expect(duplicate.body.code).toBe('VISUAL_DUPLICATE');
  expect(duplicate.body.existing).toEqual(a.body.item);
  const reuse = await post('', { ...body, name: 'Changed' }).expect(409);
  expect(reuse.body.code).toBe('VISUAL_REQUEST_CONFLICT');
  const writes = await Promise.all([2, 3].map(async n =>
    post('/' + id + '/versions', input(await bytes(n).png().toBuffer(), { expectedVersion: 1 }))));
  expect(writes.map(r => r.status).sort()).toEqual([201, 409]);
  expect(writes.find(r => r.status === 409).body.code).toBe('VISUAL_CONFLICT');
  const prior = await post('', { ...body, requestId: randomUUID() }).expect(409);
  expect(prior.body.message).toContain('earlier revision');
  expect(prior.body.existing).toEqual(writes.find(r => r.status === 201).body.item);
  expect(await Revision.countDocuments()).toBe(2);
});

test('pagination and literal search apply to current names, aliases and categories', async () => {
  for (const index of [1, 2, 3]) await save(await bytes(index).png().toBuffer(), { name: 'Sky ' + index });
  const first = await get('?limit=2&offset=0&q=logo').expect(200), last = await get('?limit=2&offset=2&q=sky').expect(200);
  expect(first.body.total).toBe(3);
  expect(first.body.items).toHaveLength(2);
  expect(last.body.items).toHaveLength(1);
  expect(new Set([...first.body.items, ...last.body.items].map(row => row.id)).size).toBe(3);
  for (const q of ['.*', '$category']) expect((await get('').query({ q })).body.total).toBe(0);
  for (const query of ['?offset=-1', '?archived=yes', '?q=X&q=Y', '?limit=25']) await get(query).expect(400);
});

test('invalid, animated, malformed or oversized inputs are rejected without any writes', async () => {
  const png = await bytes().png().toBuffer(), data = input(png);
  const fake = Buffer.from(png); fake.write('acTL', 37);
  const long = await bytes(1, 8193, 1).png().toBuffer();
  for (const patch of [
    { category: 'external' }, { name: ' ' }, { aliases: Array(9).fill('alias') }, { requestId: 'id' },
    { dataUrl: url(png, 'jpeg') }, { dataUrl: url(png.subarray(0, 35)) }, { dataUrl: url(fake) },
    { dataUrl: url(long) }, { dataUrl: url(Buffer.from('bad')) }, { dataUrl: data.dataUrl + '!' },
    { dataUrl: 'https://example.invalid/photo' }, { share: true },
  ]) {
    const failed = await post('', { ...data, ...patch }).expect(400);
    expect(failed.body).toMatchObject({ ok: false, code: 'VISUAL_INVALID' });
  }
  await post('', { ...data, dataUrl: url(Buffer.alloc(8 * 1024 * 1024 + 1)) }).expect(413);
  expect(await Revision.countDocuments()).toBe(0);
});

test('only visual imports receive enough JSON capacity for an 8 MiB source', async () => {
  // An ancillary PNG chunk fills the envelope without needing a large bitmap.
  const small = await bytes().png().toBuffer();
  const chunk = Buffer.alloc(8 * 1024 * 1024 - small.length);
  chunk.writeUInt32BE(chunk.length - 12);
  chunk.write('vpAg', 4);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  const png = Buffer.concat([small.subarray(0, -12), chunk, small.subarray(-12)]);
  const data = input(png);
  const saved = await post('', data).expect(201);
  const id = saved.body.item.id;
  const original = await get(v(id) + '/image').expect(200);
  expect(original.body.equals(png)).toBe(true);
  await post('/' + id + '/versions', { ...data, requestId: randomUUID(), expectedVersion: 1, name: 'Renamed' }).expect(201);
  await post('/' + randomUUID() + '/archive', data).expect(413);
  await request(app).post('/api/images/operations').send(data).expect(413);
});

test('the demo profile and a pinned family browser cannot read, preview or write private visuals', async () => {
  const demo = express();
  demo.use(createAgentXProfileGuard('demo'));
  demo.use('/api/images', createRouter());
  await request(demo).get(endpoint).expect(404);
  const privateApp = express();
  privateApp.use(require('cookie-parser')());
  family.register({ app: privateApp, mongoose, standardJsonParser: express.json(),
    ownerUnlock: { activeUntil: async () => null },
    envelope: (res, data, code) => res.status(code).json({ data }),
    fail: (res, code) => res.status(code).json({ ok: false }) });
  privateApp.use('/api/images', createRouter());
  const { id } = await save(await bytes().png().toBuffer());
  const tablet = request.agent(privateApp);
  await tablet.get(endpoint).expect(200);
  await tablet.post('/api/household/family-device/pin').send({ label: 'Fixture' }).expect(201);
  for (const path of ['', v(id) + '/image', v(id) + '/thumbnail']) await tablet.get(endpoint + path).expect(403);
  for (const path of ['', '/' + id + '/versions', '/' + id + '/archive']) await tablet.post(endpoint + path).send({}).expect(403);
  expect(await Revision.countDocuments()).toBe(1);
});

test('missing or corrupt image data never becomes an image response', async () => {
  const item = await save(await bytes().png().toBuffer());
  await get(v(item.id, 2) + '/image').expect(404);
  await Revision.updateOne({ visualId: item.id }, { $set: { original: Buffer.from('bad'), thumbnail: Buffer.from('bad') } });
  for (const part of ['image', 'thumbnail']) {
    const failed = await get(v(item.id) + '/' + part).expect(503);
    expect(failed.body).toEqual({ ok: false, code: 'VISUAL_UNAVAILABLE', message: 'The stored image could not be verified.' });
  }
});
