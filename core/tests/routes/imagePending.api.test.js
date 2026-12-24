'use strict';
const { randomUUID } = require('node:crypto');
const express = require('express');
const request = require('supertest');
const { createRouter } = require('../../routes/local-images');
const ImageOperation = require('../../models/ImageOperation');
const app = express();
app.use(express.json());
app.use('/api/images', createRouter());
const endpoint = '/api/images/studio-action';
const lookup = action => request(app).get(endpoint).set('X-Image-Action-Key', action);
const fixture = () => ({ _id: randomUUID(), actionKey: randomUUID(), requestHash: 'a'.repeat(64),
  state: 'accepted', request: { prompt: 'Private fixture' }, profile: { id: 'quality' } });

beforeEach(async () => { await ImageOperation.deleteMany({}); });

test('checking an interrupted Workshop submission returns only its ID and does not start recovery', async () => {
  const record = fixture();
  await ImageOperation.create(record);
  const reply = await lookup(record.actionKey).expect(200);
  expect(reply.body).toEqual({ ok: true, operationId: record._id });
  expect(reply.headers['cache-control']).toBe('private, no-store');
  expect((await ImageOperation.findById(record._id).lean()).state).toBe('accepted');
  expect(await ImageOperation.countDocuments()).toBe(1);
});

test('a conversation action and a missing key produce the same empty receipt', async () => {
  const record = fixture();
  await ImageOperation.create({ ...record, conversation: { surface: 'household', sessionId: 'fixture', packId: 'demo', scopeId: 'fixture' } });
  const missing = await lookup(randomUUID()).expect(404);
  const scoped = await lookup(record.actionKey).expect(404);
  expect(scoped.body).toEqual(missing.body);
  expect(missing.body).toMatchObject({ ok: false, code: 'LOCAL_IMAGE_ERROR' });
  expect(missing.body).not.toHaveProperty('operationId');
});

test('receipt lookup requires a Workshop UUID in the request header', async () => {
  const record = fixture();
  await ImageOperation.create(record);
  await request(app).get(endpoint).query({ actionKey: record.actionKey }).expect(400);
  await lookup('conversation:scene:fixture').expect(400);
  await lookup(record._id).expect(404);
});

test('a refusal before registration explicitly allows correction of the rejected brief', async () => {
  const reply = await request(app).post('/api/images/operations').send({}).expect(503);
  expect(reply.body).toMatchObject({ ok: false, code: 'LOCAL_IMAGE_ERROR', beforeAcceptance: true });
  expect(await ImageOperation.countDocuments()).toBe(0);
});
