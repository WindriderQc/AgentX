'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const createFinanceRoutes = require('../../routes/finance');
const { createFinanceInbox } = require('../../src/services/finance/financeInboxService');
const access = require('../../src/services/finance/financeAccess');

const operationRequestId = 'cb82fd1f-018d-4a72-b98f-de413f287387';
const endpoint = '/api/finance/inbox/scan';
let root, app, service, ingest;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'finance-supervised-'));
  ingest = jest.fn();
  service = createFinanceInbox({
    env: { FINANCE_INBOX_PATH: root, FINANCE_ARCHIVE_PATH: path.join(root, 'archive'), FINANCE_INBOX_SCHEDULE_ENABLED: 'false' },
    ingest, logger: { warn: jest.fn() }, refreshAlerts: async () => {}
  });
  app = express().use('/api/finance', express.json(), createFinanceRoutes({ inbox: () => service }));
});

afterEach(async () => {
  await service.stop();
  await fs.rm(root, { recursive: true, force: true });
});

test('an Operations UUID receives only its own terminal receipt after Finance releases admission', async () => {
  await fs.writeFile(path.join(root, 'synthetic.pdf'), 'synthetic');
  ingest.mockImplementation(async () => access.withIngestion('test', 'digest', async () => {
    await access.releaseIngestion('test', 'digest');
    return { outcome: 'needs_review', fileName: 'synthetic.pdf', statementId: 'example' };
  }));
  await request(app).post(endpoint).send({ operationRequestId }).expect(409);
  service.start();
  const reply = await request(app).post(endpoint).send({ operationRequestId }).expect(200);
  expect(ingest).toHaveBeenCalledTimes(1);
  expect(service.status().lastResults[0].outcome).toBe('needs_review');
  const completedAt = service.status().lastScanAt;
  expect(new Date(completedAt).toISOString()).toBe(completedAt);
  expect(reply.body).toEqual({ status: 'success', data: { started: true, requestId: operationRequestId, completedAt } });
  expect(await access.state()).toMatchObject({ readers: [], ingestion: null });
  await service.stop();
  await request(app).post(endpoint).send({ operationRequestId }).expect(409);
});

test('malformed identities never fall back to a manual scan and ordinary requests keep HTTP 202', async () => {
  service.start();
  for (const invalid of [null, '', 'invalid', [operationRequestId], operationRequestId.toUpperCase(), operationRequestId.replace('-4', '-5')]) {
    await request(app).post(endpoint).send({ operationRequestId: invalid }).expect(400);
  }
  expect(service.status().lastScanAt).toBeNull();
  const reply = await request(app).post(endpoint).send({}).expect(202);
  expect(reply.body).toEqual({ status: 'success', data: { started: true } });
  await service.stop();
  expect(service.status().lastScanAt).toEqual(expect.any(String));
});

test.each([422, 503])('a failed or deferred file (%s) cannot produce a successful receipt or expose details', async status => {
  service.start();
  await request(app).post(endpoint).send({ operationRequestId }).expect(200);
  await fs.writeFile(path.join(root, 'synthetic.pdf'), 'synthetic');
  ingest.mockRejectedValueOnce(Object.assign(new Error('synthetic.pdf'), { status }));
  const requestId = 'da276e58-8596-4697-9d96-39912cab238a';
  const reply = await request(app).post(endpoint).send({ operationRequestId: requestId }).expect(status === 503 ? 409 : 503);
  if (status === 503) {
    expect(reply.body).toEqual({ status: 'error', code: 'FINANCE_SCAN_DEFERRED',
      data: { requestId, started: true, deferred: true, completedAt: service.status().lastScanAt } });
    expect(await access.state()).toMatchObject({ readers: [], ingestion: null });
  } else expect(reply.body).toEqual({ status: 'error', code: 'FINANCE_SCAN_FAILED' });
  expect(ingest).toHaveBeenCalledTimes(1);
});

test('an existing maintenance fence prevents the scan', async () => {
  service.start();
  await access.hold('repair', 'digest', 'test-root');
  try {
    await request(app).post(endpoint).send({ operationRequestId }).expect(503);
    expect(service.status().lastScanAt).toBeNull();
  } finally {
    await access.release('repair', 'digest');
  }
});
