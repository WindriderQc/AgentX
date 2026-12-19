'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { randomUUID } = require('node:crypto');
const { register, binding } = require('../network-genius');
const { allowedForFamilyDevice } = require('../../household/family-device');

function fixture(overrides = {}) {
  const app = express();
  const reader = { profile: 'observer', names: ['Observer'], access: 'read', url: 'http://reader.fixture',
    expertise: 'network inventory', token: 'private-test-token' };
  const env = { AGENTX_NETWORK_READER: 'observer', AGENTX_NETWORK_READ_TOKEN: 'scoped-test-token',
    AGENTX_TEAM_HERMES_JSON: JSON.stringify({ observer: reader }) };
  const calls = [];
  const operate = async (input, direct) => {
    calls.push({ input, direct });
    return { member: 'observer', runtime: 'hermes', access: 'read', requestId: input.requestId,
      state: input.action === 'request' ? 'dispatching' : 'completed', runId: 'private-run', answer: 'Confirmed' };
  };
  app.use(express.json());
  app.use((req, res, next) => { if (req.headers.pinned) req.familyDevice = { label: 'family' }; next(); });
  register({ app, express, env, operate, ...overrides });
  return { app, calls, env, reader };
}
const chat = '/api/network-genius/chat';
const question = () => ({ threadId: randomUUID(), requestId: randomUUID(), action: 'request',
  deviceId: '1234567890abcdef12345678', text: 'Dernière observation ?' });

test('full-profile navigation, LAN owner gate and redacted route discovery', async () => {
  const { app } = fixture();
  const page = await request(app).get('/network-genius').expect(200);
  assert.match(page.text, /href="\/network-genius"/);
  assert.match(page.text, /data-toolbox#network/);
  const reader = await request(app).get('/api/network-genius/reader').expect(200);
  assert.deepEqual(reader.body, { available: true, name: 'Observer' });
  assert.match(reader.headers['cache-control'], /no-store/);
  for (const path of ['/network-genius', '/api/network-genius/alerts', '/api/network-genius/reader', chat]) {
    const method = path === chat ? 'POST' : 'GET';
    assert.equal(allowedForFamilyDevice({ path, method }), false);
    await request(app)[method.toLowerCase()](path).set('pinned','1').expect(403);
  }
});

test('device context is an exact id and a status read cannot relaunch or redirect the request', async () => {
  const { app, calls } = fixture();
  const body = { ...question(), member: 'other', hostname: 'ignored', notes: 'ignored' };
  const pending = await request(app).post(chat).send(body).expect(202);
  assert.deepEqual(pending.body, { state: 'pending' });
  const ready = await request(app).post(chat).send({ ...body, action: 'status' }).expect(200);
  assert.deepEqual(ready.body, { state: 'completed', answer: 'Confirmed' });
  assert.equal(calls[0].input.member, 'observer');
  assert.ok(calls[0].input.question.includes(body.deviceId));
  assert.doesNotMatch(calls[0].input.question, /ignored/);
  assert.deepEqual(calls[1].input, { action: 'status', requestId: body.requestId });
  assert.deepEqual(calls[0].direct, calls[1].direct);
  await request(app).post(chat).send(question()).expect(202);
  assert.notEqual(calls[2].direct.sessionId, calls[0].direct.sessionId);
  for (const bad of [{ deviceId: '../' }, { threadId: null }, { text: ' ' }, { action: 'scan' }]) {
    await request(app).post(chat).send({ ...body, ...bad }).expect(400);
  }
  assert.equal(calls.length, 3);
});

test('absence, write access and unverified receipts fail closed without fallback', async () => {
  const { app, calls, env, reader } = fixture();
  assert.equal(binding({ ...env, AGENTX_TEAM_HERMES_JSON: JSON.stringify({ observer: { ...reader, access: 'write' } }) }), null);
  delete env.AGENTX_NETWORK_READER;
  await request(app).post(chat).send(question()).expect(503);
  assert.equal(calls.length, 0);
  const unsafe = fixture({ operate: async input => ({ state: 'completed', member: 'observer',
    runtime: 'hermes', requestId: input.requestId, access: 'read', answer: 'unverified' }) });
  const reply = await request(unsafe.app).post(chat).send(question()).expect(409);
  assert.deepEqual(reply.body, { error: 'UNCONFIRMED' });
});

test('network alerts expose only bounded incident metadata', async () => {
  const alerts = { find(filter) {
    assert.deepEqual(filter.ruleId.$in, ['network-collector-unavailable','network-new-device']);
    return this;
  }, sort() { return this; }, limit(n) { assert.equal(n, 51); return this; },
  lean: async () => Array(51).fill({ ruleId:'network-new-device', message:'secret', context:{ additionalData:{ mac:'test', other:'secret' } } }) };
  const res = await request(fixture({ alerts }).app).get('/api/network-genius/alerts').expect(200);
  assert.equal(res.body.alerts.length, 50);
  assert.equal(res.body.truncated, true);
  assert.doesNotMatch(res.text, /secret/);
});
