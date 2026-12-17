'use strict';

// One OpenClaw SDK in one ephemeral process. Use the agent's auth scope only;
// never open a conversation, a tool registry, a memory store or an agent loop.
const { readFile } = require('node:fs/promises');
const { join, dirname, isAbsolute } = require('node:path');
const { pathToFileURL } = require('node:url');
const { fingerprint } = require('../contract');

function check(ok, code) {
  if (!ok) throw new Error('OPENCLAW_' + code);
}

function select(source, provider, id) {
  const { outcomes, providers } = source || {};
  const route = providers?.[provider];
  check(outcomes?.length === 1 && outcomes[0].status === 'ready'
    && outcomes[0].provider === provider && route?.auth === 'oauth'
    && route.api === 'openai-chatgpt-responses', 'SUBSCRIPTION_DISCOVERY_FAILED');
  const url = new URL(route.baseUrl);
  check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash, 'UNSAFE_ROUTE');
  const matches = route.models.filter(m => m.id === id);
  const model = matches[0];
  check(matches.length === 1 && model.reasoning === true && model.input.includes('text')
    && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0
    && Number.isSafeInteger(model.maxTokens) && model.maxTokens > 0, 'SUBSCRIPTION_MODEL_UNAVAILABLE');
  return { ...model, provider, api: route.api, baseUrl: route.baseUrl };
}

async function openRuntime({ runtimeRoot, configPath, agentId, ref }) {
  check(isAbsolute(runtimeRoot) && isAbsolute(configPath) && /^[a-zA-Z0-9_-]+$/.test(agentId), 'PROFILE_INVALID');
  const [providerId, id, ...rest] = ref.split('/');
  check(providerId === 'openai' && id && !rest.length, 'SUBSCRIPTION_PROVIDER_INVALID');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  check(Object.hasOwn(config.agents.entries, agentId), 'AGENT_UNAVAILABLE');
  process.env.OPENCLAW_STATE_DIR = dirname(configPath);
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  const load = file => import(pathToFileURL(join(runtimeRoot, 'dist', file + '.js')));
  const { resolveAgentDir, ensureAuthProfileStore, resolveAgentWorkspaceDir } = await load('plugin-sdk/agent-runtime');
  const { resolveApiKeyForProvider, resolveProviderAuthProfileMetadataAsync } = await load('plugin-sdk/provider-auth-runtime');
  const { buildOpenAIProviderCatalog } = await load('extensions/openai/openai-provider-catalog');
  const agentDir = resolveAgentDir(config, agentId);
  const workspaceDir = resolveAgentWorkspaceDir(config, agentId);
  const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
  const ids = Object.keys(store.profiles).filter(key => store.profiles[key].provider === providerId && store.profiles[key].type === 'oauth');
  check(ids.length === 1, 'SUBSCRIPTION_ACCOUNT_AMBIGUOUS');
  const profileId = ids[0];
  const auth = await resolveApiKeyForProvider({ provider: providerId, cfg: config, agentDir, workspaceDir, profileId, lockedProfile: true });
  check(auth?.mode === 'oauth' && auth.profileId === profileId && auth.apiKey, 'SUBSCRIPTION_AUTH_REQUIRED');
  const owner = await resolveProviderAuthProfileMetadataAsync({ provider: providerId, cfg: config, agentDir, profileId });
  check(typeof owner?.accountId === 'string' && owner.accountId, 'SUBSCRIPTION_OWNER_UNKNOWN');
  const source = await buildOpenAIProviderCatalog().catalog.run({
    providerIds: [providerId], config, agentDir, workspaceDir,
    resolveProviderAuth: () => ({ mode: 'oauth', profileId })
  });
  const model = select(source, providerId, id);
  const pkg = JSON.parse(await readFile(join(runtimeRoot, 'package.json'), 'utf8'));
  check(pkg.name === 'openclaw' && pkg.version, 'SUBSCRIPTION_RUNTIME_INVALID');
  const profile = { runtimeRoot, configPath, agentId, ref, runtimeVersion: pkg.version,
    model: { id, name: model.name, contextWindow: model.contextWindow, maxTokens: model.maxTokens } };
  profile.fingerprint = fingerprint({ profile, owner: fingerprint([profileId, owner.accountId]), api: model.api, route: model.baseUrl,
    effort: 'low', outputLimitMode: 'verified-usage', thinkingLevels: model.compat?.supportedReasoningEfforts || null });
  const { stream } = await load('plugin-sdk/llm');
  return { profile, model,
    stream: (context, options) => stream(model, context, { ...options, apiKey: auth.apiKey }) };
}

module.exports = { openRuntime, select, check };
