'use strict';

const { createHash, randomUUID } = require('node:crypto');
const { lstat, readFile, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { createOpenClawExecutionClient } = require('../../shared/openclawExecutionClient');
const { loadCatalog, observeExecutorPins } = require('./broker');
const { publishCatalog } = require('./catalogPublication');
const { fingerprint, normalizeTarget } = require('./contract');
const { materialize } = require('./materialize-openclaw-catalog');

const subscriptionApi = 'openai-chatgpt-responses';
const digest = data => createHash('sha256').update(data).digest('hex');
function check(valid, code) {
  if (!valid) throw new Error(code);
}
function only(entries, matches) {
  const found = entries.filter(matches);
  check(found.length === 1, 'SUBSCRIPTION_ENTRY_MISSING_OR_AMBIGUOUS');
  return found[0];
}

function verifyTarget(target, agentId) {
  check(target.id === 'openclaw-' + agentId && target.mode === 'native_agent' && target.available === false
    && target.billing === 'included' && target.tier === 'free_cloud' && target.harness.name === 'openclaw'
    && target.adapter.name === 'openclaw-benchmark' && target.api.name === 'openclaw-agent-exec'
    && target.fingerprint === normalizeTarget(target).fingerprint, 'DISABLED_SUBSCRIPTION_REQUIRED');
}

// The execution catalogue deduplicates models across agents. Its authScope
// identifies the model registry, whereas agents[] owns the actual selection.
function subscriptionProfile({ agentId, target, profile, config, native }) {
  verifyTarget(target, agentId);
  const { provider } = target;
  const previous = profile.models.providers[provider];
  const pinned = only(previous.models, m => m.id === target.model);
  const owner = profile.agents.entries[agentId];
  check(profile.agents.defaults.systemAgent.agentId === agentId && owner?.model?.primary === provider + '/' + target.model
    && (pinned.api || previous.api) === subscriptionApi, 'SUBSCRIPTION_PROFILE_MISMATCH');
  check(native.runtimeVersion === target.harness.version && Date.parse(native.observedAt) <= Date.now() + 300000
    && Date.parse(native.expiresAt) > Date.now() && Date.parse(native.expiresAt) > Date.parse(native.observedAt),
    'SUBSCRIPTION_CATALOG_STALE');
  const agent = only(native.agents, a => a.agentId === agentId);
  const primary = config.agents?.entries?.[agentId]?.model?.primary;
  check(typeof primary === 'string' && primary.startsWith(provider + '/') && agent.model === primary
    && agent.billing?.kind === 'included' && agent.origin === 'cloud', 'SUBSCRIPTION_AGENT_MISMATCH');
  const model = only(native.models, m => m.model === primary);
  const live = config.models.providers[provider];
  const selected = only(live.models, m => provider + '/' + m.id === primary);
  check(model.origin === 'cloud' && model.billing?.kind === 'included' && (selected.api || live.api) === subscriptionApi
    && Number.isSafeInteger(model.contextWindow) && selected.contextWindow === model.contextWindow
    && (selected.baseUrl || live.baseUrl) === (pinned.baseUrl || previous.baseUrl), 'SUBSCRIPTION_MODEL_MISMATCH');

  // Keep the pinned instance policy. Never import the live agent's
  // settings, fallbacks, headers, credentials, plugins or tool grants.
  const selection = { primary, fallbacks: [] };
  const updated = {
    id: selected.id, name: model.name || selected.id, api: subscriptionApi,
    contextWindow: model.contextWindow, reasoning: model.reasoning === true,
    baseUrl: pinned.baseUrl, agentRuntime: pinned.agentRuntime
  };
  return {
    ...profile,
    models: { ...profile.models, providers: { [provider]: { ...previous, models: [updated] } } },
    agents: { defaults: { ...profile.agents.defaults, model: selection }, entries: { [agentId]: { ...owner, model: selection } } }
  };
}

async function syncSubscription({ openclaw, configPath, catalogPath, agentId, client = createOpenClawExecutionClient() }) {
  check([openclaw, configPath, catalogPath].every(p => typeof p === 'string' && path.isAbsolute(p))
    && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(agentId || ''), 'EXPLICIT_SUBSCRIPTION_INPUTS_REQUIRED');
  check((await lstat(catalogPath)).isFile(), 'REGULAR_CATALOG_REQUIRED');
  const original = await readFile(catalogPath);
  const catalog = JSON.parse(original);
  const matches = entry => entry.target.id === 'openclaw-' + agentId;
  const entry = only(catalog.targets, matches);
  const { target, executor } = entry;
  verifyTarget(target, agentId);
  const pin = only(executor.pins.profile, p => p.name === 'openclaw-native-profile');
  check(path.isAbsolute(pin.path) && executor.args.at(-1) === pin.path, 'SUBSCRIPTION_PROFILE_MISMATCH');
  await observeExecutorPins(executor, target);
  const source = await readFile(pin.path);
  check(pin.sha256 === digest(source), 'SUBSCRIPTION_PROFILE_CHANGED');
  const settings = await readFile(configPath);
  const native = await client.catalog();
  const profile = subscriptionProfile({ agentId, target, profile: JSON.parse(source), config: JSON.parse(settings), native });
  const bytes = Buffer.from(JSON.stringify(profile, null, 2) + '\n');
  const info = { targetId: target.id, model: profile.agents.defaults.model.primary };
  if (bytes.equals(source)) {
    check((await readFile(configPath)).equals(settings) && (await readFile(catalogPath)).equals(original), 'SUBSCRIPTION_SOURCE_CHANGED');
    return { ...info, changed: false };
  }

  const profilePath = path.join(path.dirname(pin.path), 'subscription-' + digest(bytes) + '.json');
  try {
    await writeFile(profilePath, bytes, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    check((await lstat(profilePath)).isFile() && (await readFile(profilePath)).equals(bytes), 'SUBSCRIPTION_PROFILE_COLLISION');
  }

  const staged = catalogPath + '.' + randomUUID() + '.tmp';
  try {
    await materialize({ openclaw, output: staged, profilePath, nativeCatalogue: native });
    const next = only(JSON.parse(await readFile(staged)).targets, matches);
    verifyTarget(next.target, agentId);
    check(next.target.harness.version === native.runtimeVersion && next.executor.pins.profile[0].sha256 === digest(bytes)
      && fingerprint(next.target.nativePolicy) === fingerprint(target.nativePolicy), 'SUBSCRIPTION_POLICY_DRIFT');
    catalog.targets[catalog.targets.indexOf(entry)] = next;
    await writeFile(staged, JSON.stringify(catalog, null, 2) + '\n', { mode: 0o600 });
    const checked = only((await loadCatalog(staged)).entries, matches);
    // Disabled targets do not undergo the broker's ordinary runtime pin check.
    await observeExecutorPins(checked.executor, checked.target);
    check((await readFile(configPath)).equals(settings) && Date.parse(native.expiresAt) > Date.now(), 'SUBSCRIPTION_SOURCE_CHANGED');
    await publishCatalog(catalogPath, staged, original);
    return { ...info, changed: true };
  } finally {
    await rm(staged, { force: true });
  }
}

if (require.main === module) {
  const [openclaw, configPath, catalogPath, agentId] = process.argv.slice(2);
  syncSubscription({ openclaw, configPath, catalogPath, agentId }).then(result => console.log(JSON.stringify(result))).catch(error => {
    // Never print configuration parser errors or upstream response bodies.
    const code = error.code || error.message;
    console.error(/^[A-Z_]{2,80}$/.test(code) ? code : 'SUBSCRIPTION_SYNC_FAILED');
    process.exitCode = 1;
  });
}

module.exports = { subscriptionProfile, syncSubscription };
