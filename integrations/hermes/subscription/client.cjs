'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { constants, promises: fs } = require('node:fs');
const { isAbsolute, join } = require('node:path');
const { isDeepStrictEqual } = require('node:util');

function verify(ok) {
  if (!ok) throw new Error('HERMES_SUBSCRIPTION_UNVERIFIED');
}

async function readPrivate(file) {
  verify(isAbsolute(file));
  const fd = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    verify(info.isFile() && !(info.mode & 0o077) && info.uid === process.getuid() && info.size <= 65536);
    return JSON.parse(await fd.readFile('utf8'));
  } finally { await fd.close(); }
}

function exact(row, keys) {
  verify(isDeepStrictEqual(Object.keys(row).sort(), keys.sort()));
}

// No provider query or token resolution here. This path also runs during
// offline catalogue validation, before inference has an admission.
async function describe(configPath) {
  const data = await readPrivate(configPath);
  exact(data, ['schema', 'agentId', 'accountSha256', 'core', 'home', 'runtimeRoot', 'revision', 'models']);
  const { agentId, accountSha256, core, home, runtimeRoot, revision, models } = data;
  verify(data.schema === 'agentx.hermes-subscription/v1' && typeof agentId === 'string'
    && /^[a-zA-Z0-9_-]{1,100}$/.test(agentId) && /^[a-f0-9]{64}$/.test(accountSha256)
    && isAbsolute(home) && isAbsolute(runtimeRoot) && /^[a-f0-9]{40}$/.test(revision));
  const origin = new URL(core);
  verify(origin.origin === core && ['http:', 'https:'].includes(origin.protocol)
    && ['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname));
  const python = join(runtimeRoot, 'venv/bin/python');
  const authModule = join(runtimeRoot, 'workspace/hermes_cli/auth_codex.py');
  const authStoreModule = join(runtimeRoot, 'workspace/hermes_cli/auth.py');
  verify((await fs.readFile(join(runtimeRoot, 'revision'), 'utf8')).trim() === revision);
  await Promise.all([fs.access(python, constants.X_OK), fs.access(authModule), fs.access(authStoreModule)]);
  verify(Array.isArray(models) && models.length && models.length <= 64);
  for (const m of models) {
    exact(m, ['id', 'name', 'contextWindow', 'maxTokens']);
    verify(typeof m.id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,149}$/.test(m.id)
      && typeof m.name === 'string' && m.name.trim().length > 0 && m.name.length <= 180
      && Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0
      && Number.isSafeInteger(m.maxTokens) && m.maxTokens > 0 && m.maxTokens <= m.contextWindow);
  }
  verify(new Set(models.map(m => m.id)).size === models.length);
  return { agentId, accountSha256, core, home, python, authModule, authStoreModule, runtimeVersion: revision, models };
}

function invoke(descriptor, args = [], input) {
  return new Promise((resolve, reject) => {
    const child = execFile(descriptor.python, ['-IB', join(__dirname, 'owner.py'), '--home', descriptor.home,
      '--account-sha256', descriptor.accountSha256, ...args], {
      cwd: descriptor.home, env: { PATH: '/usr/bin:/bin' }, timeout: 65000, maxBuffer: 262144
    }, (error, stdout, stderr) => {
      // Never propagate an execFile exception. It includes stdout and stderr.
      if (!error) {
        try { return resolve(JSON.parse(stdout)); } catch { /* bounded diagnostic below */ }
      }
      const reason = /^(RATE_LIMITED|REFRESH_UNCONFIRMED|ACCOUNT_MISMATCH|ALREADY_PROVISIONED)$/.test(stderr.trim())
        ? stderr.trim() : 'HERMES_OAUTH_UNAVAILABLE';
      reject(new Error(reason));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(input);
  });
}

async function headers(configPath, expected) {
  const current = await describe(configPath);
  verify(isDeepStrictEqual(current, expected));
  const { accessToken, accountId } = await invoke(current);
  verify(typeof accountId === 'string' && createHash('sha256').update(accountId).digest('hex') === expected.accountSha256
    && typeof accessToken === 'string' && /^[!-~]+$/.test(accessToken));
  return { authorization: 'Bearer ' + accessToken, 'chatgpt-account-id': accountId };
}

async function allowed(core, send = fetch, signal = new AbortController().signal) {
  const result = await send(new URL('/api/budget/escalation-recommendation', core), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]), redirect: 'error', cache: 'no-store'
  });
  if (!result.ok) return false;
  const body = await result.json();
  // Core returns its recommendation directly. Do not infer a grant from
  // a wrapper, malformed success flag or another budget's health.
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'data' in body
    || ['success', 'ok'].some(key => key in body && body[key] !== true)) return false;
  const rule = body.escalation;
  return rule?.gate_basis === 'cloud_spend' && rule.cloud_allowed === true
    && (rule.recommendation === 'allow' || rule.recommendation === 'limited');
}

module.exports = { describe, headers, allowed, invoke, readPrivate };
