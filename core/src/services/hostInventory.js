'use strict';

// What runs on each host, as names and states. The installed observer reads it
// natively over the Operations SSH authority; Core bounds, dates and shares it.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validPath, defaultRunner } = require('./ecosystemObservations');

const CONTRACT = 'agentx.host-inventory/v1';
const OBSERVATION = 'agentx.host-inventory-observation/v1';
const LIVE_MS = 30000;
const SHARE_MS = 25000;
// The scene greys a host after the same delay.
const SOURCE_MS = 120000;
const MAX_STACKS = 64;
const MAX_MEMBERS = 64;
const HOST = /^[a-z0-9][a-z0-9-]{0,63}$/;
const STACK = /^[a-z0-9][a-z0-9._:/-]{0,95}$/;
const MEMBER = /^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,95}$/;
const IMAGE = /^[a-z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const KINDS = new Set(['compose', 'container', 'native', 'vm']);
const STATES = new Set(['online', 'degraded', 'offline', 'unknown']);
const MEMBER_STATES = new Set(['running', 'exited', 'paused', 'restarting', 'created', 'unknown']);
const HEALTH = new Set(['healthy', 'unhealthy', 'starting']);

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const label = value => typeof value === 'string' && value.length >= 1 && value.length <= 48 && !/[\u0000-\u001f\u007f]/.test(value);
const fail = code => Object.assign(new Error('Host inventory is unavailable.'), { code });

function loadConfig(env = process.env) {
  if (!env.AGENTX_INSTANCE_ROOT) throw fail('HOST_INVENTORY_NOT_CONFIGURED');
  let raw;
  try { raw = fs.readFileSync(path.join(env.AGENTX_INSTANCE_ROOT, 'config/host-inventory.json')); }
  catch (error) { throw fail(error.code === 'ENOENT' ? 'HOST_INVENTORY_NOT_CONFIGURED' : 'HOST_INVENTORY_CONFIG_INVALID'); }
  try {
    if (raw.length > 32768) throw new Error('oversized');
    const data = JSON.parse(raw);
    const hosts = data.hosts.map(host => host.id);
    if (data.version !== 1 || !validPath(data.observer?.script) || !validPath(data.observer?.config)
      || !hosts.length || hosts.length > 8 || new Set(hosts).size !== hosts.length || !hosts.every(id => HOST.test(id))) throw new Error('invalid');
    return { revision: createHash('sha256').update(raw).digest('hex'), observer: data.observer, hosts };
  } catch { throw fail('HOST_INVENTORY_CONFIG_INVALID'); }
}

// Copy named fields only: an observer answer never passes through as received.
function projectStack(raw, hostId) {
  if (!object(raw) || typeof raw.id !== 'string' || !STACK.test(raw.id) || !raw.id.startsWith(hostId + '/')
    || !label(raw.name) || !KINDS.has(raw.kind) || !STATES.has(raw.state) || !Array.isArray(raw.members)) return null;
  const members = raw.members.slice(0, MAX_MEMBERS)
    .filter(member => object(member) && typeof member.name === 'string' && MEMBER.test(member.name) && MEMBER_STATES.has(member.state))
    .map(member => ({ name: member.name, state: member.state, health: HEALTH.has(member.health) ? member.health : null,
      ...(typeof member.image === 'string' && IMAGE.test(member.image) && { image: member.image }) }));
  return { id: raw.id, name: raw.name, kind: raw.kind, state: raw.state, members };
}

function projectObservation(body, config, now) {
  if (!object(body) || body.contract !== OBSERVATION || body.configurationRevision !== config.revision || !Array.isArray(body.hosts)) {
    throw fail('HOST_INVENTORY_UNAVAILABLE');
  }
  const hosts = new Map();
  for (const raw of body.hosts) {
    if (!object(raw) || !config.hosts.includes(raw.id) || hosts.has(raw.id) || !Array.isArray(raw.stacks)) continue;
    const at = typeof raw.observedAt === 'string' ? Date.parse(raw.observedAt) : NaN;
    // A few seconds of clock difference between the two machines is not a future reading.
    if (!Number.isFinite(at) || at > now + 5000) continue;
    const stacks = new Map();
    for (const item of raw.stacks.slice(0, MAX_STACKS)) {
      const stack = projectStack(item, raw.id);
      if (stack && !stacks.has(stack.id)) stacks.set(stack.id, stack);
    }
    hosts.set(raw.id, { observedAt: Math.min(at, now), stacks: [...stacks.values()] });
  }
  return hosts;
}

function createHostInventory({ env = process.env, runner = defaultRunner, load = () => loadConfig(env), now = Date.now } = {}) {
  // The last reading of each host keeps its own date: a silent host turns stale, it does not empty.
  let known = new Map(), key = null, until = 0, pending = null;

  async function refresh(config) {
    const target = env.AGENTX_OPERATIONS_SSH_TARGET;
    if (!target) throw fail('HOST_INVENTORY_NOT_CONFIGURED');
    const command = `python3 '${config.observer.script}' --config '${config.observer.config}' --revision '${config.revision}'`;
    const { stdout } = await runner(target, command, { maxBuffer: 262144 });
    return projectObservation(JSON.parse(stdout), config, now());
  }

  return async function read() {
    const config = load();
    if (key !== config.revision) { known = new Map(); key = config.revision; until = 0; pending = null; }
    if (now() >= until) {
      if (!pending) {
        const request = refresh(config).then(hosts => {
          if (pending === request) for (const [id, host] of hosts) known.set(id, host);
        }, error => {
          if (error.code === 'HOST_INVENTORY_NOT_CONFIGURED') throw error;
          // The reason can name a private target. The dates already tell the reader.
        }).finally(() => {
          if (pending === request) { pending = null; until = now() + SHARE_MS; }
        });
        pending = request;
      }
      await pending;
    }
    if (!known.size) throw fail('HOST_INVENTORY_UNAVAILABLE');
    const generated = now();
    return {
      contract: CONTRACT, generatedAt: new Date(generated).toISOString(), expiresAt: new Date(generated + LIVE_MS).toISOString(),
      // A host never read is left out: an empty list would claim that nothing runs there.
      hosts: config.hosts.filter(id => known.has(id)).map(id => {
        const { observedAt, stacks } = known.get(id);
        return { id, observedAt: new Date(observedAt).toISOString(), freshness: generated - observedAt < SOURCE_MS ? 'current' : 'stale', stacks };
      })
    };
  };
}

module.exports = { CONTRACT, loadConfig, projectObservation, createHostInventory };
