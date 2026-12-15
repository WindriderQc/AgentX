'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configuration, list, read, command } = require('../../src/services/homeAssistantDevices');

const reported = '2026-10-12T12:34:56.000Z';
const now = () => Date.parse('2026-10-12T12:35:00.000Z');
let root;

function instance(devices, { commandToken = true, extra = {} } = {}) {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ha-devices-'));
  fs.mkdirSync(path.join(root, 'config'));
  fs.mkdirSync(path.join(root, 'credentials'));
  fs.writeFileSync(path.join(root, 'config/home-assistant.json'), JSON.stringify({
    baseUrl: 'http://home-assistant.example.invalid', devices, ...extra }));
  fs.writeFileSync(path.join(root, 'credentials/home-assistant-nestor.token'), 'read-token\n');
  if (commandToken) fs.writeFileSync(path.join(root, 'credentials/home-assistant-nestor-command.token'), 'command-token\n');
  return configuration({ AGENTX_INSTANCE_ROOT: root });
}
afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true }); root = null; });

const lamp = { id: 'desk-lamp', label: 'Desk lamp', room: 'Office', kind: 'light', entity: 'light.desk_lamp', aliases: ['lamp'], control: 'direct' };
const led = { id: 'bench-led', label: 'Bench LED', room: 'Workshop', kind: 'switch', entity: 'switch.bench_led', control: 'direct' };
const thermometer = { id: 'bench-temperature', label: 'Bench temperature', room: 'Workshop', kind: 'sensor', entity: 'sensor.bench_temperature', control: 'direct' };

// A stand-in Home Assistant: states by entity, and the service calls it received.
function homeAssistant(states, { apply = true, post } = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ path: url.pathname, method: options.method, token: options.headers.Authorization, body: options.body && JSON.parse(options.body) });
    if (options.method === 'POST') {
      if (post) return post();
      const { entity_id: entity } = JSON.parse(options.body);
      if (apply) states[entity] = { ...states[entity], state: url.pathname.endsWith('turn_on') ? 'on' : 'off' };
      return { ok: true, json: async () => [] };
    }
    const entity = url.pathname.replace('/api/states/', '');
    return states[entity] ? { ok: true, json: async () => ({ entity_id: entity, last_reported: reported, attributes: {}, ...states[entity] }) }
      : { ok: false, json: async () => ({}) };
  };
  return { fetchImpl, calls };
}

test('only well-formed listed devices load, and sensors or plug switches never accept commands', () => {
  const config = instance([lamp, thermometer,
    { ...led, id: 'plug-switch', entity: 'switch.metered_plug' },
    { ...led, id: 'Bad Id' }, { ...led, id: 'wrong-domain', entity: 'lock.front_door' },
    { ...led, id: 'duplicate-entity', entity: 'light.desk_lamp', kind: 'light' }, { ...led, id: 'no-room', room: '' }],
  { extra: { plug: { label: 'Plug', switchEntity: 'switch.metered_plug', powerEntity: 'sensor.metered_plug_power' } } });
  expect(list({ config }).devices).toEqual([
    { id: 'desk-lamp', label: 'Desk lamp', room: 'Office', kind: 'light', aliases: ['lamp'], controllable: true },
    { id: 'bench-temperature', label: 'Bench temperature', room: 'Workshop', kind: 'sensor', aliases: [], controllable: false },
    { id: 'plug-switch', label: 'Bench LED', room: 'Workshop', kind: 'switch', aliases: [], controllable: false }]);
  expect(list({ config: null })).toEqual({ source: 'home-assistant', status: 'not_configured', devices: [] });
});

test('a read returns dated states for one device, one room or all, with the read token only', async () => {
  const config = instance([lamp, led, thermometer]);
  const { fetchImpl, calls } = homeAssistant({
    'light.desk_lamp': { state: 'on', attributes: { brightness: 128 } },
    'switch.bench_led': { state: 'unavailable' },
    'sensor.bench_temperature': { state: '21.5', attributes: { unit_of_measurement: '°C', friendly_name: 'private' } } });

  const one = await read({ device: 'desk-lamp', config, fetchImpl, now });
  expect(one).toMatchObject({ status: 'available', checkedAt: '2026-10-12T12:35:00.000Z' });
  expect(one.devices[0].state).toEqual({ value: 'on', reportedAt: reported, brightnessPercent: 50 });

  const room = await read({ room: 'workshop', config, fetchImpl, now });
  expect(room.status).toBe('partial');
  expect(room.devices.map(row => [row.id, row.state])).toEqual([
    ['bench-led', null], ['bench-temperature', { value: '21.5', reportedAt: reported, unit: '°C' }]]);

  expect((await read({ config, fetchImpl, now })).devices).toHaveLength(3);
  expect((await read({ device: 'front-door', config, fetchImpl, now })).status).toBe('unknown_device');
  expect(calls.every(call => call.method === 'GET' && call.token === 'Bearer read-token')).toBe(true);
});

test('a command reaches only a listed controllable device and is confirmed by a fresh read', async () => {
  const config = instance([lamp, led, thermometer]);
  const states = { 'light.desk_lamp': { state: 'off' }, 'switch.bench_led': { state: 'on' }, 'sensor.bench_temperature': { state: '21.5' } };
  const { fetchImpl, calls } = homeAssistant(states);

  const on = await command({ device: 'desk-lamp', command: 'on', brightness: 40, config, fetchImpl, now });
  expect(on).toMatchObject({ status: 'confirmed', requested: 'on', device: { id: 'desk-lamp' }, state: { value: 'on' } });
  expect(calls[0]).toEqual({ path: '/api/services/light/turn_on', method: 'POST', token: 'Bearer command-token',
    body: { entity_id: 'light.desk_lamp', brightness_pct: 40 } });
  expect((await command({ device: 'bench-led', command: 'off', config, fetchImpl, now })).status).toBe('confirmed');
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(2);

  for (const [input, status] of [[{ device: 'bench-temperature', command: 'on' }, 'not_controllable'],
    [{ device: 'front-door', command: 'on' }, 'unknown_device'],
    [{ device: 'bench-led', command: 'on', brightness: 40 }, 'unsupported_option'],
    [{ device: 'desk-lamp', command: 'off', brightness: 40 }, 'unsupported_option']]) {
    expect((await command({ ...input, config, fetchImpl, now })).status).toBe(status);
  }
  expect(calls.filter(call => call.method === 'POST')).toHaveLength(2);
});

test('a command never claims success without the matching state', async () => {
  const config = instance([lamp]);
  const wait = async () => {};
  const silent = homeAssistant({ 'light.desk_lamp': { state: 'off' } }, { apply: false });
  expect(await command({ device: 'desk-lamp', command: 'on', config, fetchImpl: silent.fetchImpl, now, wait }))
    .toMatchObject({ status: 'unconfirmed', state: { value: 'off' } });

  const refused = homeAssistant({ 'light.desk_lamp': { state: 'off' } }, { post: () => ({ ok: false }) });
  expect((await command({ device: 'desk-lamp', command: 'on', config, fetchImpl: refused.fetchImpl, now, wait })).status).toBe('refused');
  expect(refused.calls.filter(call => call.method === 'GET')).toHaveLength(1);

  const lost = homeAssistant({ 'light.desk_lamp': { state: 'off' } }, { post: () => { throw new Error('timeout'); } });
  expect((await command({ device: 'desk-lamp', command: 'on', config, fetchImpl: lost.fetchImpl, now, wait })).status).toBe('uncertain');

  const reached = homeAssistant({ 'light.desk_lamp': { state: 'on' } }, { post: () => { throw new Error('timeout'); } });
  expect((await command({ device: 'desk-lamp', command: 'on', config, fetchImpl: reached.fetchImpl, now, wait })).status).toBe('confirmed');
});

test('without the separate command token nothing is sent', async () => {
  const config = instance([lamp], { commandToken: false });
  const { fetchImpl, calls } = homeAssistant({ 'light.desk_lamp': { state: 'off' } });
  expect((await command({ device: 'desk-lamp', command: 'on', config, fetchImpl, now })).status).toBe('command_credentials_unavailable');
  expect(calls).toHaveLength(0);
  expect((await read({ device: 'desk-lamp', config, fetchImpl, now })).status).toBe('available');
});
