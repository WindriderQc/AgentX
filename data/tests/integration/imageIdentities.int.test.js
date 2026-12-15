'use strict';
const express = require('express');
const request = require('supertest');
const { MongoClient } = require('mongodb');

jest.mock('../../utils/logger', () => ({ log: jest.fn() }));
// Exercise both sides of the hard limit with a small disposable inventory.
jest.mock('../../../shared/photoMediaIndex', () => ({
  ...jest.requireActual('../../../shared/photoMediaIndex'), MAX_FILES: 12
}));
const { MAX_FILES } = require('../../../shared/photoMediaIndex');
const uri = process.env.MONGODB_URI_TEST;
const base = uri ? new URL(uri).pathname.slice(1) : '';
if (!base.startsWith('agentx_data_test_')) throw new Error('Use the disposable Data test launcher.');

describe('DiskX image identity inventory', () => {
  const root = '/storage/Photos (A)+';
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  const image = (name, extra = {}) => ({
    path: root + '/' + name, ext: 'jpg', size: 80, mtime: 16,
    sha256: a, hash_fingerprint: '80:16', ...extra
  });
  const app = express();
  app.use(require('../../middleware/responseEnvelope'));
  app.use('/api/v1/storage', require('../../routes/storage.routes'));
  const read = () => request(app).get('/api/v1/storage/files/image-identities').query({ root });
  let client, db, files;
  beforeAll(async () => {
    client = await MongoClient.connect(uri);
    db = client.db(base + '_image_ids');
    app.locals.db = db;
    files = db.collection('nas_files');
  });
  beforeEach(async () => { await files.deleteMany({}); });
  afterAll(async () => {
    try { if (db) await db.dropDatabase(); }
    finally { if (client) await client.close(); }
  });

  test('counts copies by fingerprint, keeps stale exclusions possible and leaves all paths private', async () => {
    await files.insertMany([
      image('one.jpg'), image('trip/copy.JPG'), image('changed.jpg', { mtime: 17 }),
      image('raw.nef', { ext: 'nef', sha256: b, hash_fingerprint: null }),
      image('missing.jpg', { sha256: null }), image('invalid.jpg', { sha256: 'c'.repeat(63) }),
      image('music/SpotifyCache/excluded.jpg'), image('com.spotify.music/thumb.jpg'),
      image('escaped/../wrong.jpg'), image('also-wrong.mp4'),
      image('video.mp4', { ext: 'mp4' }), image('other.jpg', { path: root + '-old/other.jpg' })
    ]);
    const { body, headers } = await read().expect(200);
    expect(headers['cache-control']).toContain('no-store');
    expect(body.ok).toBe(true);
    expect(body.status).toBe('success');
    expect(body.data.identities.sort()).toEqual([[a, 2, 1], [b, 0, 1]]);
    expect(body.data).toEqual({ total: 10, skipped: 4, unidentified: 2, identities: body.data.identities });
    expect(JSON.stringify(body)).not.toContain(root);
    expect(await files.countDocuments()).toBe(12);
  });

  test('returns an empty result only for a successful empty read', async () => {
    const { body } = await read().expect(200);
    expect(body.data).toEqual({ total: 0, skipped: 0, unidentified: 0, identities: [] });
  });

  test('the bound applies before exclusions, even for many copies of the same content', async () => {
    await files.insertMany(Array.from({ length: MAX_FILES }, (_, i) => image(i + '.jpg')));
    const { body } = await read().expect(200);
    expect(body.data.identities).toEqual([[a, MAX_FILES, 0]]);
    await files.insertOne(image('spotifycache/overflow.jpg'));
    const over = await read().expect(422);
    expect(over.body).toMatchObject({ ok: false, status: 'error', code: 'IMAGE_INVENTORY_LIMIT' });
    expect(over.body.data).toBeUndefined();
  });
});
