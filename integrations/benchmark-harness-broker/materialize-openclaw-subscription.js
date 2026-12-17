'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, readdir, realpath, rm, writeFile, link } = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { loadCatalog } = require('./broker');
const { publishCatalog } = require('./catalogPublication');
const { fingerprint, normalizeTarget } = require('./contract');

const ADAPTER = 'openclaw-subscription';
const sha256 = data => createHash('sha256').update(data).digest('hex');
const targetId = ref => ADAPTER + '-' + fingerprint(ref).slice(0, 20);
const profileBytes = profile => Buffer.from(JSON.stringify(profile, null, 2) + '\n');
function requireValid(value, code) {
  if (!value) throw new Error(code);
}

function validateSettings({ runtimeRoot, configPath, agentId, ref }) {
  requireValid([runtimeRoot, configPath].every(p => typeof p === 'string' && path.isAbsolute(p))
    && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agentId || '')
    && /^openai\/[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(ref || ''), 'SUBSCRIPTION_SETTINGS_INVALID');
  return { runtimeRoot, configPath, agentId, ref };
}

// Only store the identity and settings the executor needs to repeat discovery.
// No auth material, timestamps or cached access decisions enter this profile.
function projectProfile(settings, found) {
  const { runtimeVersion, model, fingerprint: proof } = found;
  requireValid(isDeepStrictEqual(settings, validateSettings(found)) && /^[0-9a-f]{64}$/.test(proof)
    && typeof runtimeVersion === 'string' && runtimeVersion && model?.id === settings.ref.split('/')[1]
    && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0
    && Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0
    && typeof model.name === 'string' && model.name.trim(), 'SUBSCRIPTION_DISCOVERY_MISMATCH');
  return { ...settings, runtimeVersion, model: { id: model.id, name: model.name, contextWindow: model.contextWindow,
    maxTokens: model.maxTokens }, fingerprint: proof };
}

async function runtimePins({ runtimeRoot, runtimeVersion }) {
  const dist = path.join(runtimeRoot, 'dist');
  const ai = path.resolve(runtimeRoot, '../@openclaw/ai');
  const executors = path.join(__dirname, 'executors');
  const modules = (await readdir(executors)).filter(name => /^openclaw-subscription(?:-[a-z0-9_-]+)?\.js$/i.test(name)).sort();
  const adapters = (await readdir(path.join(ai, 'dist'))).filter(name => /^openai-chatgpt-responses-[a-z0-9_-]+\.mjs$/i.test(name));
  const manifest = path.join(runtimeRoot, 'package.json');
  requireValid(JSON.parse(await readFile(manifest)).version === runtimeVersion && modules.includes(ADAPTER + '.js')
    && modules.includes(ADAPTER + '-runtime.js') && adapters.length === 1, 'SUBSCRIPTION_RUNTIME_MISMATCH');
  const files = [
    ['node', process.execPath], ['broker-contract', path.join(__dirname, 'contract.js')],
    ...modules.map(name => [name.slice(0, -3), path.join(executors, name)]),
    ['openclaw-package', manifest],
    ...['llm', 'agent-runtime', 'provider-auth-runtime'].map(name => ['openclaw-' + name, path.join(dist, 'plugin-sdk', name + '.js')]),
    ['openclaw-openai-catalog', path.join(dist, 'extensions/openai/openai-provider-catalog.js')],
    ['openclaw-ai-package', path.join(ai, 'package.json')],
    ['openclaw-chatgpt-transport', path.join(ai, 'dist', adapters[0])]
  ];
  return Promise.all(files.map(async ([name, file]) => ({ name, path: await realpath(file), sha256: sha256(await readFile(file)) })));
}

async function buildEntry(profile, file) {
  const runtime = await runtimePins(profile);
  const pin = { name: 'openclaw-subscription-profile', path: file, sha256: sha256(profileBytes(profile)) };
  const target = normalizeTarget({
    id: targetId(profile.ref), label: 'OpenClaw · ' + profile.model.name + ' · subscription',
    mode: 'isolated_model', tier: 'free_cloud', billing: 'included', available: true,
    provider: profile.ref.split('/')[0], model: profile.model.id, modelVersion: 'unknown',
    harness: { name: 'openclaw', version: profile.runtimeVersion }, adapter: { name: ADAPTER, version: '1.0.0' },
    profile: { id: ADAPTER + '-v1', version: '1', fingerprint: fingerprint([{ name: pin.name, sha256: pin.sha256 }]) },
    api: { name: 'openclaw-model-sdk', version: profile.runtimeVersion }, contextWindow: profile.model.contextWindow,
    capabilities: { candidate: true, judge: false }, catalogFingerprint: profile.fingerprint,
    pricing: { kind: 'free', currency: 'USD', source: 'native-subscription-included-marginal-cost' }
  });
  return { target, attestations: { noMemory: true, noTools: true, noFallback: true, noFanOut: true, noDelivery: true, ephemeralSession: true },
    executor: { command: process.execPath, args: [runtime.find(p => p.name === ADAPTER).path, '--profile', file],
      envAllowlist: [], lock: 'openclaw-model-execution', capacity: 1, timeoutMs: 600000, maxOutputBytes: 2000000,
      pins: { runtime, profile: [pin] } } };
}

async function saveProfile(directory, bytes) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(await realpath(directory), 'subscription-' + sha256(bytes) + '.json');
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    try { await link(temporary, file); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const meta = await lstat(file);
      requireValid(meta.isFile() && !(meta.mode & 0o077) && (await readFile(file)).equals(bytes), 'SUBSCRIPTION_PROFILE_COLLISION');
    }
  } finally {
    await rm(temporary, { force: true });
  }
  return file;
}

// The gateway's periodic model catalogue does not qualify the subscription
// adapter. Only carry forward a complete, previously published, unchanged entry.
async function validateSubscription(entry) {
  const file = entry.executor.pins.profile[0].path;
  const meta = await lstat(file);
  requireValid(path.isAbsolute(file) && meta.isFile() && !(meta.mode & 0o077) && meta.size <= 65536, 'SUBSCRIPTION_PROFILE_INVALID');
  const bytes = await readFile(file);
  const found = JSON.parse(bytes);
  const profile = projectProfile(validateSettings(found), found);
  requireValid(bytes.equals(profileBytes(profile))
    && path.basename(file) === 'subscription-' + sha256(bytes) + '.json'
    && isDeepStrictEqual(entry, await buildEntry(profile, file)), 'SUBSCRIPTION_PROFILE_DRIFT');
}

function conflicts(entry, ref) {
  const { target } = entry;
  return target.id === targetId(ref) || (target.mode === 'isolated_model' && target.provider + '/' + target.model === ref);
}

async function materialize({ runtimeRoot, configPath, catalogPath, agentId, ref, discover }) {
  const settings = validateSettings({ runtimeRoot, configPath, agentId, ref });
  requireValid(path.isAbsolute(catalogPath || '') && (await lstat(catalogPath)).isFile(), 'SUBSCRIPTION_CATALOG_REQUIRED');
  const original = await readFile(catalogPath);
  const catalog = JSON.parse(original);
  requireValid(catalog.schema === 'agentx.benchmark-harness-catalog/v1' && Array.isArray(catalog.targets), 'SUBSCRIPTION_CATALOG_INVALID');
  const existing = catalog.targets.filter(entry => conflicts(entry, ref));
  requireValid(existing.length === 0 || (existing.length === 1 && existing[0].target.id === targetId(ref)
    && existing[0].target.adapter?.name === ADAPTER), 'SUBSCRIPTION_TARGET_COLLISION');
  const resolve = discover || require('./executors/openclaw-subscription').discover;
  const profile = projectProfile(settings, await resolve({ ...settings }));
  const file = await saveProfile(catalogPath + '.profiles', profileBytes(profile));
  const entry = await buildEntry(profile, file);
  const result = { targetId: entry.target.id, fingerprint: entry.target.fingerprint, changed: existing.length === 0 };
  if (existing.length) requireValid(isDeepStrictEqual(existing[0], entry), 'SUBSCRIPTION_TARGET_COLLISION');
  else catalog.targets.push(entry);
  const staged = catalogPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, JSON.stringify(catalog, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    const checked = await loadCatalog(staged);
    requireValid(checked.entries.some(e => e.target.id === result.targetId && e.target.available
      && e.target.fingerprint === result.fingerprint), 'SUBSCRIPTION_CATALOG_STALE');
    if (result.changed) await publishCatalog(catalogPath, staged, original);
    else requireValid((await readFile(catalogPath)).equals(original), 'CATALOG_CHANGED');
    return result;
  } finally {
    await rm(staged, { force: true });
  }
}

if (require.main === module) {
  const [runtimeRoot, configPath, catalogPath, agentId, ref] = process.argv.slice(2);
  materialize({ runtimeRoot, configPath, catalogPath, agentId, ref }).then(result => console.log(JSON.stringify(result))).catch(error => {
    const code = error.code || error.message;
    console.error(/^[A-Z_]{2,80}$/.test(code) ? code : 'SUBSCRIPTION_PUBLICATION_FAILED');
    process.exitCode = 1;
  });
}
module.exports = { ADAPTER, materialize, validateSubscription, conflicts };
