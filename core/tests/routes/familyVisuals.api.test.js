'use strict';

const { randomUUID } = require('node:crypto');
const express = require('express');
const mongoose = require('mongoose');
const request = require('supertest');
const sharp = require('sharp');
const library = require('../../src/services/images/visualLibrary');
const family = require('../../src/services/images/familyVisuals');
const Revision = require('../../models/ImageVisualRevision');
const Family = require('../../models/FamilyVisualRevision');
const device = require('../../surfaces/household/family-device');
const { createAgentXProfileGuard } = require('../../../shared/agentxRuntimeProfile');

const workshop = '/api/images/visuals';
const endpoint = '/api/voice-personas/family/visuals';
const app = express();
app.use(require('cookie-parser')());
device.register({
  app, mongoose, standardJsonParser: express.json(), ownerUnlock: { activeUntil: async () => null },
  envelope: (res, data, code) => res.status(code).json({ data }),
  fail: (res, code) => res.status(code).json({ ok: false })
});
require('../../src/middleware/productRequestParsers')(app, express);
app.use('/api/images', require('../../routes/local-images').createRouter());
app.use(endpoint, require('../../routes/family-visuals').createRouter());
const original = (red, width = 320) => sharp({ create: {
  width, height: 120, channels: 4, background: { r: red, g: 58, b: 72, alpha: .5 }
} });
const upload = file => 'data:image/png;base64,' + file.toString('base64');
const create = async (red = 90, dataUrl) => (await request(app).post(workshop).send({
  requestId: randomUUID(), category: 'logo', name: 'Private original', aliases: ['Private alias'],
  dataUrl: dataUrl || upload(await original(red).png().toBuffer())
}).expect(201)).body.item;
const body = (patch = {}) => ({ requestId: randomUUID(), expectedVersion: 0, sourceVersion: 1, name: 'Lac',
  aliases: ['Écusson du club'], uses: ['sticker'], ...patch });
const remove = expectedVersion => ({ requestId: randomUUID(), expectedVersion, withdraw: true });
const privateUrl = item => workshop + '/' + item.id + '/family';
const publish = (item, payload) => request(app).post(privateUrl(item)).send(payload);
const shared = async (item, patch) => (await publish(item, body(patch)).expect(200)).body.share;
const path = (share, use = 'sticker', part = 'image') => [endpoint, share.id, share.version, use, part].join('/');
const denied = { ok: false, code: 'FAMILY_VISUAL_UNAVAILABLE' };

beforeEach(async () => {
  await Promise.all([Family.deleteMany({}), Revision.deleteMany({})]);
});
afterEach(() => jest.restoreAllMocks());

test('pinned devices only see an explicitly published copy and cannot administer it', async () => {
  const tablet = request.agent(app);
  await tablet.post('/api/household/family-device/pin').send({ label: 'Fixture' }).expect(201);
  const item = await create();
  const url = privateUrl(item);
  await request(app).get(url).expect(200, { ok: true, share: null });
  await tablet.get(endpoint + '?use=sticker').expect(200, { ok: true, items: [] });
  const share = await shared(item);
  expect(share).toEqual({ id: expect.any(String), sourceVersion: 1, version: 1, active: true,
    name: 'Lac', aliases: ['Écusson du club'], uses: ['sticker'], width: 320, height: 120 });
  expect(share.id).not.toBe(item.id);
  await request(app).get(url).expect(200, { ok: true, share });
  const { active, sourceVersion, ...visible } = share;
  const list = await tablet.get(endpoint + '?use=sticker').expect(200, { ok: true, items: [visible] });
  const image = await tablet.get(path(share)).expect('Content-Type', 'image/png').expect(200);
  const thumb = await tablet.get(path(share, 'sticker', 'thumbnail')).expect(200);
  const missing = await tablet.get(path(item)).expect(404, denied);
  for (const res of [list, image, thumb, missing]) {
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  }
  for (const href of [workshop, url, url + '/preview/1', url + '/current/1', workshop + '/' + item.id + '/versions/1/image']) {
    await tablet.get(href).expect(403);
  }
  await tablet.post(url).send(remove(1)).expect(403);
  await tablet.post(endpoint).send(body()).expect(404, denied);
  await tablet.get(endpoint + '?use=sticker&q=Private').expect(200, { ok: true, items: [] });
  await tablet.get(endpoint + '?use=background').expect(200, { ok: true, items: [] });
  for (const href of [path(share, 'background'), path(share, 'guide'), path(share, 'sticker', 'original'),
    path(share) + '?sourceVersion=1', path({ ...share, id: 'x' }), path({ ...share, version: 2 })]) {
    await tablet.get(href).expect(404, denied);
  }
  expect(await Family.countDocuments()).toBe(1);
  const demo = express();
  demo.use(createAgentXProfileGuard('demo'));
  demo.use(endpoint, require('../../routes/family-visuals').createRouter());
  await request(demo).get(endpoint + '?use=sticker').expect(404);
});

test('the Family library leaves the existing Household photo and generated handlers reachable', async () => {
  const mounted = express();
  mounted.use(endpoint, require('../../routes/family-visuals').createRouter());
  mounted.get([endpoint + '/file', endpoint + '/generated'], (_req, res) => res.sendStatus(204));
  for (const part of ['file', 'generated']) await request(mounted).get(endpoint + '/' + part).expect(204);
});

test.each(['jpeg', 'png'])('the oriented %s preview matches the metadata-free Family copy and keeps visible colors', async mime => {
  const file = await original(33)[mime]().withMetadata({ orientation: 6 }).toBuffer();
  const item = await create(0, 'data:image/' + mime + ';base64,' + file.toString('base64'));
  const preview = await request(app).get(privateUrl(item) + '/preview/1').expect(200);
  expect(preview.headers['cache-control']).toBe('private, no-store');
  expect(await Family.countDocuments()).toBe(0);
  const share = await shared(item, { uses: ['background', 'sticker'], aliases: [] });
  expect(share).toMatchObject({ width: 120, height: 320, aliases: [] });
  const image = await request(app).get(path(share, 'background')).expect('Content-Type', 'image/png').expect(200);
  expect(image.body.equals(preview.body)).toBe(true);
  const compare = await request(app).get(privateUrl(item) + '/current/1').expect(200);
  expect(compare.body.equals(image.body)).toBe(true);
  const thumbnail = await request(app).get(path(share, 'sticker', 'thumbnail')).expect(200);
  for (const [response, height] of [[image, 320], [thumbnail, 256]]) {
    const meta = await sharp(response.body).metadata();
    expect(meta).toMatchObject({ height, format: 'png' });
    for (const key of ['exif', 'xmp', 'iptc', 'icc', 'orientation']) expect(meta[key]).toBeUndefined();
  }
  const privatePixels = await sharp(file).rotate().ensureAlpha().raw().toBuffer();
  expect((await sharp(image.body).raw().toBuffer()).equals(privatePixels)).toBe(true);
});

test('fully transparent pixels do not smuggle hidden colors into public bytes', async () => {
  const pixels = Buffer.from([10, 50, 90, 0, 10, 52, 90, 127, 20, 40, 30, 255]);
  const png = await sharp(pixels, { raw: { width: 3, height: 1, channels: 4 } }).png().toBuffer();
  const item = await create(0, upload(png));
  const response = await request(app).get(path(await shared(item))).expect(200);
  expect([...await sharp(response.body).raw().toBuffer()]).toEqual([0, 0, 0, 0, 10, 52, 90, 127, 20, 40, 30, 255]);
  expect((await library.image(item.id, '1')).bytes.equals(png)).toBe(true);
});

test('typed and spoken selections apply scope and use before normalized aliases without guessing homonyms', async () => {
  const first = await shared(await create(32)), second = await shared(await create(33), { name: 'River' });
  const third = await shared(await create(34), { uses: ['background'] });
  const result = await request(app).get(endpoint).query({ use: 'sticker', q: 'éCUSSON–du' }).expect(200);
  const spoken = await family.resolve('sticker', 'Ecusson,  du CLUB!');
  expect(spoken).toEqual(result.body.items);
  expect(spoken.map(row => row.id).sort()).toEqual([first.id, second.id].sort());
  expect(await family.resolve('sticker', 'club')).toEqual([]);
  expect(await family.resolve('sticker', '  ')).toEqual([]);
  expect(await family.resolve('background', 'LAC')).toEqual([expect.objectContaining({ id: third.id })]);
  await publish(await create(35), body({ uses: ['guide'] })).expect(400);
  await request(app).get(endpoint + '?use=sticker&q=.*').expect(200, { ok: true, items: [] });
  for (const suffix of ['', '?use=guide', '?use=sticker&version=1', '?use=sticker&q=a&q=b', '?use=sticker&use=background']) {
    await request(app).get(endpoint + suffix).expect(400, denied);
  }
});

test('an old Workshop selection cannot silently replace the approved Family version', async () => {
  const item = await create(64);
  const payload = body();
  const first = (await publish(item, payload).expect(200)).body.share;
  const bytes = (await request(app).get(path(first)).expect(200)).body;
  const next = await original(50, 120).png().toBuffer();
  const edit = { requestId: randomUUID(), expectedVersion: 1, category: 'photo', name: 'Winter', dataUrl: upload(next) };
  await request(app).post(workshop + '/' + item.id + '/versions').send(edit).expect(201);
  await request(app).get(privateUrl(item) + '/preview/1').expect(409);
  await publish(item, body({ expectedVersion: 1 })).expect(409);
  await request(app).get(privateUrl(item)).expect(200, { ok: true, share: first });
  expect((await request(app).get(path(first)).expect(200)).body.equals(bytes)).toBe(true);
  const second = await shared(item, { expectedVersion: 1, sourceVersion: 2, name: 'Snow', uses: ['background'] });
  expect(second).toMatchObject({ id: first.id, version: 2, width: 120, name: 'Snow' });
  await request(app).get(path(second, 'background')).expect(200);
  for (const part of ['image', 'thumbnail']) await request(app).get(path(first, 'sticker', part)).expect(404, denied);
  await request(app).get(privateUrl(item) + '/current/1').expect(404);
  expect(await family.list('sticker')).toEqual([]);
  expect(await family.resolve('background', 'Lac')).toEqual([]);
  const archive = { requestId: randomUUID(), expectedVersion: 2, archived: true };
  await request(app).post(workshop + '/' + item.id + '/archive').send(archive).expect(200);
  await publish(item, body({ expectedVersion: 2, sourceVersion: 3 })).expect(409);
  await request(app).get(path(second, 'background')).expect(200);
  const withdrawal = remove(2);
  const gone = await publish(item, withdrawal).expect(200);
  expect(gone.body.share).toMatchObject({ active: false, version: 3, name: 'Snow' });
  await request(app).get(privateUrl(item)).expect(200, gone.body);
  await publish(item, withdrawal).expect(200, gone.body);
  await publish(item, payload).expect(200, { ok: true, share: first });
  await request(app).get(endpoint + '?use=background').expect(200, { ok: true, items: [] });
  for (const part of ['image', 'thumbnail']) await request(app).get(path(second, 'background', part)).expect(404, denied);
  expect((await library.image(item.id, '3')).bytes.equals(next)).toBe(true);
});

test('concurrent identical requests converge and different changes race on one expected version', async () => {
  const item = await create();
  const initial = body();
  const [x, y] = await Promise.all([publish(item, initial), publish(item, initial)]);
  expect(x.status).toBe(200);
  expect(y.body).toEqual(x.body);
  const reuse = await publish(item, { ...initial, name: 'Other' }).expect(409);
  expect(reuse.body.code).toBe('VISUAL_REQUEST_CONFLICT');
  await publish(await create(2), initial).expect(409);
  const writes = await Promise.all([publish(item, remove(1)), publish(item, body({ expectedVersion: 1, name: 'Autumn' }))]);
  expect(writes.map(res => res.status).sort()).toEqual([200, 409]);
  const winner = writes.find(res => res.status === 200).body;
  await request(app).get(privateUrl(item)).expect(200, winner);
  expect(await Family.countDocuments()).toBe(2);
  await request(app).get(path(x.body.share)).expect(404, denied);
});

test('a withdrawal while a replacement is prepared wins and the stale write stays denied', async () => {
  const item = await create();
  const first = await shared(item);
  const read = library.image;
  jest.spyOn(library, 'image').mockImplementationOnce(async (...args) => {
    await publish(item, remove(1)).expect(200);
    return read(...args);
  });
  await publish(item, body({ expectedVersion: 1, name: 'Change' })).expect(409);
  await request(app).get(path(first)).expect(404, denied);
  expect(await family.list('sticker')).toEqual([]);
  const again = await shared(item, { expectedVersion: 2 });
  expect(again.version).toBe(3);
  await request(app).get(path(first)).expect(404, denied);
  await request(app).get(path(again)).expect(200);
});

test('a private archive during preparation invalidates the pending approval', async () => {
  const item = await create();
  const read = library.image;
  jest.spyOn(library, 'image').mockImplementationOnce(async (...args) => {
    await library.save('archive', item.id, { requestId: randomUUID(), expectedVersion: 1, archived: true });
    return read(...args);
  });
  await publish(item, body()).expect(409);
  expect(await family.list('sticker')).toEqual([]);
  expect(await Family.countDocuments()).toBe(0);
});

test('corrupt data fails closed, keeping an intact independent publication usable', async () => {
  const item = await create();
  const first = await shared(item);
  await Revision.updateOne({ visualId: item.id }, { $set: { original: Buffer.from('broken') } });
  await publish(item, body({ expectedVersion: 1, name: 'Replacement' })).expect(503);
  await request(app).get(path(first)).expect(200);
  await Family.updateOne({ shareId: first.id }, { $set: { image: Buffer.from('bad'), thumbnail: Buffer.from('bad') } });
  for (const part of ['image', 'thumbnail']) await request(app).get(path(first, 'sticker', part)).expect(503, denied);
  await publish(item, remove(1)).expect(200);
});

test('only explicit metadata, uses, valid revisions and request identities are accepted', async () => {
  const item = await create();
  for (const patch of [
    { aliases: ['<b>Alias</b>'] }, { aliases: Array(9).fill('x') }, { uses: [] }, { uses: ['sticker', 'sticker'] },
    { name: '' }, { name: 'x'.repeat(65) }, { name: '/private/path' }, { aliases: [' '] }, { dataUrl: 'extra' },
    { uses: 'sticker' }, { expectedVersion: -1 }, { sourceVersion: 0 }, { requestId: 'bad' }, { withdraw: true }
  ]) await publish(item, body(patch)).expect(400);
  await request(app).post(privateUrl(item)).type('text').send('text').expect(415);
  await publish(item, remove(0)).expect(409);
  expect(await Family.countDocuments()).toBe(0);
});
