'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
jest.mock('../../src/services/finance/financeIngestionService', () => ({
  ingestDocument: jest.fn(), setArchivePath: jest.fn()
}));
jest.mock('../../src/services/finance/financeAccess', () => ({ withAccess: jest.fn() }));
const { withAccess } = require('../../src/services/finance/financeAccess');
const { createFinanceInbox } = require('../../src/services/finance/financeInboxService');

let root, inbox, service, ingest, logger;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'finance-inbox-'));
  inbox = path.join(root, 'inbox');
  await fs.mkdir(inbox);
  withAccess.mockReset().mockImplementation(async operation => operation());
  ingest = jest.fn(async () => ({ outcome: 'needs_review' }));
  logger = { warn: jest.fn() };
  service = createFinanceInbox({
    env: { FINANCE_INBOX_PATH: inbox, FINANCE_ARCHIVE_PATH: path.join(root, 'archive'), FINANCE_INBOX_POLL_MS: '60000' },
    ingest, logger, refreshAlerts: async () => {}
  });
});

afterEach(async () => {
  await service.stop();
  jest.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

test.each(['manual', 'scheduled'])('%s scan drains admission, work and release before shutdown resolves', async origin => {
  const access = Promise.withResolvers(), processing = Promise.withResolvers(), enter = Promise.withResolvers();
  const done = Promise.withResolvers(), release = Promise.withResolvers();
  const callbacks = [];
  jest.spyOn(global, 'setInterval').mockImplementation(callback => {
    callbacks.push(callback);
    return { unref() {} };
  });
  jest.spyOn(global, 'clearInterval').mockImplementation(() => {});
  await fs.writeFile(path.join(inbox, 'example.pdf'), 'synthetic');
  withAccess.mockImplementation(async operation => {
    await access.promise;
    const result = await operation();
    done.resolve();
    await release.promise;
    return result;
  });
  ingest.mockImplementation(async () => {
    enter.resolve();
    await processing.promise;
    return { outcome: 'needs_review' };
  });
  expect(service.start()).toBe(true);
  const manual = origin === 'manual' ? service.scanOnce() : callbacks[0]();
  expect(service.status()).toMatchObject({ scheduled: true, running: true, lastScanAt: null });
  expect(await service.scanOnce()).toEqual({ started: false, reason: 'scan_in_progress' });
  callbacks[0]();
  expect(withAccess).toHaveBeenCalledTimes(1);
  const stopped = jest.fn();
  const shutdown = Promise.all([service.stop(), service.stop()]).then(stopped);
  callbacks[0]();
  expect(service.start()).toBe(false);
  expect(await service.scanOnce()).toEqual({ started: false, reason: 'stopped' });
  expect(service.status()).toMatchObject({ scheduled: false, running: true });
  expect(withAccess).toHaveBeenCalledTimes(1);
  expect(stopped).not.toHaveBeenCalled();

  access.resolve();
  await enter.promise;
  expect(stopped).not.toHaveBeenCalled();
  processing.resolve();
  await done.promise;
  expect(stopped).not.toHaveBeenCalled();
  expect(service.status()).toMatchObject({ running: true, lastScanAt: null });
  release.resolve();
  await shutdown;
  await manual;
  expect(service.status()).toMatchObject({ running: false, scheduled: false, lastScanAt: expect.any(String) });
  expect(ingest).toHaveBeenCalledTimes(1);
  expect(service.start()).toBe(true);
  callbacks[0]();
  expect(withAccess).toHaveBeenCalledTimes(1);
});

test('Operations replaces only the interval and follows singleton promotion, drain and reacquisition', async () => {
  const requestId = 'ade14fd7-cdee-4757-9646-985b4f9501f6';
  expect(service.start()).toBe(true);
  await expect(service.scanForOperations(requestId)).resolves.toBeNull();
  await service.stop();
  service = createFinanceInbox({ env: {
    FINANCE_INBOX_PATH: inbox, FINANCE_ARCHIVE_PATH: path.join(root, 'archive'), FINANCE_INBOX_SCHEDULE_ENABLED: 'false'
  } });
  await expect(service.scanForOperations(requestId)).resolves.toBeNull();
  expect(service.start()).toBe(true);
  expect(service.start()).toBe(false);
  expect(service.status()).toMatchObject({ enabled: true, scheduled: false });
  const release = Promise.withResolvers(), scanned = Promise.withResolvers();
  withAccess.mockImplementationOnce(async operation => {
    const results = await operation();
    scanned.resolve();
    await release.promise;
    return results;
  });
  const receipt = jest.fn(), drained = jest.fn();
  const scan = service.scanForOperations(requestId).then(receipt);
  await scanned.promise;
  await expect(service.scanOnce()).resolves.toEqual({ started: false, reason: 'scan_in_progress' });
  await expect(service.scanForOperations(requestId)).resolves.toBeNull();
  const shutdown = service.stop().then(drained);
  expect(service.start()).toBe(false);
  await expect(service.scanForOperations(requestId)).resolves.toBeNull();
  expect(withAccess).toHaveBeenCalledTimes(1);
  expect(receipt).not.toHaveBeenCalled();
  expect(drained).not.toHaveBeenCalled();
  release.resolve();
  await Promise.all([scan, shutdown]);
  expect(receipt).toHaveBeenCalledWith({ started: true, requestId, completedAt: expect.any(String) });
  await expect(service.scanForOperations(requestId)).resolves.toBeNull();
  expect(service.start()).toBe(true);
  expect(service.status().scheduled).toBe(false);
  await expect(service.scanForOperations(requestId)).resolves.toMatchObject({ started: true, requestId });
});

test('an absent primary directory rejects the scan without advertising a successful poll', async () => {
  await fs.rmdir(inbox);
  await expect(service.scanOnce()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(service.status()).toMatchObject({ running: false, lastScanAt: null, lastResults: [] });
  expect(ingest).not.toHaveBeenCalled();
});

test('only absence of the optional corporate directory is tolerated and errors preserve the previous receipt', async () => {
  await fs.writeFile(path.join(inbox, 'example.pdf'), 'synthetic');
  await expect(service.scanOnce()).resolves.toMatchObject({ started: true, results: [{ outcome: 'needs_review' }] });
  const previous = service.status();
  expect(previous.lastScanAt).toEqual(expect.any(String));
  await fs.writeFile(path.join(inbox, 'corp'), 'not a directory');
  await expect(service.scanOnce()).rejects.toMatchObject({ code: 'ENOTDIR' });
  expect(service.status()).toEqual(previous);
  await fs.rm(inbox, { recursive: true });
  await expect(service.scanOnce()).rejects.toMatchObject({ code: 'ENOENT' });
  expect(service.status()).toEqual(previous);
});

test('a failed release is visible to the scan and shutdown and does not advance the receipt', async () => {
  const release = Promise.withResolvers(), opened = Promise.withResolvers();
  withAccess.mockImplementation(async operation => {
    await operation();
    opened.resolve();
    return release.promise;
  });
  const scanning = service.scanOnce();
  await opened.promise;
  const shutdown = service.stop();
  const failure = Object.assign(new Error('Unconfirmed release'), { code: 'FINANCE_ADMISSION_UNCERTAIN' });
  release.reject(failure);
  await expect(scanning).rejects.toBe(failure);
  await expect(shutdown).rejects.toBe(failure);
  expect(service.status()).toMatchObject({ running: false, lastScanAt: null });
});
