'use strict';

const { randomUUID } = require('node:crypto');
const { lstat, readFile, writeFile, rm } = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { loadCatalog } = require('./broker');
const { publishCatalog } = require('./catalogPublication');
const { sha256, savePrivate, saveProfile } = require('./subscriptionFiles');
const { fingerprint, normalizeTarget } = require('./contract');
const { ADAPTER, API, VERSION, projectProfile, targetId } = require('./executors/hermes-subscription');

const serialize = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const backup = (file, digest) => file + '.before-hermes-' + digest + '.json';
function check(ok, code) {
  if (!ok) throw new Error('SUBSCRIPTION_' + code);
}

async function privateBytes(file) {
  const meta = await lstat(file);
  check(path.isAbsolute(file) && meta.isFile() && !(meta.mode & 0o077) && meta.size <= 1_000_000, 'FILE_INVALID');
  return readFile(file);
}

async function buildEntry(profile, file, descriptor) {
  // Keep the executable Python path, including its virtual environment.
  // Pin the static metadata and Hermes modules, never its rotating auth store.
  const files = [
    ['node', process.execPath], ['broker-contract', path.join(__dirname, 'contract.js')],
    ['execution-evidence', path.join(__dirname, '../../shared/executionEvidence.js')],
    [ADAPTER, path.join(__dirname, 'executors/hermes-subscription.js')],
    ['hermes-client', path.join(__dirname, '../hermes/subscription/client.cjs')],
    ['hermes-owner', path.join(__dirname, '../hermes/subscription/owner.py')],
    ['hermes-python', descriptor.python], ['hermes-auth-codex', descriptor.authModule],
    ['hermes-auth-store', descriptor.authStoreModule], ['hermes-settings', profile.configPath]
  ];
  const runtime = await Promise.all(files.map(async ([name, file]) => ({ name, path: file, sha256: sha256(await readFile(file)) })));
  const pin = { name: ADAPTER + '-profile', path: file, sha256: sha256(serialize(profile)) };
  const target = normalizeTarget({
    id: targetId(profile.ref), label: 'Hermes · ' + profile.model.name + ' · subscription',
    mode: 'isolated_model', tier: 'free_cloud', billing: 'included', available: true,
    provider: 'openai', model: profile.model.id, modelVersion: 'unknown',
    harness: { name: 'hermes', version: profile.runtimeVersion }, adapter: { name: ADAPTER, version: VERSION },
    profile: { id: ADAPTER + '-v1', version: '1', fingerprint: fingerprint([{ name: pin.name, sha256: pin.sha256 }]) },
    api: { name: API, version: profile.runtimeVersion }, contextWindow: profile.model.contextWindow,
    capabilities: { candidate: true, judge: false }, catalogFingerprint: profile.fingerprint,
    pricing: { kind: 'free', currency: 'USD', source: 'native-subscription-included-marginal-cost' }
  });
  return { target, attestations: { noMemory: true, noTools: true, noFallback: true, noFanOut: true, noDelivery: true, ephemeralSession: true },
    executor: { command: process.execPath, args: [runtime.find(p => p.name === ADAPTER).path, '--profile', file],
      envAllowlist: [], lock: ADAPTER, capacity: 1, timeoutMs: 600000, maxOutputBytes: 2000000,
      pins: { runtime, profile: [pin] } } };
}

async function validateSubscription(entry, client = require('../hermes/subscription/client.cjs')) {
  const file = entry.executor.pins.profile[0].path;
  const bytes = await privateBytes(file);
  check(bytes.length <= 65536 && path.basename(file) === 'subscription-' + sha256(bytes) + '.json', 'PROFILE_INVALID');
  const saved = JSON.parse(bytes);
  const descriptor = await client.describe(saved.configPath);
  const profile = projectProfile(saved, descriptor);
  check(bytes.equals(serialize(profile)) && isDeepStrictEqual(entry, await buildEntry(profile, file, descriptor)), 'PROFILE_DRIFT');
}

function conflicts({ target }, ref) {
  return target.id === targetId(ref) || (target.mode === 'isolated_model' && target.provider + '/' + target.model === ref);
}

async function stage(catalogPath, bytes, operation) {
  const staged = catalogPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, bytes, { mode: 0o600, flag: 'wx' });
    return await operation(staged, await loadCatalog(staged));
  } finally {
    await rm(staged, { force: true });
  }
}

async function materialize({ configPath, catalogPath, agentId, ref, replaceFingerprint },
  client = require('../hermes/subscription/client.cjs')) {
  const original = await privateBytes(catalogPath);
  const catalog = JSON.parse(original);
  check(catalog.schema === 'agentx.benchmark-harness-catalog/v1' && Array.isArray(catalog.targets), 'CATALOG_INVALID');
  const existing = catalog.targets.filter(entry => conflicts(entry, ref));
  const prior = existing[0]?.target;
  check(existing.length <= 1, 'TARGET_COLLISION');
  if (replaceFingerprint != null) {
    check(prior?.adapter?.name === 'openclaw-subscription' && prior.harness?.name === 'openclaw'
      && prior.mode === 'isolated_model' && prior.id !== targetId(ref) && prior.provider + '/' + prior.model === ref
      && prior.tier === 'free_cloud' && prior.billing === 'included' && prior.pricing?.kind === 'free'
      && prior.fingerprint === replaceFingerprint && normalizeTarget(prior).fingerprint === replaceFingerprint, 'REPLACEMENT_MISMATCH');
  } else check(!prior || prior.adapter?.name === ADAPTER, 'TARGET_COLLISION');
  const descriptor = await client.describe(configPath);
  const profile = projectProfile({ configPath, agentId, ref }, descriptor);
  const file = await saveProfile(catalogPath + '.profiles', serialize(profile));
  const entry = await buildEntry(profile, file, descriptor);
  const changed = !prior || replaceFingerprint != null;
  if (!prior) catalog.targets.push(entry);
  else if (changed) catalog.targets[catalog.targets.indexOf(existing[0])] = entry;
  else check(isDeepStrictEqual(existing[0], entry), 'PROFILE_DRIFT');
  const bytes = changed ? serialize(catalog) : original;
  const priorSha256 = sha256(original), publishedSha256 = sha256(bytes);
  return stage(catalogPath, bytes, async (staged, checked) => {
    check(checked.entries.some(e => e.target.available && e.target.fingerprint === entry.target.fingerprint), 'CATALOG_STALE');
    if (changed) {
      await savePrivate(backup(catalogPath, priorSha256), original);
      await publishCatalog(catalogPath, staged, original);
    } else check((await readFile(catalogPath)).equals(original), 'CATALOG_CHANGED');
    return { targetId: entry.target.id, fingerprint: entry.target.fingerprint, changed, priorSha256, publishedSha256 };
  });
}

async function restore(catalogPath, priorSha256, publishedSha256) {
  check([priorSha256, publishedSha256].every(value => /^[0-9a-f]{64}$/.test(value)), 'RESTORE_INVALID');
  const published = await privateBytes(catalogPath);
  check(sha256(published) === publishedSha256, 'CATALOG_CHANGED');
  const prior = await privateBytes(backup(catalogPath, priorSha256));
  check(sha256(prior) === priorSha256, 'BACKUP_CHANGED');
  return stage(catalogPath, prior, async staged => {
    await publishCatalog(catalogPath, staged, published);
    return { restored: true, publishedSha256: priorSha256 };
  });
}

if (require.main === module) {
  const [configPath, catalogPath, agentId, ref, replaceFingerprint] = process.argv.slice(2);
  const action = configPath === '--restore' ? restore(catalogPath, agentId, ref)
    : materialize({ configPath, catalogPath, agentId, ref, replaceFingerprint });
  action.then(result => console.log(JSON.stringify(result))).catch(error => {
    const code = error.code || error.message;
    console.error(/^[A-Z_]{2,80}$/.test(code) ? code : 'SUBSCRIPTION_PUBLICATION_FAILED');
    process.exitCode = 1;
  });
}
module.exports = { ADAPTER, materialize, validateSubscription, conflicts, restore };
