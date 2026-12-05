'use strict';

// Reads and operates only the devices the instance lists in
// config/home-assistant.json. Core's list is the authorization boundary:
// Home Assistant enforces account permissions only where its code checks them.
const fs = require('node:fs');
const path = require('node:path');
const logger = require('../../config/logger');
const { baseOrigin, foldDeviceName } = require('./homeAssistantPlug');

const ENTITY = { light: /^light\.[a-z0-9_]+$/, switch: /^switch\.[a-z0-9_]+$/,
  sensor: /^(?:sensor|binary_sensor)\.[a-z0-9_]+$/ };
const ID = /^[a-z0-9][a-z0-9-]{0,29}$/;
const MAX_DEVICES = 60;
const cleanText = (value, max) => typeof value === 'string' && value.trim().length <= max
  && !/[\u0000-\u001f\u007f]/.test(value) ? value.trim() : '';

function configuration(env = process.env) {
  if (!env.AGENTX_INSTANCE_ROOT) return null;
  try {
    const root = env.AGENTX_INSTANCE_ROOT;
    const { baseUrl, plug, additionalPlugs, devices } = JSON.parse(
      fs.readFileSync(path.join(root, 'config/home-assistant.json'), 'utf8'));
    const origin = baseOrigin(baseUrl);
    if (!origin || !Array.isArray(devices)) return null;
    // A metered plug can feed the machines that run Core. Its switch stays
    // with the read-only plug reader whatever this list says.
    const plugSwitches = new Set([plug, ...(Array.isArray(additionalPlugs) ? additionalPlugs : [])]
      .map(row => row?.switchEntity).filter(Boolean));
    const ids = new Set(), entities = new Set(), rows = [];
    for (const row of devices.slice(0, MAX_DEVICES)) {
      const label = cleanText(row?.label, 80), room = cleanText(row?.room, 60);
      if (!label || !room || typeof row.id !== 'string' || !ID.test(row.id) || ids.has(row.id)
          || typeof row.entity !== 'string' || !ENTITY[row.kind]?.test(row.entity) || entities.has(row.entity)) continue;
      ids.add(row.id); entities.add(row.entity);
      rows.push({ id: row.id, label, room, kind: row.kind, entity: row.entity,
        aliases: [...new Set((Array.isArray(row.aliases) ? row.aliases.slice(0, 10) : [])
          .map(alias => cleanText(alias, 80)).filter(alias => foldDeviceName(alias).length >= 3))],
        controllable: row.control === 'direct' && row.kind !== 'sensor' && !plugSwitches.has(row.entity) });
    }
    return { origin, devices: rows,
      readTokenFile: path.join(root, 'credentials/home-assistant-nestor.token'),
      commandTokenFile: path.join(root, 'credentials/home-assistant-nestor-command.token') };
  } catch {
    return null;
  }
}

const describe = ({ id, label, room, kind, aliases, controllable }) => ({ id, label, room, kind, aliases, controllable });

async function token(file) {
  try {
    const value = (await fs.promises.readFile(file, 'utf8')).trim();
    return value && !/\s/.test(value) ? value : null;
  } catch {
    return null;
  }
}

async function getState(fetchImpl, config, bearer, entityId) {
  try {
    const response = await fetchImpl(new URL('/api/states/' + entityId, config.origin), {
      method: 'GET', redirect: 'error', signal: AbortSignal.timeout(2500),
      headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json' }
    });
    if (!response.ok) return null;
    const value = await response.json();
    return value?.entity_id === entityId ? value : null;
  } catch {
    return null;
  }
}

function reading(device, state) {
  const epoch = Date.parse(state?.last_reported ?? state?.last_updated);
  const raw = cleanText(state?.state, 40);
  if (!Number.isFinite(epoch) || !raw || raw === 'unavailable' || raw === 'unknown') return null;
  if (device.kind !== 'sensor' && raw !== 'on' && raw !== 'off') return null;
  const unit = cleanText(state.attributes?.unit_of_measurement, 12);
  const level = state.attributes?.brightness;
  return { value: raw, reportedAt: new Date(epoch).toISOString(), ...(device.kind === 'sensor' && unit && { unit }),
    ...(device.kind === 'light' && raw === 'on' && Number.isFinite(level) && level >= 0 && level <= 255
      && { brightnessPercent: Math.max(1, Math.round(level / 2.55)) }) };
}

function list({ config = configuration() } = {}) {
  if (!config) return { source: 'home-assistant', status: 'not_configured', devices: [] };
  return { source: 'home-assistant', status: 'available', devices: config.devices.map(describe) };
}

async function read({ device, room, config = configuration(), fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const result = (status, devices = []) => ({ source: 'home-assistant', status, devices, checkedAt: new Date(now()).toISOString() });
  if (!config) return result('not_configured');
  const wanted = foldDeviceName(room);
  const selected = config.devices.filter(row => device !== undefined ? row.id === device
    : room === undefined || foldDeviceName(row.room) === wanted);
  if (!selected.length) return result('unknown_device');
  const bearer = await token(config.readTokenFile);
  if (!bearer) return result('credentials_unavailable');
  const states = await Promise.all(selected.map(row => getState(fetchImpl, config, bearer, row.entity)));
  const devices = selected.map((row, index) => ({ ...describe(row), state: reading(row, states[index]) }));
  const answered = devices.filter(row => row.state).length;
  return result(answered === devices.length ? 'available' : answered ? 'partial' : 'unavailable', devices);
}

async function command({ device, command: requested, brightness, config = configuration(), fetchImpl = globalThis.fetch,
  now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const target = config?.devices.find(row => row.id === device);
  const result = (status, state) => ({ source: 'home-assistant', status, requested,
    device: target ? describe(target) : null, ...(state !== undefined && { state }), checkedAt: new Date(now()).toISOString() });
  if (!config) return result('not_configured');
  if (!target) return result('unknown_device');
  if (!target.controllable) return result('not_controllable');
  if (!['on', 'off'].includes(requested)
      || brightness !== undefined && (target.kind !== 'light' || requested !== 'on')) return result('unsupported_option');
  const bearer = await token(config.commandTokenFile);
  if (!bearer) return result('command_credentials_unavailable');

  let sent;
  try {
    const response = await fetchImpl(new URL(`/api/services/${target.kind}/turn_${requested}`, config.origin), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' },
      body: JSON.stringify({ entity_id: target.entity, ...(brightness !== undefined && { brightness_pct: brightness }) })
    });
    sent = response.ok ? 'accepted' : 'refused';
  } catch {
    // The request may or may not have reached the device: read before saying anything.
    sent = 'uncertain';
  }
  let state = null;
  for (let attempt = 0; attempt < (sent === 'refused' ? 1 : 5); attempt++) {
    if (attempt) await wait(400);
    state = reading(target, await getState(fetchImpl, config, bearer, target.entity));
    if (state?.value === requested) break;
  }
  const status = sent === 'refused' ? 'refused' : state?.value === requested ? 'confirmed'
    : sent === 'uncertain' ? 'uncertain' : 'unconfirmed';
  logger.info('Home Assistant command', { device: target.id, requested, status });
  return result(status, state);
}

module.exports = { configuration, list, read, command };
