'use strict';

const fs = require('node:fs/promises');
const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = require('node:fs').constants;
const { createHash } = require('node:crypto');
const { ObjectId } = require('mongodb');
const media = require('../../shared/photoMediaIndex');
const { reserveScan } = require('./scanAdmission');

const TYPE = 'image-fingerprints';
const MAX_FILES = 256;
const MAX_BYTES = 512 * 1024 * 1024;
const HEX_ID = /^[a-f0-9]{24}$/;
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyFor = p => TYPE + ':' + digest([p.id, p.root, p.host, p.maxFiles, p.maxBytes, p.items]);
const projection = { path:1, source_root:1, relative_path:1, size:1, mtime:1, ext:1, scan_id:1, metadata_fingerprint:1 };
const missing = { sha256:{ $exists:false }, hash_fingerprint:{ $exists:false } };

function check(ok, reason) {
  if (!ok) throw Object.assign(new Error(reason), { reason });
}
function validateScope({ root, host, maxFiles, maxBytes }) {
  check(media.validRoot(root) && !/\s/.test(root), 'invalid-root');
  check(typeof host === 'string' && /^https?:\/\//.test(host) && new URL(host).origin === host, 'invalid-host');
  check(Number.isSafeInteger(maxFiles) && maxFiles >= 1 && maxFiles <= MAX_FILES &&
    Number.isSafeInteger(maxBytes) && maxBytes >= 1 && maxBytes <= MAX_BYTES, 'invalid-budget');
}
function validatePlan(plan) {
  validateScope(plan);
  check(typeof plan.id === 'string' && HEX_ID.test(plan.id) && Array.isArray(plan.items) && plan.items.length > 0 &&
    plan.items.length <= plan.maxFiles, 'invalid-plan');
  const ids = new Set();
  let bytes = 0;
  for (const item of plan.items) {
    check(Array.isArray(item) && item.length === 3 && typeof item[0] === 'string' && HEX_ID.test(item[0]) && !ids.has(item[0]) &&
      typeof item[1] === 'string' && media.SHA.test(item[1]) && Number.isSafeInteger(item[2]) && item[2] > 0, 'invalid-item');
    ids.add(item[0]);
    bytes += item[2];
  }
  check(bytes <= plan.maxBytes, 'invalid-budget');
}

// An opaque reference commits to the index path AND the observed scan, without
// putting either a filename or the image content in the queue.
function candidate(root, row) {
  const name = media.indexedPath(root, row.path);
  if (!name || media.spotify.test(name) || !media.validRoot(row.source_root) ||
      !root.startsWith(row.source_root + '/') || row.path !== row.source_root + '/' + row.relative_path ||
      !row.scan_id || !Number.isSafeInteger(row.size) || row.size <= 0 || !Number.isSafeInteger(row.mtime) ||
      row.metadata_fingerprint !== row.size + ':' + row.mtime) return null;
  return [row._id.toHexString(), digest(Object.keys(projection).map(k => row[k])), row.size];
}

async function prepare(db, { root, host, maxFiles, maxBytes }) {
  validateScope({ root, host, maxFiles, maxBytes });
  const path = { $regex:'^' + root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/' };
  const cursor = db.collection('nas_files').find({
    ...missing, path, ext:{ $in:media.extensions.split(',') }, size:{ $gt:0, $lte:maxBytes }
  }, { projection, maxTimeMS:6000, limit:media.MAX_FILES, batchSize:500 }).sort({ path:1 });
  const items = [];
  let bytes = 0;
  for await (const row of cursor) {
    const item = candidate(root, row);
    if (!item || bytes + row.size > maxBytes) continue;
    items.push(item);
    bytes += row.size;
    if (items.length === maxFiles || bytes === maxBytes) break;
  }
  if (!items.length) return { plan:null, queue:null };
  const plan = { id:new ObjectId().toHexString(), root, host, maxFiles, maxBytes, items };
  return { plan, queue:{ kind:'other', key:keyFor(plan), hosts:[host], estimatedMinutes:5 } };
}

// The CLI reads only a dedicated read-only bind. O_NOFOLLOW on the final
// file alone cannot stop a substituted parent directory. Walk held Linux
// directory descriptors, never following links supplied by the collection.
async function readOnlyMount(root) {
  const mounts = await fs.readFile('/proc/self/mountinfo', 'utf8');
  check(mounts.split('\n').some(line => {
    const fields = line.split(' ');
    return fields[4] === root && fields[5].split(',').includes('ro');
  }) && await fs.realpath(root) === root, 'read-only-mount-required');
}

async function fingerprint(root, row) {
  const pieces = media.indexedPath(root, row.path).split('/');
  const leaf = pieces.pop();
  const handles = [];
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  try {
    let dir = await fs.open(root, flags | O_DIRECTORY);
    handles.push(dir);
    for (const part of pieces) {
      dir = await fs.open('/proc/self/fd/' + dir.fd + '/' + part, flags | O_DIRECTORY);
      handles.push(dir);
    }
    const file = await fs.open('/proc/self/fd/' + dir.fd + '/' + leaf, flags);
    handles.push(file);
    const before = await file.stat({ bigint:true });
    check(before.isFile() && Number(before.size) === row.size &&
      Math.floor(Number(before.mtimeMs) / 1000) === row.mtime, 'original-changed');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(Math.min(row.size, 256 * 1024));
    for (let left = row.size; left > 0;) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, left), null);
      check(bytesRead > 0, 'short-read');
      hash.update(buffer.subarray(0, bytesRead));
      left -= bytesRead;
    }
    const same = stat => ['size','mtimeNs','ctimeNs','dev','ino'].every(k => before[k] === stat[k]);
    check(same(await file.stat({ bigint:true })) && await fs.realpath(row.path) === row.path &&
      same(await fs.lstat(row.path, { bigint:true })), 'original-changed');
    return hash.digest('hex');
  } finally {
    await Promise.all(handles.map(h => h.close()));
  }
}

async function core(path, body) {
  const response = await fetch(new URL(path, process.env.CORE_URL), {
    method:body ? 'POST' : 'GET', headers:{ 'content-type':'application/json', 'x-agentx-caller':'operator' },
    body:body && JSON.stringify(body), signal:AbortSignal.timeout(4000), redirect:'error'
  });
  check(response.ok, 'core-unavailable');
  return response.json();
}

async function admission(input, request = core) {
  const { plan, queueId, dispatchId, receiptRef } = input;
  const path = '/api/cluster/schedule/work-queue/' + queueId;
  const { data:job } = await request(path);
  check(job?.id === queueId && job.dispatchId === dispatchId && job.key === keyFor(plan) &&
    job.hosts?.length === 1 && job.hosts[0] === plan.host && job.kind === 'other' &&
    job.state === 'dispatching' && job.executor?.mode === 'operator' && job.executor.receiptRef === receiptRef &&
    Date.parse(job.reservation?.end) > Date.now() + 20000, 'wrong-dispatch');
  const { data:proof } = await request(path + '/assert-dispatch', { dispatchId });
  check(proof?.admitted === true && proof.id === queueId && proof.dispatchId === dispatchId, 'window-closed');
  const voice = await request('/api/voix/quiet');
  check(voice.contract === 'agentx.voice-quiet/v1' && voice.quiet === true, 'voice-busy');
}

function summary(record, plan) {
  check(record.type === TYPE && record.key === keyFor(plan), 'plan-mismatch');
  const { status, counts, queueId, dispatchId, last_error } = record;
  return { scanId:plan.id, status, counts, queueId, dispatchId, reason:last_error || null };
}

async function execute(db, input, deps = {}) {
  if (input.op === 'plan') return prepare(db, input);
  const { plan, queueId, dispatchId } = input;
  validatePlan(plan);
  const scans = db.collection('nas_scans');
  const files = db.collection('nas_files');
  const _id = plan.id;
  const existing = await scans.findOne({ _id });
  if (input.op === 'status') return existing ? summary(existing, plan) : { status:'unknown', scanId:_id };
  check(input.op === 'run' && input.confirmation === 'HASH_ONLY_INDEXED_IMAGES' &&
    typeof queueId === 'string' && UUID.test(queueId) && typeof dispatchId === 'string' && UUID.test(dispatchId) && typeof input.receiptRef === 'string' &&
    input.receiptRef.length > 0, 'explicit-dispatch-required');
  if (existing) {
    check(existing.queueId === queueId && existing.dispatchId === dispatchId, 'wrong-dispatch');
    return summary(existing, plan);
  }
  const admit = () => admission(input, deps.request);
  await admit();
  await (deps.mount || readOnlyMount)(plan.root);
  const counts = { planned:plan.items.length, hashed:0, hash_bytes:0 };
  const record = { _id, queueId, dispatchId, key:keyFor(plan), type:TYPE, status:'hashing', counts,
    started_at:new Date(), config:{ roots:[plan.root], external:false, filtered:true, hash_mode:TYPE } };
  const overlap = await reserveScan(db, record);
  check(!overlap, 'scan-busy');
  // Local ownership disallows external batches and external finalization
  // (which prunes rows). A Data restart stops this claim. Recheck ownership
  // both before reading a file and before publishing its fingerprint.
  const owned = { _id, queueId, dispatchId, status:'hashing' };
  async function heartbeat() {
    const r = await scans.updateOne(owned, { $set:{ last_heartbeat_at:new Date(), counts } });
    check(r.matchedCount === 1, 'scan-no-longer-active');
  }
  let reason;
  try {
    for (const [id, expected, size] of plan.items) {
      const row = await files.findOne({ _id:new ObjectId(id), ...missing }, { projection });
      check(row && row.size === size && candidate(plan.root, row)?.[1] === expected, 'index-changed');
      await admit();
      await heartbeat();
      const sha256 = await fingerprint(plan.root, row);
      await heartbeat();
      const result = await files.updateOne({ ...row, ...missing }, { $set:{
        sha256, hash_fingerprint:row.metadata_fingerprint, hashed_at:new Date(), hash_strategy:TYPE
      } });
      check(result.matchedCount === 1, 'index-changed');
      counts.hashed++;
      counts.hash_bytes += size;
    }
  } catch (error) {
    // Uncertain writes need operator reconciliation, not a replacement run.
    if (error.name?.startsWith('Mongo')) throw error;
    reason = error.reason || 'read-or-admission-failed';
  }
  const finish = { counts, status:reason ? 'failed' : 'complete', finished_at:new Date(), last_error:reason || null };
  const released = await scans.updateOne(owned, { $set:finish });
  check(released.matchedCount === 1, 'scan-no-longer-active');
  return summary({ ...record, ...finish }, plan);
}

module.exports = { execute, admission, readOnlyMount };
