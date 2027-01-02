'use strict';

const { randomUUID } = require('node:crypto');
const { lstat, mkdir, readFile, realpath, writeFile, rm } = require('node:fs/promises');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');
const { loadCatalog } = require('./broker');
const { publishCatalog } = require('./catalogPublication');
const { fingerprint, normalizeTarget } = require('./contract');
const { sha256, savePrivate } = require('./subscriptionFiles');
const { ADAPTER, VERSION, ALIAS, API, SANDBOX, WORKER, check, runHermes, toolPins } = require('./executors/hermes-native');

const ID = 'hermes-local';
const serialize = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const backup = (file, digest) => file + '.before-hermes-native-' + digest + '.json';

async function privateBytes(file) {
  const stat = await lstat(file);
  check(path.isAbsolute(file) && stat.isFile() && !(stat.mode & 0o077) && stat.size <= 1_000_000, 'FILE_INVALID');
  return readFile(file);
}

function origin(url) {
  const parsed = new URL(url);
  check(['http:', 'https:'].includes(parsed.protocol) && parsed.origin === url, 'ORIGIN_INVALID');
  return parsed;
}

async function buildEntry(profile, file) {
  const { revision, runtime: root, modelVersion, contextWindow, tools, host } = profile;
  const destination = origin(host);
  origin(profile.core);
  check(profile.schema === 'agentx.hermes-native-profile/v1' && path.isAbsolute(root)
    && revision === (await readFile(path.join(root, 'revision'), 'utf8')).trim() && /^[0-9a-f]{40}$/.test(revision)
    && /^[0-9a-f]{64}$/.test(modelVersion) && Number.isSafeInteger(contextWindow) && contextWindow > 0
    && tools.map(t => t.name).join(',') === 'patch,read_file,write_file'
    && tools.every(t => t.version === revision), 'PROFILE_INVALID');
  const files = [
    ['node', process.execPath], ['sandbox', SANDBOX], ['broker-contract', path.join(__dirname, 'contract.js')],
    ['profile-files', path.join(__dirname, 'subscriptionFiles.js')],
    [ADAPTER, path.join(__dirname, 'executors/hermes-native.js')], ['hermes-worker', WORKER],
    ['repo-fixture-adapter', path.join(__dirname, 'repoFixture.js')],
    ['repo-sandbox', path.join(__dirname, '../../shared/sandboxVerify.js')],
    ...['calibrationProbes', 'repoTaskFixtures', 'executableRepoGrader'].map(name =>
      [name, path.join(__dirname, '../../benchmark/src/services/qualification', name + '.js')]),
    ['hermes-revision', path.join(root, 'revision')], ['hermes-python', path.join(root, 'venv/bin/python')],
    ...['run_agent', 'agent/agent_init', 'agent/conversation_loop', 'agent/turn_api_call',
      'agent/chat_completion_helpers', 'agent/tool_executor', 'tools/file_tools'].map(name =>
      [path.basename(name), path.join(root, 'workspace', name + '.py')])
  ];
  const runtime = await Promise.all(files.map(async ([name, file]) => ({ name, path: file, sha256: sha256(await readFile(file)) })));
  const pin = { name: ADAPTER + '-profile', path: file, sha256: sha256(serialize(profile)) };
  const target = normalizeTarget({
    id: ID, label: 'Hermes · ' + ALIAS + ' · local', mode: 'native_agent', tier: 'local', billing: 'local',
    provider: 'ollama', model: ALIAS, modelVersion,
    harness: { name: 'hermes', version: revision }, adapter: { name: ADAPTER, version: VERSION },
    profile: { id: ADAPTER + '-v1', version: '1', fingerprint: fingerprint([{ name: pin.name, sha256: pin.sha256 }]) },
    api: { name: 'agentx-benchmark-native', version: '1' }, contextWindow, catalogFingerprint: fingerprint(profile),
    capabilities: { candidate: true, judge: false }, available: true,
    // A harness keeps host=null. Its logical network destination is also the
    // exact host that Benchmark must reserve, including with a remote judge.
    nativePolicy: { tools, filesystemMode: 'workspace_write', allowedOperations: ['read', 'create', 'update'],
      networkDestinations: ['ollama', destination.protocol + destination.host], maxTurns: 20, maxToolCalls: 40 }
  });
  return { target, attestations: { ephemeralSession: true, noMemory: true, noFallback: true, noDelivery: true },
    executor: { command: process.execPath, args: [runtime.find(p => p.name === ADAPTER).path, file],
      envAllowlist: [], lock: ADAPTER, capacity: 1, timeoutMs: 600000, maxOutputBytes: 2000000,
      pins: { runtime, profile: [pin] } } };
}

// Offline refresh never changes a profile or runs inference.
async function validateNative(entry) {
  const file = entry.executor.pins.profile[0].path;
  const bytes = await privateBytes(file);
  check(bytes.length <= 65536 && path.basename(file) === ADAPTER + '-' + sha256(bytes) + '.json', 'PROFILE_INVALID');
  const profile = JSON.parse(bytes);
  check(bytes.equals(serialize(profile)) && isDeepStrictEqual(entry, await buildEntry(profile, file)), 'PROFILE_DRIFT');
}

async function readPin(core, selected) {
  origin(selected);
  origin(core);
  const response = await fetch(core + API + '?host=' + encodeURIComponent(selected), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  check(response.ok, 'CORE_PIN_UNAVAILABLE');
  const { alias, model, modelVersion, host, contextWindow } = await response.json();
  check(host === selected && alias === ALIAS && model && sha256(model) === modelVersion, 'CORE_PIN_INVALID');
  return { modelVersion, host, contextWindow };
}

// Dry-run before the new Core route is installed. Only publication may use
// the bridge and the bridge independently resolves its own current pin.
async function previewPin(core, selected) {
  origin(core);
  origin(selected);
  const response = await fetch(core + '/api/nerve-center/host-preferences',
    { redirect: 'error', signal: AbortSignal.timeout(15_000) });
  check(response.ok, 'CORE_PIN_UNAVAILABLE');
  const preferences = (await response.json()).data;
  const pins = preferences.find(p => (p.hostUrl || p.host) === selected)?.pinnedModels.filter(p => p.model && p.contextSize > 0);
  check(pins?.length === 1, 'CORE_PIN_INVALID');
  return { modelVersion: sha256(pins[0].model), host: selected, contextWindow: pins[0].contextSize };
}

async function prepareProfile({ runtime, core, host }, pin, worker) {
  check(path.isAbsolute(runtime) && runtime === await realpath(runtime), 'RUNTIME_INVALID');
  const revision = (await readFile(path.join(runtime, 'revision'), 'utf8')).trim();
  const resolved = await pin(core, host);
  const { tools } = await worker(runtime, null, { describe: true, maxTurns: 20, maxTokens: 256 });
  return { schema: 'agentx.hermes-native-profile/v1', runtime, revision, core,
    ...resolved, tools: toolPins(tools, revision) };
}

async function preview(options) {
  const profile = await prepareProfile(options, previewPin, runHermes);
  const bytes = serialize(profile);
  const entry = await buildEntry(profile, '/preview.json');
  return { targetId: ID, host: profile.host, contextWindow: profile.contextWindow, profileSha256: sha256(bytes),
    profileFingerprint: entry.target.profile.fingerprint, fingerprint: entry.target.fingerprint };
}

async function materialize({ catalogPath, runtime, core, host, replaceFingerprint, disabledFingerprint },
  { pin = readPin, worker = runHermes } = {}) {
  const original = await privateBytes(catalogPath);
  const catalog = JSON.parse(original);
  check(catalog.schema === 'agentx.benchmark-harness-catalog/v1' && Array.isArray(catalog.targets), 'CATALOG_INVALID');
  const old = catalog.targets.filter(e => e.target.harness.name === 'openclaw' && e.target.mode === 'native_agent');
  const existing = catalog.targets.find(e => e.target.id === ID);
  const local = old.find(e => e.target.tier === 'local');
  const disabled = old.find(e => e.target.tier !== 'local' && !e.target.available);
  function matches(entry, fp) {
    return fp && entry?.target.fingerprint === fp && normalizeTarget(entry.target).fingerprint === fp;
  }
  if (old.length) {
    check(!existing && old.length === (disabled ? 2 : 1) && local?.target.available && matches(local, replaceFingerprint)
      && (disabled ? matches(disabled, disabledFingerprint) : !disabledFingerprint), 'REPLACEMENT_MISMATCH');
  } else check(!existing || existing.target.adapter.name === ADAPTER, 'TARGET_COLLISION');
  const profile = await prepareProfile({ runtime, core, host }, pin, worker);
  const bytes = serialize(profile);
  const folder = catalogPath + '.profiles';
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const file = await savePrivate(path.join(await realpath(folder), ADAPTER + '-' + sha256(bytes) + '.json'), bytes);
  const entry = await buildEntry(profile, file);
  const changed = !isDeepStrictEqual(existing, entry);
  if (changed) {
    if (existing) check(matches(existing, replaceFingerprint) && !disabledFingerprint, 'REPLACEMENT_MISMATCH');
    else if (!old.length) check(!replaceFingerprint && !disabledFingerprint, 'REPLACEMENT_MISMATCH');
    catalog.targets = catalog.targets.filter(e => !old.includes(e) && e !== existing);
    catalog.targets.push(entry);
  }
  const published = changed ? serialize(catalog) : original;
  const priorSha256 = sha256(original), publishedSha256 = sha256(published);
  const staged = catalogPath + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(staged, published, { flag: 'wx', mode: 0o600 });
    const checked = await loadCatalog(staged);
    check(checked.entries.some(e => e.target.available && e.target.fingerprint === entry.target.fingerprint), 'CATALOG_STALE');
    if (changed) {
      await savePrivate(backup(catalogPath, priorSha256), original);
      await publishCatalog(catalogPath, staged, original);
    } else check((await readFile(catalogPath)).equals(original), 'CATALOG_CHANGED');
    return { targetId: ID, fingerprint: entry.target.fingerprint, host: profile.host, contextWindow: profile.contextWindow,
      profileSha256: sha256(bytes), profileFingerprint: entry.target.profile.fingerprint, changed, priorSha256, publishedSha256 };
  } finally {
    await rm(staged, { force: true });
  }
}

if (require.main === module) {
  const { values, positionals } = require('node:util').parseArgs({
    options: { host: { type: 'string' }, preview: { type: 'boolean' } }, allowPositionals: true
  });
  const [catalogPath, runtime, core, replaceFingerprint, disabledFingerprint] = positionals;
  const options = { catalogPath, runtime, core, host: values.host, replaceFingerprint, disabledFingerprint };
  (values.preview ? preview(options) : materialize(options))
    .then(result => process.stdout.write(JSON.stringify(result) + '\n'))
    .catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
}

module.exports = { materialize, validateNative, buildEntry, readPin };
