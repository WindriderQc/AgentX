'use strict';

// The station's house (Nestor VR, V3D-F1): the instance's HouseX plan with the
// listed Home Assistant devices, the accepted personal actions, how many findings
// wait to be sorted, and today's own calendar. Observation only, and never any
// mail content. Each source fails alone: null means not read, never empty.
const { foldDeviceName } = require('../../src/services/homeAssistantPlug');

const ACTION_LIMIT = 60;
const EVENT_LIMIT = 40;
const SOURCE_MS = 3500;
// The calendar is read through Google: once every five minutes is enough for a day's ring.
const CALENDAR_MS = 5 * 60 * 1000;
const ORIGINS = { chat: 'Nestor', email: 'Courriel', manual: 'À la main' };
const text = (value, length) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, length) : null);
const number = new Intl.NumberFormat('fr-CA', { maximumFractionDigits: 1 });

/** A source that is late counts as not read; it may still finish and fill its own cache. */
function bounded(work, ms) {
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); });
  return Promise.race([Promise.resolve().then(work).catch(() => null), late]).finally(() => clearTimeout(timer));
}

/** The floor a room's name lies on or nearest to. The plan writes the name beside the room. */
function floorOf(layout, position) {
  const gap = (value, centre, size) => Math.max(0, Math.abs(value - centre) - size / 2);
  const away = box => Math.hypot(gap(position[0], box.position[0], box.size[0]), gap(position[2], box.position[2], box.size[2]));
  return layout.boxes.filter(box => box.layer === 1).sort((a, b) => away(a) - away(b))[0] || null;
}

function placeRooms(layout) {
  return layout.rooms.map(({ label, position }) => {
    const floor = floorOf(layout, position);
    const within = box => floor && Math.abs(box.position[0] - floor.position[0]) <= floor.size[0] / 2
      && Math.abs(box.position[2] - floor.position[2]) <= floor.size[2] / 2;
    const top = Math.max(position[1], ...layout.boxes.filter(within).map(box => box.position[1] + box.size[1]));
    return { id: foldDeviceName(label).replace(/ /g, '-') || label, label, floor,
      position: floor ? [floor.position[0], top + 0.2, floor.position[2]] : position };
  });
}

/** Where the plan pins a device, else in a row on its room's floor. A device of a room the plan lacks is left out. */
function placeDevices(devices, layout, rooms) {
  const pins = new Map(layout.pins.map(pin => [pin.id, pin.position]));
  const roomOf = device => rooms.find(room => foldDeviceName(room.label) === foldDeviceName(device.room))
    || (pins.has(device.id) && floorOf(layout, pins.get(device.id))
      ? rooms.find(room => room.floor === floorOf(layout, pins.get(device.id))) : null) || null;
  const rows = devices.map(device => ({ device, room: roomOf(device), pin: pins.get(device.id) || null }));
  return rows.flatMap(({ device, room, pin }) => {
    let position = pin;
    if (!position && room?.floor) {
      const { position: at, size } = room.floor;
      const mates = rows.filter(row => !row.pin && row.room === room);
      const turn = (mates.findIndex(row => row.device === device) + 1) / (mates.length + 1);
      position = [at[0] - size[0] / 2 + size[0] * turn, at[1] + size[1] + 0.35, at[2] + size[2] / 5];
    }
    if (!position) return [];
    const { id, label, kind, state, reading, reportedAt } = device;
    return [{ id, label, kind, state, reading, reportedAt, roomId: room?.id ?? null, position }];
  });
}

function deviceView({ id, label, room, kind, state }) {
  const measured = Number(state?.value);
  const sensor = kind === 'sensor';
  return { id, label: text(label, 60), room, kind, reportedAt: state?.reportedAt ?? null,
    state: sensor ? (state ? 'on' : 'unknown') : state?.value ?? 'unknown',
    reading: sensor && state ? text(`${Number.isFinite(measured) ? number.format(measured) : state.value} ${state.unit || ''}`, 40)
      : state?.brightnessPercent ? `${state.brightnessPercent} %` : null };
}

/** A plug says its switch once and its power often: either one is a sign of life. */
function plugView(id, plug) {
  const heard = plug.state ? [plug.state.reportedAt, plug.power?.reportedAt].filter(Boolean).sort().at(-1) : null;
  return { id, label: text(plug.label, 60), room: null, kind: 'switch', state: plug.state?.value ?? 'unknown',
    reading: plug.power ? `${number.format(plug.power.watts)} W` : null, reportedAt: heard ?? null };
}

/** The lane is Core's own judgement: an old or passed date is a question to ask again, not an emergency. */
const actionView = task => ({ id: task.id, title: text(task.title, 160), category: ORIGINS[task.origin] || 'Action',
  dueAt: task.dueAt, recheck: ['recheck', 'expired'].includes(task.lane), source: null });

function eventView(event, timeZone, zonedDayBounds) {
  const allDay = Boolean(event.start.date);
  const at = value => value.dateTime || zonedDayBounds(value.date, timeZone).start.toISOString();
  return { title: text(event.title, 160), allDay, startAt: at(event.start), endAt: at(event.end) };
}

function createHouseReader({ env = process.env, now = Date.now, sourceMs = SOURCE_MS,
  layout = () => require('../household/housex-layout').readHouseLayout(env),
  devices = () => {
    const homeAssistant = require('../../src/services/homeAssistantDevices');
    return homeAssistant.read({ config: homeAssistant.configuration(env) });
  },
  plugs = async () => {
    const { configuration, readPlug } = require('../../src/services/homeAssistantPlug');
    const config = configuration(env);
    if (!config) return [];
    const ids = [undefined, ...config.additionalPlugs.map(row => row.id)];
    return Promise.all(ids.map(async device => ({ id: device || 'default', ...await readPlug({ device, config }) })));
  },
  tasks = () => require('../../src/services/personalTaskService').listPersonalTasks({ scope: 'active', limit: ACTION_LIMIT }),
  calendar = input => require('../../src/services/personalCalendarService').operate(input)
} = {}) {
  let agenda = null; // { day, at, events }
  let reading = null;

  async function today() {
    const { calendarWindow, calendarSnapshot } = require('../../src/services/calendarPresentation');
    const { zonedDayBounds } = require('../../src/services/planningDateService');
    const start = calendarWindow({}, { env, now }).start;
    if (agenda?.day === start && now() - agenda.at < CALENDAR_MS) return agenda.events;
    // One reading at a time, kept past our deadline: a slow Google answer serves the next request.
    reading ||= (async () => {
      const end = new Date(Date.parse(start) + 86400000).toISOString().slice(0, 10);
      const window = calendarWindow({ start, end }, { env, now });
      const result = await calendar({ action: 'list', calendarId: 'primary', timeMin: window.timeMin, timeMax: window.timeMax, limit: 50 });
      const snapshot = calendarSnapshot({ window, result }, now());
      if (!snapshot) throw new Error('Unexpected calendar answer');
      const events = snapshot.events.filter(event => event.status !== 'cancelled').slice(0, EVENT_LIMIT)
        .map(event => eventView(event, window.timeZone, zonedDayBounds));
      agenda = { day: start, at: now(), events };
      return events;
    })().finally(() => { reading = null; });
    return reading;
  }

  return async function readHouse() {
    const plan = layout();
    if (!plan) throw new Error('No house plan');
    const [listed, metered, personal, day] = await Promise.all([
      bounded(devices, sourceMs), bounded(plugs, sourceMs), bounded(tasks, sourceMs), bounded(today, sourceMs)
    ]);
    const rooms = placeRooms(plan);
    const placed = placeDevices([...(metered || []).map(plug => plugView(plug.id, plug)),
      ...(listed?.devices || []).map(deviceView)], plan, rooms);
    return { observedAt: new Date(now()).toISOString(), approximate: plan.approximate,
      boxes: plan.boxes.map(({ position, size, color }) => ({ position, size, color })),
      rooms: rooms.map(({ id, label, position }) => ({ id, label, position })), devices: placed,
      actions: personal ? personal.tasks.map(actionView) : null, moreActions: personal?.hasMore === true,
      mailbox: personal ? personal.reviewCount : null, day };
  };
}

module.exports = { createHouseReader };
