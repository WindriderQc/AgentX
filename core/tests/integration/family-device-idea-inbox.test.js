'use strict';

// The idea inbox holds what Nestor and the mail catch-up noted for the owner.
// Its routes live under /api/family, a prefix a device pinned to Famille may
// use, but no family page reads them: a pinned device must not reach them.

const request = require('supertest');
const { app } = require('../../src/app');
const MemoryNote = require('../../models/MemoryNote');
const PlanningItem = require('../../models/PlanningItem');
const { ownerOnly } = require('../../surfaces/household/family-device');

const FACT = 'Synthetic fact found in the owner mail';
const send = (client, [method, path, body]) => (method === 'GET' ? client.get(path) : client.post(path).send(body));

test('the owner-only guard refuses a pinned device, and passes an owner unlock or an unpinned device', () => {
  const outcome = familyDevice => {
    const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    let passed = false;
    ownerOnly({ familyDevice }, res, () => { passed = true; });
    return passed ? 'passed' : `${res.code} ${res.body.code}`;
  };
  expect(outcome(undefined)).toBe('passed');
  expect(outcome({ label: 'Tablet', tokenHash: 'synthetic' })).toBe('403 FAMILY_DEVICE_PINNED');
  // A pin Core could not verify stays locked.
  expect(outcome({ label: 'Family device', unverified: true })).toBe('403 FAMILY_DEVICE_PINNED');
  expect(outcome({ label: 'Tablet', tokenHash: 'synthetic', unlockedUntil: Date.now() + 60000 })).toBe('passed');
});

test('a pinned family device cannot read, promote or set aside an owner idea; the owner device still can', async () => {
  const owner = request.agent(app);
  const noted = await owner.post('/api/secretary/catchup/proposals')
    .send({ kind: 'memory', text: FACT, key: 'c'.repeat(32) }).expect(201);
  const idea = noted.body.data.idea;
  expect(idea).toMatchObject({ origin: 'secretary', status: 'inbox', memory: true });

  const tablet = request.agent(app);
  await tablet.post('/api/household/family-device/pin').send({ label: 'Synthetic tablet' }).expect(201);
  const promote = `/api/family/ideas/${idea.id}/promote`;
  const setAside = `/api/family/ideas/${idea.id}/set-aside`;
  for (const attempt of [['GET', '/api/family/ideas'], ['POST', promote, { targetType: 'memory' }], ['POST', setAside, { action: 'reject' }]]) {
    const refused = await send(tablet, attempt);
    expect([attempt[1], refused.status, refused.body.code]).toEqual([attempt[1], 403, 'FAMILY_DEVICE_PINNED']);
  }
  // Other spellings of the same routes: Express still routes some of them
  // (letter case, trailing or doubled slash). None may answer.
  const spellings = [['GET', '/api/family/ideas/'], ['GET', '/api/family/Ideas'], ['GET', '/api/family//ideas'], ['GET', '/api/family/%69deas'],
    ['POST', `/api/family//IDEAS/${idea.id}/promote/`, { targetType: 'memory' }], ['POST', `/api/family//ideas/${idea.id}/set-aside`, { action: 'park' }]];
  for (const attempt of spellings) {
    const answer = await send(tablet, attempt);
    expect([attempt[1], [403, 404].includes(answer.status)]).toEqual([attempt[1], true]);
    expect(JSON.stringify(answer.body)).not.toContain(FACT);
  }
  expect(await PlanningItem.findById(idea.id).lean()).toMatchObject({ status: 'inbox' });
  expect(await MemoryNote.countDocuments({})).toBe(0);
  // What the family pages themselves call stays open on the tablet.
  await tablet.get('/api/family/profiles').expect(200);
  await tablet.get('/api/family/shopping').expect(200);

  const listed = (await owner.get('/api/family/ideas').expect(200)).body.data.ideas;
  expect(listed.map(entry => entry.id)).toContain(idea.id);
  const promoted = await owner.post(promote).send({ targetType: 'memory' }).expect(201);
  expect(promoted.body.data.idea).toMatchObject({ status: 'promoted', promotedTask: { kind: 'memory' } });
  expect(await MemoryNote.countDocuments({ text: FACT })).toBe(1);
});
