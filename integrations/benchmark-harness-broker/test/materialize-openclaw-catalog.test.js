'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, readdir, stat, rm } = require('node:fs/promises');
const { createHash } = require('node:crypto');
const os = require('node:os');
const path = require('node:path');
const { materialize } = require('../materialize-openclaw-catalog');
const { syncSubscription } = require('../sync-openclaw-subscription');
const { loadCatalog, observeExecutorPins } = require('../broker');

async function installation(t, extension) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'benchmark-openclaw-catalog-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith('benchmark-openclaw-catalog-'));
    return rm(root, { recursive: true, force: true });
  });
  const dist = path.join(root, 'dist');
  await mkdir(dist);
  const openclaw = path.join(root, 'openclaw.mjs');
  await writeFile(openclaw, '// fixture entry\n');
  await writeFile(path.join(root, 'package.json'), JSON.stringify({ type: 'module', version: '2026.9.4' }));
  await writeFile(path.join(dist, `agent-exec-fixture.${extension}`), '// fixture agent exec\n');
  await writeFile(path.join(dist, `core-coding-tools-fixture.${extension}`),
    'export function t() { return ["read", "write", "edit"].map(name => ({ name, parameters: { type: "object", properties: { path: { type: "string" } } } })); }\n');
  const profilePath = path.join(root, 'instance-profile.json');
  await writeFile(profilePath, await readFile(path.join(__dirname, '../profiles/openclaw-native-v1.example.json')));
  return { root, dist, openclaw, profilePath, output: path.join(root, 'targets.json') };
}

test('requires an explicit instance profile before inspecting any native installation', async () => {
  await assert.rejects(materialize({ openclaw: '/not-inspected', output: '/not-written' }), /Explicit absolute/);
});

for (const extension of ['js', 'mjs']) {
  test(`materializes and pins installed OpenClaw ${extension} modules`, async (t) => {
    const fixture = await installation(t, extension);
    await materialize(fixture);
    const catalog = JSON.parse(await readFile(fixture.output, 'utf8'));
    const { target, executor } = catalog.targets[0];
    assert.equal(target.harness.version, '2026.9.4');
    // A local Ollama cell runs under the budget Core enforces before each call (#897).
    assert.equal(target.tier, 'local');
    assert.equal(target.available, true);
    assert.equal(target.capabilities.candidate, true);
    assert.deepEqual(target.nativePolicy.tools.map(tool => tool.name).sort(), ['edit', 'read', 'write']);
    for (const name of ['openclaw-agent-exec', 'openclaw-coding-tools']) {
      const pin = executor.pins.runtime.find(entry => entry.name === name);
      assert.ok(pin.path.endsWith(`.${extension}`));
      assert.match(pin.sha256, /^[a-f0-9]{64}$/);
    }
  });
}

test('rejects ambiguous installations with both js and mjs coding modules', async (t) => {
  const fixture = await installation(t, 'js');
  await writeFile(path.join(fixture.dist, 'core-coding-tools-other.mjs'), 'export function t() {}\n');
  await assert.rejects(materialize(fixture), /exactly one core-coding-tools-/);
});

test('adds a named subscription agent without replacing the local target or copying auth', async (t) => {
  const fixture = await installation(t, 'mjs');
  const profilePath = path.join(fixture.root, 'cloudx.json');
  const profile = {
    models: { providers: { openai: { api: 'openai-completions', models: [
      { id: 'sol', name: 'Sol', api: 'openai-chatgpt-responses', contextWindow: 100000 }
    ] } } },
    agents: { defaults: { systemAgent: { agentId: 'cloudx' } }, entries: {
      cloudx: { agentDir: '/private/cloudx/agent', model: { primary: 'openai/sol', fallbacks: [] } }
    } },
    tools: { allow: ['read', 'write', 'edit'] }
  };
  await writeFile(profilePath, JSON.stringify(profile));
  await materialize({ ...fixture, additionalProfilePaths: [profilePath] });
  const catalog = JSON.parse(await readFile(fixture.output, 'utf8'));
  assert.deepEqual(catalog.targets.map(entry => entry.target.id), ['openclaw-local', 'openclaw-cloudx']);
  const { target, executor } = catalog.targets[1];
  assert.equal(target.provider, 'openai');
  assert.equal(target.model, 'sol');
  assert.equal(target.tier, 'free_cloud');
  // Core never sees a cloud agent's calls, so nothing enforces its budget (#506).
  assert.equal(target.available, false);
  assert.equal(catalog.targets[0].target.available, true);
  assert.match(target.pricing.source, /subscription-included-usage/);
  assert.equal(target.profile.id, 'openclaw-cloudx');
  assert.deepEqual(target.nativePolicy.networkDestinations, ['openai']);
  assert.equal(executor.args.at(-1), profilePath);
  assert.ok(Date.parse(catalog.catalog.expiresAt) > Date.parse(catalog.catalog.observedAt));
  assert.ok(!JSON.stringify(catalog).includes('/private/cloudx/agent'));
  profile.models.providers.openai.models[0].api = 'openai-responses';
  await writeFile(profilePath, JSON.stringify(profile));
  await assert.rejects(materialize({ ...fixture, additionalProfilePaths: [profilePath], nativeCatalogue: { runtimeVersion: '2026.9.4', models: [] } }), /billing evidence/);
});


test('native catalogue preserves cloud billing while all unqualified agent routes remain unavailable', async t => {
  const fixture = await installation(t, 'mjs');
  const profilePath = path.join(fixture.root, 'cloud.json');
  const profile = { models: { providers: { openrouter: { api: 'openai-completions', models: [
    { id: 'vendor/model', name: 'Cloud', contextWindow: 8192 }
  ] } } }, agents: { defaults: { systemAgent: { agentId: 'cloud' } }, entries: {
    cloud: { model: { primary: 'openrouter/vendor/model', fallbacks: [] } }
  } }, tools: { allow: ['read'] } };
  await writeFile(profilePath, JSON.stringify(profile));
  for (const kind of ['free', 'paid']) {
    const nativeCatalogue = { runtimeVersion: '2026.9.4', observedAt: new Date().toISOString(), models: [
      { model: 'openrouter/vendor/model', billing: { kind, source: 'native-catalog',
        rates: { input: kind === 'paid' ? 1 : 0, output: kind === 'paid' ? 2 : 0, cacheRead: 0, cacheWrite: 0 } } }
    ] };
    await materialize({ ...fixture, additionalProfilePaths: [profilePath], nativeCatalogue });
    const target = JSON.parse(await readFile(fixture.output)).targets[1].target;
    assert.equal(target.provider, 'openrouter'); assert.equal(target.billing, kind);
    assert.equal(target.mode, 'native_agent'); assert.equal(target.modelVersion, 'unknown');
    assert.equal(target.capabilities.judge, false); assert.equal(target.available, false);
  }
});

async function subscription(t) {
  const fixture = await installation(t, 'mjs');
  const profilePath = path.join(fixture.root, 'subscription-original.json');
  const configPath = path.join(fixture.root, 'gateway.json');
  const agentId = 'test-agent', api = 'openai-chatgpt-responses';
  const model = { id: 'previous', api, name: 'Previous', contextWindow: 8000 };
  const selection = { primary: 'openai/previous', fallbacks: [] };
  const profile = {
    models: { providers: { openai: { api: 'openai-completions', models: [model] } } },
    agents: { defaults: { systemAgent: { agentId }, model: selection },
      entries: { [agentId]: { agentDir: '/private/profile', model: selection } } },
    tools: { allow: ['read'] }
  };
  await writeFile(profilePath, JSON.stringify(profile));
  await materialize({ ...fixture, additionalProfilePaths: [profilePath] });
  const primary = 'openai/current';
  const config = { agents: { entries: { [agentId]: { model: { primary, fallbacks: ['forbidden/fallback'] },
    agentDir: '/forbidden/live', tools: { allow: ['forbidden'] } } } },
    tools: { allow: ['forbidden'] }, models: { providers: { openai: { apiKey: 'forbidden-key', models: [
      { api, id: 'current', name: 'Current', contextWindow: 64000, headers: { Authorization: 'forbidden' },
        agentRuntime: 'forbidden', reasoning: true }
    ] } } } };
  await writeFile(configPath, JSON.stringify(config));
  const billing = { kind: 'included' };
  const native = { runtimeVersion: '2026.9.4', observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString(),
    agents: [{ agentId: 'other', model: primary, billing, origin: 'cloud' }, { agentId, model: primary, billing, origin: 'cloud' }],
    models: [{ model: primary, name: 'Current', billing, origin: 'cloud', contextWindow: 64000, reasoning: true,
      authScope: 'other', isolation: { singleCallQualified: false } }] };
  const input = { openclaw: fixture.openclaw, configPath, catalogPath: fixture.output, agentId, client: { catalog: async () => native } };
  return { input, profilePath, native, config, original: await readFile(fixture.output) };
}

test('sync follows the exact native subscription agent, retains independent pins and dates, and is idempotent', async t => {
  const { input, profilePath, original } = await subscription(t);
  const before = JSON.parse(original), previous = await readFile(profilePath);
  assert.equal((await syncSubscription(input)).changed, true);
  const after = JSON.parse(await readFile(input.catalogPath));
  const { target, executor } = after.targets[1];
  assert.deepEqual({ ...after, targets: after.targets.slice(0, 1) }, { ...before, targets: before.targets.slice(0, 1) });
  assert.equal(target.available, false);
  assert.equal(target.model, 'current');
  assert.equal(target.contextWindow, 64000);
  assert.equal(target.billing, 'included');
  assert.notEqual(target.profile.fingerprint, before.targets[1].target.profile.fingerprint);
  assert.deepEqual(target.nativePolicy, before.targets[1].target.nativePolicy);
  assert.deepEqual(executor.pins.runtime, before.targets[1].executor.pins.runtime);
  const pin = executor.pins.profile[0], bytes = await readFile(pin.path);
  assert.equal(path.basename(pin.path), 'subscription-' + createHash('sha256').update(bytes).digest('hex') + '.json');
  assert.equal((await stat(pin.path)).mode & 0o777, 0o600);
  assert.deepEqual(await readFile(profilePath), previous);
  assert.equal(bytes.includes('forbidden'), false);
  const p = JSON.parse(bytes);
  assert.deepEqual(p.agents.defaults.model, { primary: 'openai/current', fallbacks: [] });
  assert.deepEqual(p.agents.entries[input.agentId].model, p.agents.defaults.model);
  assert.deepEqual(p.tools.allow, ['read']);
  assert.equal(p.models.providers.openai.models[0].reasoning, true);
  const checked = (await loadCatalog(input.catalogPath)).entries[1];
  await observeExecutorPins(checked.executor, checked.target);
  const inode = (await stat(input.catalogPath)).ino;
  assert.equal((await syncSubscription(input)).changed, false);
  assert.equal((await stat(input.catalogPath)).ino, inode);
});

test('sync refuses missing agents, non-subscription routes, stale observations and pin drift without replacing the catalogue', async t => {
  const { input, native, config, original, profilePath } = await subscription(t);
  const fail = async (op, pattern) => {
    const copy = structuredClone(native);
    op(copy);
    await assert.rejects(syncSubscription({ ...input, client: { catalog: async () => copy } }), pattern);
    assert.deepEqual(await readFile(input.catalogPath), original);
  };
  await fail(c => c.agents.pop(), /MISSING_OR_AMBIGUOUS/);
  await fail(c => c.models.push(c.models[0]), /MISSING_OR_AMBIGUOUS/);
  await fail(c => { c.agents[1].model = 'openai/other'; }, /AGENT_MISMATCH/);
  await fail(c => { c.models[0].billing = { kind: 'paid' }; }, /MODEL_MISMATCH/);
  await fail(c => { c.expiresAt = new Date(0).toISOString(); }, /STALE/);
  await fail(c => { c.runtimeVersion = 'unknown'; }, /STALE/);
  config.models.providers.openai.models[0].api = 'openai-responses';
  await writeFile(input.configPath, JSON.stringify(config));
  await fail(() => {}, /MODEL_MISMATCH/);
  await writeFile(profilePath, '{}');
  await fail(() => {}, { code: 'PIN_DRIFT' });
  await assert.rejects(syncSubscription({ ...input, configPath: './relative' }), /EXPLICIT/);
});

test('sync never overwrites a concurrent refresh or a superseding configuration', async t => {
  for (const changeConfig of [true, false]) {
    const { input, native, original } = await subscription(t);
    const other = Buffer.concat([original, Buffer.from('\n')]);
    input.client.catalog = async () => {
      await writeFile(changeConfig ? input.configPath : input.catalogPath, other);
      return native;
    };
    await assert.rejects(syncSubscription(input), changeConfig ? /SOURCE_CHANGED/ : /CATALOG_CHANGED/);
    assert.deepEqual(await readFile(input.catalogPath), changeConfig ? original : other);
    assert.equal((await readdir(path.dirname(input.catalogPath))).some(file => /\.(tmp|publishing)$/.test(file)), false);
  }
});
