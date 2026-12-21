'use strict';

// Keep provider selection and refresh authority with the configured native account.
// Never project a bearer, refresh token, provider-supplied URL or arbitrary fallback.
const { readFile } = require('node:fs/promises');
const { dirname, isAbsolute, join } = require('node:path');
const { pathToFileURL } = require('node:url');
const subscriptionClient = require('../subscription/client.cjs');

const CODEX = 'https://chatgpt.com/backend-api/codex';
const ROUTER = 'https://openrouter.ai/api/v1';
function requireValue(condition) {
  if (!condition) throw new Error('Unverified provider route');
}

// Explicit operator selection when a configured free fallback has been retired.
// The inventory's order breaks ties. Never add a model from the remote catalogue.
function pickFree(config, available) {
  const candidates = config.models.providers.openrouter.models.filter(m => m.id.endsWith(':free'));
  const chosen = candidates.find(m => available.some(r => r.id === m.id
    && r.pricing?.prompt === '0' && r.pricing.completion === '0' && r.supported_parameters?.includes('tools')));
  requireValue(chosen);
  return chosen.id;
}

// The catalogue snapshot supplies only the model and its context. The
// subscription owner controls the identity, provider and endpoint.
function includedRoute(pin, agentId, native) {
  requireValue(pin?.agentId === agentId && pin.provider === native.provider
    && pin.billing === 'included' && pin.api === 'openai-chatgpt-responses'
    && typeof pin.model === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,149}$/.test(pin.model)
    && Number.isSafeInteger(pin.contextWindow) && pin.contextWindow > 0);
  return { ...native, id: pin.model, context: pin.contextWindow };
}

// No account reads in --describe or before Core's first budget decision.
// The shared owner rechecks this exact descriptor when resolving the bearer.
function hermesRoutes({ configPath, subscriptionFile, pinFile, core, report = false }, client = subscriptionClient) {
  requireValue(isAbsolute(configPath) && isAbsolute(subscriptionFile || '') && pinFile === undefined);
  return async () => {
    const owner = await client.describe(configPath);
    requireValue(core === undefined || core === owner.core);
    const pair = await subscriptionClient.readPrivate(subscriptionFile);
    function resolve(pin) {
      const route = includedRoute(pin, owner.agentId, { provider: 'openai', endpoint: CODEX });
      const models = owner.models.filter(m => m.id === route.id);
      requireValue(models.length === 1 && models[0].contextWindow === route.context);
      return route;
    }
    const main = resolve(pair.primary), backup = resolve(pair);
    requireValue(main.id !== backup.id);
    if (report) requireValue(owner.agentId === 'cloudx');
    const reportPolicy = report && { account: owner.accountSha256, revision: owner.runtimeVersion,
      core: owner.core, models: [main, backup].map(route => ({
        model: 'openai/' + route.id, context: route.context, maxTokens: owner.models.find(m => m.id === route.id).maxTokens
      })) };
    return { main, backup, headers: () => client.headers(configPath, owner), ...(report && { reportPolicy }) };
  };
}

function select(config, agentId, freePin, subscription) {
  requireValue(/^[a-zA-Z0-9_-]+$/.test(agentId) && Object.hasOwn(config.agents.entries, agentId));
  const { primary, fallbacks = [] } = config.agents.entries[agentId].model;
  function resolve(ref, provider, api, endpoint) {
    requireValue(ref.startsWith(provider + '/'));
    const id = ref.slice(provider.length + 1);
    const settings = config.models.providers[provider];
    const matches = settings.models.filter(item => item.id === id);
    const model = matches[0];
    requireValue(matches.length === 1 && /^[\w.-]+(?:\/[\w.-]+:free)?$/.test(id)
      && (model.api || settings.api) === api && (model.baseUrl || settings.baseUrl) === endpoint
      && Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0);
    return { provider, id, context: model.contextWindow, endpoint };
  }
  const native = resolve(primary, 'openai', 'openai-chatgpt-responses', CODEX);
  if (subscription !== undefined) {
    requireValue(freePin === undefined);
    const backup = includedRoute(subscription, agentId, native);
    const main = Object.hasOwn(subscription, 'primary')
      ? includedRoute(subscription.primary, agentId, native) : native;
    requireValue(backup.id !== main.id);
    return { main, backup };
  }
  const backups = fallbacks.filter(ref => ref.startsWith('openrouter/') && ref.endsWith(':free'));
  requireValue(backups.length <= 1);
  if (freePin !== undefined) {
    requireValue(backups.length === 1 && typeof freePin === 'string' && freePin.endsWith(':free'));
    backups[0] = 'openrouter/' + freePin;
  }
  const backup = backups.length ? resolve(backups[0], 'openrouter', 'openai-completions', ROUTER) : null;
  return { main: native, backup };
}

async function nativeHeaders(config, agentId, route, load) {
  if (route.provider === 'openrouter') {
    const ref = config.models.providers.openrouter.apiKey;
    requireValue(ref.source === 'file' && config.secrets.providers[ref.provider].source === 'file');
    const { resolveSecretRefValues } = await load('secret-ref-runtime');
    const values = await resolveSecretRefValues([ref], { config });
    const [key] = values.values();
    requireValue(values.size === 1 && typeof key === 'string' && key.length > 0);
    return { authorization: 'Bearer ' + key };
  }
  requireValue(route.provider === 'openai');
  const { resolveAgentDir, ensureAuthProfileStoreAsync, resolveAgentWorkspaceDir } = await load('agent-runtime');
  const { resolveApiKeyForProvider, resolveProviderAuthProfileMetadataAsync } = await load('provider-auth-runtime');
  const agentDir = resolveAgentDir(config, agentId);
  const store = await ensureAuthProfileStoreAsync(agentDir, { allowKeychainPrompt: false });
  const ids = Object.keys(store.profiles).filter(key => store.profiles[key].provider === route.provider
    && store.profiles[key].type === 'oauth');
  requireValue(ids.length === 1);
  const profileId = ids[0];
  const options = { provider: route.provider, cfg: config, agentDir, profileId };
  const auth = await resolveApiKeyForProvider({ ...options, workspaceDir: resolveAgentWorkspaceDir(config, agentId),
    lockedProfile: true });
  requireValue(auth?.mode === 'oauth' && auth.profileId === profileId && auth.apiKey);
  const owner = await resolveProviderAuthProfileMetadataAsync(options);
  requireValue(typeof owner?.accountId === 'string' && owner.accountId);
  return { authorization: 'Bearer ' + auth.apiKey, 'chatgpt-account-id': owner.accountId };
}

function nativeRoutes({ runtimeRoot, configPath, agentId, pinFile, subscriptionFile }) {
  requireValue(isAbsolute(runtimeRoot) && isAbsolute(configPath));
  process.env.OPENCLAW_STATE_DIR = dirname(configPath);
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  const load = name => import(pathToFileURL(join(runtimeRoot, 'dist/plugin-sdk', name + '.js')));
  return async () => {
    const config = JSON.parse(await readFile(configPath, 'utf8'));
    const pin = pinFile ? JSON.parse(await readFile(pinFile, 'utf8')) : undefined;
    const subscription = subscriptionFile ? JSON.parse(await readFile(subscriptionFile, 'utf8')) : undefined;
    const routes = select(config, agentId, pin, subscription);
    return { ...routes, headers: route => nativeHeaders(config, agentId, route, load) };
  };
}

async function discoverFree(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const response = await fetch(ROUTER + '/models', { redirect: 'error', signal: AbortSignal.timeout(12000) });
  requireValue(response.ok);
  return pickFree(config, (await response.json()).data);
}

module.exports = { hermesRoutes, nativeRoutes, select, nativeHeaders, pickFree, discoverFree };
