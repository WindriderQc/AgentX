'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const { randomUUID, createHash } = require('node:crypto');
const { MongoClient } = require('mongodb');
const { execute, readOnlyMount } = require('../../services/imageFingerprints');

const URI = process.env.MONGODB_URI_TEST;
const BASE_DB = URI ? new URL(URI).pathname.slice(1) : '';
if (!BASE_DB.startsWith('agentx_data_test_')) throw new Error('Use the disposable Data test launcher.');

describe('operator image fingerprints', () => {
  let client, db, files, scans, source, root, scope, deps, job;
  const quiet = { contract:'agentx.voice-quiet/v1', quiet:true };
  beforeAll(async () => {
    client = await MongoClient.connect(URI);
    db = client.db(BASE_DB + '_imgfp');
    files = db.collection('nas_files');
    scans = db.collection('nas_scans');
  });
  afterAll(async () => { try { await db.dropDatabase(); } finally { await client.close(); } });
  beforeEach(async () => {
    await files.deleteMany({});
    await scans.deleteMany({});
    source = await fs.mkdtemp(os.tmpdir() + '/data-fingerprints-');
    root = source + '/images';
    await fs.mkdir(root);
    scope = { op:'plan', host:'http://nas:11434', root, maxFiles:4, maxBytes:20 };
    deps = {
      mount:jest.fn(async () => {}),
      request:jest.fn(async path => {
        if (path === '/api/voix/quiet') return quiet;
        if (path.endsWith('/assert-dispatch')) return { data:{ admitted:true, id:job.id, dispatchId:job.dispatchId } };
        return { data:job };
      })
    };
  });
  afterEach(async () => { if (source) await fs.rm(source, { recursive:true, force:true }); });

  async function image(name, content, extra = {}) {
    const path = root + '/' + name;
    await fs.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive:true });
    await fs.writeFile(path, content);
    const stat = await fs.stat(path);
    const mtime = Math.floor(stat.mtimeMs / 1000);
    const row = { path, size:stat.size, mtime, ext:'jpg', relative_path:'images/' + name, source_root:source,
      metadata_fingerprint:stat.size + ':' + mtime, scan_id:'original', ...extra };
    await files.insertOne(row);
    return row;
  }

  async function plan() {
    const prepared = await execute(db, scope);
    const receiptRef = '/tmp/operator.json';
    job = { ...prepared.queue, state:'dispatching', id:randomUUID(), dispatchId:randomUUID(),
      executor:{ mode:'operator', receiptRef }, reservation:{ end:new Date(Date.now() + 120000).toISOString() } };
    return { op:'run', queueId:job.id, dispatchId:job.dispatchId, plan:prepared.plan,
      receiptRef, confirmation:'HASH_ONLY_INDEXED_IMAGES' };
  }

  test('only missing indexed images, even unique sizes; no walk, prune, overwrite or replay', async () => {
    const sourceRow = await image('a/b.jpg', 'foo');
    const legacy = await image('old.jpg', 'other', { sha256:'a'.repeat(64), hash_fingerprint:'old' });
    await image('SpotifyCache/no.jpg', 'no');
    await image('not.jpg', 'no', { relative_path:'../not.jpg' });
    await image('bad.jpg', 'no', { metadata_fingerprint:'old' });
    const run = await plan();
    expect(run.plan.items).toHaveLength(1);
    expect(JSON.stringify(run)).not.toContain('a/b.jpg');
    expect(await execute(db, { op:'status', plan:run.plan })).toMatchObject({ status:'unknown' });
    const result = await execute(db, run, deps);
    expect(result).toMatchObject({ status:'complete', counts:{ hashed:1, hash_bytes:3 } });
    expect(await files.findOne({ _id:sourceRow._id })).toMatchObject({ ...sourceRow,
      sha256:createHash('sha256').update('foo').digest('hex'), hash_fingerprint:sourceRow.metadata_fingerprint });
    expect(await files.findOne({ _id:legacy._id })).toEqual(legacy);
    expect(await files.countDocuments()).toBe(5);
    expect(await fs.readFile(sourceRow.path, 'utf8')).toBe('foo');
    expect((await execute(db, scope)).plan).toBeNull();
    expect(await execute(db, run)).toEqual(result);
    expect(await execute(db, { op:'status', plan:run.plan })).toEqual(result);
    expect(deps.mount).toHaveBeenCalledTimes(1);
    await expect(execute(db, { ...run, dispatchId:randomUUID() })).rejects.toThrow('wrong-dispatch');
    expect(await scans.findOne({ _id:run.plan.id })).toMatchObject({ config:{ external:false, filtered:true } });
  });

  test('respects count and total byte limits and resumes on remaining identities', async () => {
    await image('a.jpg', 'abcdefgh');
    await image('b.jpg', 'xy');
    await image('c.jpg', 'xyz');
    await image('d.jpg', '1234567890');
    scope.maxBytes = 11;
    expect((await plan()).plan.items.map(x => x[2])).toEqual([8, 2]);
    scope.maxFiles = 1;
    const run = await plan();
    expect(run.plan.items.map(x => x[2])).toEqual([8]);
    await execute(db, run, deps);
    expect((await plan()).plan.items.map(x => x[2])).toEqual([2]);
    await expect(execute(db, { ...scope, maxFiles:999 })).rejects.toThrow('invalid-budget');
    await expect(execute(db, { ...scope, maxBytes:0 })).rejects.toThrow('invalid-budget');
  });

  test('never accepts a changed path, changed content size or replaced directory', async () => {
    const row = await image('a/b.jpg', 'foo');
    const run = await plan();
    await fs.writeFile(row.path, 'foo2');
    expect(await execute(db, run, deps)).toMatchObject({ status:'failed', reason:'original-changed' });
    await fs.rename(root + '/a', source + '/outside');
    await fs.symlink(source + '/outside', root + '/a');
    const second = await plan();
    expect(await execute(db, second, deps)).toMatchObject({ status:'failed', reason:'read-or-admission-failed' });
    const third = await plan();
    await files.updateOne({ _id:row._id }, { $set:{ path:root + '/c.jpg' } });
    expect(await execute(db, third, deps)).toMatchObject({ status:'failed', reason:'index-changed' });
    expect(await files.countDocuments({ sha256:{ $exists:true } })).toBe(0);
  });

  test('receipt, exact Core dispatch, reservation, voice, mount and overlapping scan gate the first read', async () => {
    await image('a.jpg', 'one');
    const run = await plan();
    await expect(execute(db, { ...run, receiptRef:'wrong' }, deps)).rejects.toThrow('wrong-dispatch');
    await expect(execute(db, { ...run, plan:{ ...run.plan, maxBytes:30 } }, deps)).rejects.toThrow('wrong-dispatch');
    const saved = job.reservation.end;
    job.reservation.end = new Date().toISOString();
    await expect(execute(db, run, deps)).rejects.toThrow('wrong-dispatch');
    job.reservation.end = saved;
    deps.request.mockResolvedValueOnce({ data:job }).mockResolvedValueOnce({ data:{ admitted:false } });
    await expect(execute(db, run, deps)).rejects.toThrow('window-closed');
    await expect(readOnlyMount(root)).rejects.toThrow('read-only-mount-required');
    expect(deps.mount).not.toHaveBeenCalled();
    await scans.insertOne({ status:'hashing', config:{ roots:[source] } });
    await expect(execute(db, run, deps)).rejects.toThrow('scan-busy');
    expect(await files.countDocuments({ sha256:{ $exists:true } })).toBe(0);
    expect(await scans.countDocuments()).toBe(1);
  });

  test('activity between images releases ownership with a truthful prefix and no second read', async () => {
    const first = await image('a.jpg', 'foo');
    const second = await image('b.jpg', 'another');
    const run = await plan();
    let checks = 0;
    const request = deps.request;
    deps.request = path => path.endsWith('/quiet') && ++checks === 3 ? { ...quiet, quiet:false } : request(path);
    const result = await execute(db, run, deps);
    expect(result).toMatchObject({ status:'failed', reason:'voice-busy', counts:{ hashed:1, planned:2 } });
    expect(await files.findOne({ _id:first._id })).toHaveProperty('sha256');
    expect(await files.findOne({ _id:second._id })).not.toHaveProperty('sha256');
    expect((await plan()).plan.items.map(x => x[0])).toEqual([second._id.toHexString()]);
  });

  test('a fresher hash after planning wins the compare-and-set', async () => {
    const row = await image('a.jpg', 'foo');
    const run = await plan();
    let n = 0;
    const request = deps.request;
    deps.request = async path => {
      if (path.endsWith('/quiet') && ++n === 2) await files.updateOne({ _id:row._id }, { $set:{ sha256:'f'.repeat(64) } });
      return request(path);
    };
    expect(await execute(db, run, deps)).toMatchObject({ status:'failed', reason:'index-changed' });
    expect((await files.findOne({ _id:row._id })).sha256).toBe('f'.repeat(64));
  });
});
