'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, readFile, writeFile, rm, mkdtemp, stat, readdir } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { normalizeBenchmarkTarget } = require('../../../shared/benchmarkTargetContract');
const { materialize, validateSubscription } = require('../materialize-openclaw-subscription');
const { materialize: refresh } = require('../materialize-openclaw-model-catalog');
const { loadCatalog } = require('../broker');

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'subscription-target-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runtimeRoot = path.join(root, 'openclaw'), configPath = path.join(root, 'app.json'), catalogPath = path.join(root, 'targets.json');
  const version = '2026.10.1';
  for (const file of ['package.json', 'dist/plugin-sdk/llm.js', 'dist/plugin-sdk/agent-runtime.js',
    'dist/plugin-sdk/provider-auth-runtime.js', 'dist/extensions/openai/openai-provider-catalog.js',
    '../@openclaw/ai/package.json', '../@openclaw/ai/dist/openai-chatgpt-responses-example.mjs']) {
    const destination = path.join(runtimeRoot, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, file.endsWith('package.json') ? JSON.stringify({ version }) : '// synthetic fixture');
  }
  await writeFile(configPath, 'private-credentials-sentinel');
  const model = { model: 'example/free', name: 'Example', contextWindow: 5120, maxTokens: 1024,
    fingerprint: 'a'.repeat(64), origin: 'cloud', billing: { kind: 'free', source: 'fixture' },
    isolation: { singleCallQualified: true, providerRouting: true } };
  const native = { runtimeVersion: '2026.8.8', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 300000).toISOString(), models: [model] };
  const client = { catalog: async () => native };
  await refresh({ output: catalogPath, client });
  const settings = { runtimeRoot, configPath, agentId: 'example', ref: 'openai/fixture' };
  const discover = async actual => {
    assert.deepEqual(actual, settings);
    return { ...actual, runtimeVersion: version, fingerprint: 'c'.repeat(64), apiKey: 'private-credentials-sentinel',
      model: { id: 'fixture', name: 'Fixture', contextWindow: 16384, maxTokens: 2048, headers: { test: 'private-credentials-sentinel' } } };
  };
  return { input: { ...settings, catalogPath, discover }, native, client,
    current: async () => JSON.parse(await readFile(catalogPath)),
    refresh: () => refresh({ output: catalogPath, existingCatalogPath: catalogPath, client }) };
}

test('isolated subscription candidate publishes atomically with stable private pins and included billing', async t => {
  const { input, current } = await fixture(t);
  const before = await current(), first = await materialize(input);
  assert.equal(first.changed, true);
  const catalog = await current();
  assert.deepEqual(catalog.catalog, before.catalog);
  assert.deepEqual(catalog.targets.slice(0, -1), before.targets);
  const entry = catalog.targets.at(-1), { target, executor } = entry;
  assert.equal(target.id, first.targetId);
  assert.equal(target.fingerprint, first.fingerprint);
  assert.equal(target.catalogFingerprint, 'c'.repeat(64));
  assert.equal(target.mode, 'isolated_model');
  assert.equal(target.billing, 'included');
  assert.equal(target.tier, 'free_cloud');
  assert.equal(target.pricing.kind, 'free');
  assert.equal(target.api.name, 'openclaw-model-sdk');
  assert.equal(target.adapter.name, 'openclaw-subscription');
  assert.equal(target.capabilities.candidate, true);
  assert.equal(target.capabilities.judge, false);
  assert.equal(target.available, true);
  assert.equal(normalizeBenchmarkTarget(target).fingerprint, first.fingerprint);
  assert.deepEqual(executor.envAllowlist, []);
  assert.equal(executor.args[1], '--profile');
  assert.equal(executor.command, process.execPath);
  assert.equal(executor.pins.runtime.length >= 11, true);
  const pin = executor.pins.profile[0];
  assert.equal(pin.path, executor.args[2]);
  assert.equal((await stat(pin.path)).mode & 0o777, 0o600);
  assert.equal(path.basename(pin.path), 'subscription-' + pin.sha256 + '.json');
  assert.equal((await readFile(pin.path, 'utf8')).includes('private-credentials-sentinel'), false);
  await validateSubscription(entry);
  const inode = (await stat(input.catalogPath)).ino;
  assert.deepEqual(await materialize(input), { ...first, changed: false });
  assert.equal((await stat(input.catalogPath)).ino, inode);
  assert.equal((await loadCatalog(input.catalogPath)).entries.length, 2);
});

test('refresh keeps the independently pinned runtime and never substitutes a gateway paid route', async t => {
  const { input, native, current, refresh } = await fixture(t);
  await materialize(input);
  const before = (await current()).targets.at(-1);
  native.models.push({ ...native.models[0], model: input.ref, billing: { kind: 'paid',
    rates: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 } } });
  native.expiresAt = new Date(Date.now() + 400000).toISOString();
  const result = await refresh();
  const after = await current();
  assert.equal(result.skipped[0].reason, 'subscription-route-reserved');
  assert.equal(after.targets.length, 2);
  assert.deepEqual(after.targets.at(-1), before);
  assert.equal(after.catalog.expiresAt, native.expiresAt);
  await writeFile(path.join(input.runtimeRoot, 'dist/plugin-sdk/llm.js'), '// changed');
  const drift = await refresh();
  assert.ok(drift.skipped.some(item => item.reason === 'subscription-profile-drift'));
  assert.deepEqual((await current()).targets.map(row => row.target.model), ['free']);
  assert.deepEqual((await current()).reservedSubscriptionRefs, [input.ref]);
  await refresh();
  assert.deepEqual((await current()).targets.map(row => row.target.model), ['free']);
});

test('subscription rejects a mismatched model, ambiguous transports, duplicate targets or a competing update', async t => {
  const { input, current } = await fixture(t);
  const original = await current();
  await assert.rejects(materialize({ ...input, discover: async s => ({ ...await input.discover(s), ref: 'openai/other' }) }), /DISCOVERY_MISMATCH/);
  const extra = path.resolve(input.runtimeRoot, '../@openclaw/ai/dist/openai-chatgpt-responses-second.mjs');
  await writeFile(extra, '// duplicate');
  await assert.rejects(materialize(input), /RUNTIME_MISMATCH/);
  await rm(extra);
  assert.deepEqual(await current(), original);
  const raced = { ...original, revision: 2 };
  await assert.rejects(materialize({ ...input, discover: async s => {
    await writeFile(input.catalogPath, JSON.stringify(raced));
    return input.discover(s);
  } }), /CATALOG_CHANGED/);
  assert.deepEqual(await current(), raced);
  assert.equal((await readdir(path.dirname(input.catalogPath))).some(f => f.endsWith('.tmp')), false);
  await materialize(input);
  const published = await current();
  const copy = structuredClone(published.targets.at(-1));
  copy.target.id = 'collision';
  published.targets.unshift(copy);
  await writeFile(input.catalogPath, JSON.stringify(published));
  await assert.rejects(materialize(input), /TARGET_COLLISION/);
  assert.deepEqual(await current(), published);
});

test('refresh retires subscription metadata with changed profile contents or attestations', async t => {
  const { input, current, refresh } = await fixture(t);
  await materialize(input);
  const entry = (await current()).targets.at(-1);
  await assert.rejects(validateSubscription({ ...entry, attestations: { ...entry.attestations, noTools: false } }), /PROFILE_DRIFT/);
  const file = entry.executor.pins.profile[0].path;
  await writeFile(file, '{}');
  await assert.rejects(materialize(input), /PROFILE_COLLISION/);
  const result = await refresh();
  assert.ok(result.skipped.some(item => item.reason === 'subscription-profile-drift'));
  assert.equal((await current()).targets.length, 1);
});
