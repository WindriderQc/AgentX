'use strict';

const { MongoClient } = require('mongodb');
const { ensureIndexes } = require('../../utils/indexes');
const { reserveLocalScan } = require('../../services/scanAdmission');
const { enqueueScan, claimNextScan } = require('../../services/storageAgentService');

jest.mock('../../utils/logger', () => ({ log: jest.fn() }));

const URI = process.env.MONGODB_URI_TEST;
const BASE_DB = URI ? new URL(URI).pathname.slice(1) : '';
if (!BASE_DB.startsWith('agentx_data_test_')) throw new Error('Run the Data test launcher with its disposable MongoDB.');
let client, db, scans;

beforeAll(async () => {
  client = new MongoClient(URI, { serverSelectionTimeoutMS: 4000 });
  await client.connect();
  db = client.db(BASE_DB + '_gates');
  await ensureIndexes(db);
  scans = db.collection('nas_scans');
  await db.collection('storage_scanners').insertOne({ scannerId: 'synthetic', lastSeen: new Date(), sources: ['media'] });
});
beforeEach(async () => scans.deleteMany({}));
afterAll(async () => {
  try { if (db) await db.dropDatabase(); }
  finally { await client?.close(); }
});

test('concurrent native requests join one scan that can only be claimed once', async () => {
  const requests = await Promise.all(Array.from({ length: 8 }, () => enqueueScan(db, { source: 'media' })));
  expect(requests.filter(r => r.ok && !r.coalesced)).toHaveLength(1);
  expect(new Set(requests.map(r => r.scan._id)).size).toBe(1);
  const claims = await Promise.all(['one', 'two'].map(id => claimNextScan(db, id, ['media'])));
  expect(claims.filter(Boolean)).toHaveLength(1);
  expect(await scans.countDocuments()).toBe(1);
});

test.each([['/mnt/media', '/mnt/media//books/'], ['D:\\Media\\Books', 'd:/media']])(
  'reserves only one of %s and %s while admitting siblings', async (a, b) => {
    const results = await Promise.all([a, b, '/mnt/media2'].map((root, i) => reserveLocalScan(db, [root], String(i))));
    expect(results.slice(0, 2).filter(Boolean)).toHaveLength(1);
    expect(results[2]).toBeNull();
    expect(await scans.countDocuments()).toBe(2);
  });

test('an orphaned reservation expires but finalization keeps its roots until terminal', async () => {
  await scans.insertOne({ _id: 'gone', status: 'admitting', requested_at: new Date(0) });
  await scans.insertOne({ _id: 'old', status: 'finalizing', config: { roots: ['/mnt/media'] } });
  expect(await reserveLocalScan(db, ['/mnt/media/books'], 'one')).toMatchObject({ _id: 'old' });
  expect(await scans.countDocuments()).toBe(1);
  await scans.updateOne({ _id: 'old' }, { $set: { status: 'complete' } });
  expect(await reserveLocalScan(db, ['/mnt/media/books'], 'two')).toBeNull();
});
