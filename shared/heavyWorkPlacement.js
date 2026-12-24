'use strict';

/**
 * Where heavy work fits in time (#878). Shared by Core, which places queue
 * requests, and Benchmark, which previews a lane campaign before recording it.
 *
 * Default to whole-machine placement. Core may supply a capacity decision
 * for a specific pair. Physical aliases always conflict. Planner simulations
 * without current capacity data retain the whole-machine default.
 */

const BUSY_STATES = ['reserved', 'dispatching', 'running', 'uncertain'];
const MINUTE = 60000;
const DEFAULT_NIGHT = '23:00-06:00';

function machineOf(hostUrl) {
  try { return new URL(hostUrl).hostname.toLowerCase(); } catch { return String(hostUrl || '').toLowerCase(); }
}

const machinesOf = job => [...new Set((job.hosts || [job.hostUrl]).filter(Boolean).map(machineOf))];

function sharesMachine(target, job, machines = machinesOf(target)) {
  return machinesOf(job).some(machine => machines.includes(machine));
}

/** Estimated completion never releases an active request. Only reserved work
 * occupies a finite interval. Callers omit their own topology bracket. */
function availability(target, jobs, permits = () => false) {
  const machines = machinesOf(target);
  const blockedBy = [], taken = [];
  for (const job of jobs) {
    if (!BUSY_STATES.includes(job.state) || (target.id && target.id === job.id)) continue;
    const sameResource = (job.resourceIds || []).some(id => target.resourceIds?.includes(id));
    if (!sameResource && (!sharesMachine(target, job, machines) || permits(job))) continue;
    const { id, title, state, reservation } = job;
    const entry = { id, title, state, reservation };
    const start = Date.parse(reservation?.start), end = Date.parse(reservation?.end);
    if (state !== 'reserved' || !(start < end)) blockedBy.push(entry);
    else taken.push({ start, end, job: entry });
  }
  return { machine: machines.join(', '), blockedBy, taken };
}

/** First start at or after `from` that overlaps none of `taken`. */
function firstFree(from, minutes, taken) {
  let start = from;
  for (const slot of [...taken].sort((a, b) => a.start - b.start)) {
    if (slot.start >= start + minutes * MINUTE) break;
    start = Math.max(start, slot.end);
  }
  return start;
}

/** Wall-clock parts of an instant in a time zone. */
function zoned(ms, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).map(part => [part.type, Number(part.value)]));
  return parts;
}
/** The instant of a wall-clock time in a time zone (DST-safe). */
function instantOf(year, month, day, hour, minute, timeZone) {
  let guess = Date.UTC(year, month - 1, day, hour, minute);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const p = zoned(guess, timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += Date.UTC(year, month - 1, day, hour, minute) - shown;
  }
  return guess;
}
function parseWindow(spec = DEFAULT_NIGHT) {
  const match = String(spec || DEFAULT_NIGHT).trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return parseWindow(DEFAULT_NIGHT);
  const [sh, sm, eh, em] = match.slice(1).map(Number);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return parseWindow(DEFAULT_NIGHT);
  return { start: sh * 60 + sm, end: eh * 60 + em };
}

/**
 * The current or next night window: { start, end } in ms. When `now` falls
 * inside tonight's window, it starts now.
 */
function nightWindow(now = Date.now(), { timeZone = 'UTC', spec = DEFAULT_NIGHT } = {}) {
  const window = parseWindow(spec);
  const p = zoned(now, timeZone);
  const overnight = window.end <= window.start;
  const at = (dayOffset, minutes) => {
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day + dayOffset));
    return instantOf(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate(), Math.floor(minutes / 60), minutes % 60, timeZone);
  };
  for (const offset of [-1, 0, 1]) {
    const start = at(offset, window.start);
    const end = at(offset + (overnight ? 1 : 0), window.end);
    if (end > now && start < end) return { start: Math.max(start, now), end };
  }
  return { start: at(1, window.start), end: at(overnight ? 2 : 1, window.end) };
}

/**
 * Place each target ({ hostUrl, ... }) in order inside [windowStart,
 * windowEnd). `fits` is false when the slot would end after the window.
 */
function planSlots(targets, { windowStart, windowEnd, minutes, jobs = [], exceptIds = [], now = Date.now() }) {
  const booked = jobs.filter(job => !exceptIds.includes(job.id));
  const from = Math.max(windowStart, now);
  return targets.map(target => {
    const length = Number(target.minutes) > 0 ? Number(target.minutes) : minutes;
    const { machine, blockedBy, taken } = availability(target, booked);
    if (blockedBy.length) return { ...target, machine, start: null, end: null, fits: false, blockedBy };
    const start = firstFree(from, length, taken);
    const end = start + length * MINUTE;
    const reservation = { start: new Date(start).toISOString(), end: new Date(end).toISOString() };
    booked.push({ ...target, state: 'reserved', reservation });
    return { ...target, machine, ...reservation, fits: Number.isFinite(windowEnd) ? end <= windowEnd : true };
  });
}

/** Night campaign plan with a per-machine summary. */
function planNight(targets, { notBefore, startBefore, minutes, jobs = [], exceptIds = [], now = Date.now() }) {
  const windowStart = Math.max(Date.parse(notBefore), now);
  const windowEnd = Date.parse(startBefore);
  const slots = planSlots(targets, { windowStart, windowEnd, minutes, jobs, exceptIds, now });
  const machines = [...new Set(slots.map(slot => slot.machine))].map(machine => {
    const own = slots.filter(slot => slot.machine === machine);
    return { machine, lanes: own.length, minutes: own.length * minutes,
      lastEnd: own.reduce((last, slot) => (!last || slot.end > last ? slot.end : last), null), fits: own.every(slot => slot.fits) };
  });
  return { windowStart: new Date(windowStart).toISOString(), windowEnd: new Date(windowEnd).toISOString(),
    windowMinutes: Math.max(0, Math.round((windowEnd - windowStart) / MINUTE)), minutesPerLane: minutes,
    fits: slots.every(slot => slot.fits), slots, machines };
}

module.exports = { BUSY_STATES, DEFAULT_NIGHT, machineOf, sharesMachine, availability, firstFree, nightWindow, parseWindow, planSlots, planNight };
