'use strict';

const express = require('express');
const request = require('supertest');
const { createHouseReader } = require('../../surfaces/work-cockpit/house');
const { registerWorkCockpit } = require('../../surfaces/work-cockpit/routes');

const env = { PLANNING_TIME_ZONE: 'America/Toronto' };
const NOW = Date.parse('2026-12-25T17:00:00Z');
const plan = { approximate: true,
  boxes: [
    { position: [-3, -0.2, 0], size: [6, 0.2, 6], color: '#222222', layer: 0 },
    { position: [-3, 0, 0], size: [6, 0.1, 6], color: '#333333', layer: 1 },
    { position: [3, 0, 0], size: [6, 0.1, 6], color: '#444444', layer: 1 },
    { position: [-3, 0, -3], size: [6, 1.8, 0.2], color: '#555555', layer: 2 },
  ],
  rooms: [{ label: 'ATELIER', position: [-3, -0.2, 3.7] }, { label: 'GARAGE', position: [3, -0.2, 3.7] }],
  pins: [{ id: 'default', position: [-4, 1, -2.8] }, { id: 'garage-camera', position: [5, 1.5, -2.8] }] };
const task = extra => ({ id: '0001', title: 'Private title', origin: 'email', dueAt: null, lane: 'inbox', note: 'excluded note', sourceUrl: 'https://excluded.example', ...extra });
const event = (id, start, end, extra = {}) => ({ id, summary: id, start, end, status: 'confirmed', description: 'excluded description', ...extra });
const answer = events => ({ authority: 'google.calendar', calendarId: 'primary', events });
const sources = extra => ({ env, now: () => NOW, layout: () => plan,
  devices: async () => ({ devices: [
    { id: 'led', label: 'LED', room: 'Atelier', kind: 'switch', state: { value: 'off', reportedAt: '2026-12-25T16:59:00.000Z' } },
    { id: 'heat', label: 'Heat', room: 'atelier', kind: 'sensor', state: { value: '20.46', unit: '°C', reportedAt: '2026-12-25T16:59:00.000Z' } },
    { id: 'mute', label: 'Mute', room: 'Garage', kind: 'light', state: null },
    { id: 'attic', label: 'Attic', room: 'Grenier', kind: 'light', state: null },
  ] }),
  plugs: async () => [{ id: 'default', label: 'Plug', state: { value: 'on', reportedAt: '2026-12-18T16:58:00.000Z' }, power: { watts: 41.27, reportedAt: '2026-12-25T16:58:00.000Z' } }],
  tasks: async () => ({ tasks: [task(), task({ id: '0002', origin: 'chat', lane: 'recheck', dueAt: '2026-10-01T04:00:00.000Z' })], reviewCount: 228, hasMore: false }),
  calendar: async () => answer([event('Lunch', { dateTime: '2026-12-25T12:00:00-05:00' }, { dateTime: '2026-12-25T13:00:00-05:00' }),
    event('Christmas', { date: '2026-12-25' }, { date: '2026-12-26' }), event('Off', { date: '2026-12-25' }, { date: '2026-12-26' }, { status: 'cancelled' })]),
  ...extra });

test('the house composes the plan, its devices, the accepted actions, one mailbox number and today', async () => {
  const house = await createHouseReader(sources())();
  expect(house.observedAt).toBe(new Date(NOW).toISOString());
  expect(house.boxes).toHaveLength(4);
  // A name written beside the plan comes over its own room, above what stands there.
  expect(house.rooms).toEqual([{ id: 'atelier', label: 'ATELIER', position: [-3, 2, 0] }, { id: 'garage', label: 'GARAGE', position: [3, expect.closeTo(0.3), 0] }]);
  const device = id => house.devices.find(row => row.id === id);
  expect(device('default')).toMatchObject({ kind: 'switch', state: 'on', reading: '41,3 W', reportedAt: '2026-12-25T16:58:00.000Z', roomId: 'atelier', position: [-4, 1, -2.8] });
  expect(device('heat')).toMatchObject({ kind: 'sensor', state: 'on', reading: '20,5 °C', roomId: 'atelier' });
  expect(device('mute')).toMatchObject({ state: 'unknown', reportedAt: null, roomId: 'garage' });
  expect(device('attic')).toBeUndefined(); // The plan has no such room: no place is invented.
  // Unpinned devices stand apart, inside their own room.
  expect(device('led').position[0]).toBeCloseTo(-4);
  expect(device('heat').position[0]).toBeCloseTo(-2);
  expect(house.actions).toEqual([{ id: '0001', title: 'Private title', category: 'Courriel', dueAt: null, recheck: false, source: null },
    { id: '0002', title: 'Private title', category: 'Nestor', dueAt: '2026-10-01T04:00:00.000Z', recheck: true, source: null }]);
  expect(house.mailbox).toBe(228);
  expect(house.day).toEqual([{ title: 'Lunch', allDay: false, startAt: '2026-12-25T17:00:00.000Z', endAt: '2026-12-25T18:00:00.000Z' },
    { title: 'Christmas', allDay: true, startAt: '2026-12-25T05:00:00.000Z', endAt: '2026-12-26T05:00:00.000Z' }]);
  expect(JSON.stringify(house)).not.toContain('excluded');
});

test('a source that fails or is late is null, and the others stay', async () => {
  const down = async () => { throw new Error('down'); };
  const house = await createHouseReader(sources({ devices: down, plugs: () => new Promise(() => {}), tasks: down, calendar: down, sourceMs: 20 }))();
  expect(house).toMatchObject({ devices: [], actions: null, mailbox: null, day: null });
  expect(house.boxes).toHaveLength(4);
  await expect(createHouseReader(sources({ layout: () => null }))()).rejects.toThrow('No house plan');
});

test('the calendar is asked once in five minutes, a slow answer serves the next reading, and a new day asks again', async () => {
  let now = NOW, answerNow, asked = 0;
  const read = createHouseReader(sources({ now: () => now, sourceMs: 20,
    calendar: () => { asked += 1; return new Promise(resolve => { answerNow = () => resolve(answer([])); }); } }));
  expect((await read()).day).toBeNull();
  expect((await read()).day).toBeNull();
  expect(asked).toBe(1);
  answerNow();
  await new Promise(resolve => setImmediate(resolve));
  expect((await read()).day).toEqual([]);
  now += 4 * 60 * 1000;
  expect((await read()).day).toEqual([]);
  expect(asked).toBe(1);
  now += 12 * 3600 * 1000;
  expect((await read()).day).toBeNull(); // Yesterday's events are not today's.
  expect(asked).toBe(2);
});

test('the route keeps the cockpit boundary and stays out of the combined answer', async () => {
  let pinned = false, reads = 0;
  const app = express();
  app.use((req, res, next) => { res.locals.familyDevicePinned = pinned; next(); });
  app.use('/owner/work', registerWorkCockpit({ express, scope: {}, readPipeline: async () => ({}), readTeam: async () => ({ readOnly: true, agents: [] }),
    readHouse: async () => { reads += 1; return { boxes: ['house-only'] }; } }));
  const answer = await request(app).get('/owner/work/data/house');
  expect(answer.status).toBe(200);
  expect(answer.headers['cache-control']).toBe('private, no-store');
  expect(answer.body).toMatchObject({ state: 'read', boxes: ['house-only'] });
  expect((await request(app).get('/owner/work/data')).text).not.toContain('house-only');
  pinned = true;
  expect((await request(app).get('/owner/work/data/house')).status).toBe(403);
  expect(reads).toBe(1);
});
