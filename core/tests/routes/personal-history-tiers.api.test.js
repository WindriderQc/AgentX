'use strict';

const express = require('express');
const request = require('supertest');
const Entry = require('../../models/PersonalHistoryEntry');
const { registerSecretaryHistoryRoutes } = require('../../surfaces/household/secretary-history');

const app = express();
app.use(express.json());
const router = express.Router();
registerSecretaryHistoryRoutes({ router,
  envelope: (res, data) => res.json({ status: 'success', data }),
  fail: (res, status, message, code) => res.status(status).json({ status: 'error', code, message }) });
app.use('/api/secretary', router);

let serial = 0;
const fact = ({ thread = 'threadA', ...extra } = {}) => {
  serial += 1;
  const n = String(serial).padStart(2, '0');
  return { key: `k${n}`, kind: 'fact', text: `Synthetic fact ${n}`, contentHash: String(100 - serial).padStart(64, '0'),
    sourceDate: new Date(Date.UTC(2020, 0, serial)), reviewState: 'candidate',
    source: { system: 'gmail', messageId: `message${n}`, threadId: thread, sourceSha256: 'a'.repeat(64), findingId: n.repeat(32) },
    ...extra };
};
const related = [{ system: 'gmail', messageId: 'messageZ', threadId: 'threadZ', sourceSha256: 'b'.repeat(64), findingId: 'c'.repeat(64) }];

describe('historical review tiers', () => {
  beforeAll(async () => { await Entry.createCollection(); await Entry.createIndexes(); });
  beforeEach(async () => {
    await Entry.deleteMany({});
    serial = 0;
    await Entry.insertMany([
      fact({ people: ['Person A'], eventDate: '2020-01-02', eventDatePrecision: 'day', thread: 'threadB' }),
      fact({ people: ['Person B'], eventDate: '2020-01-03', eventDatePrecision: 'day' }),
      fact({ people: ['Person A'] }),
      fact({ relatedSources: related }),
      fact({ eventDate: '2020-01', eventDatePrecision: 'month' }),
      fact({}),
      fact({ reviewState: 'retained' }),
      fact({ reviewState: 'retained', souvenirNoteId: 'a'.repeat(24) }),
      fact({ kind: 'action' }),
      fact({ reviewState: 'dismissed' })
    ]);
  });

  test('counts every tier without overlap between rich, partial and poor', async () => {
    const { tiers } = (await request(app).get('/api/secretary/history/tiers').expect(200)).body.data;
    expect(tiers).toEqual({ 'auto-retained': 1, rich: 2, partial: 2, poor: 2, followups: 1 });
  });

  test('lists a tier regardless of the state and kind filters', async () => {
    const poor = (await request(app).get('/api/secretary/history?tier=poor&state=retained&kind=action').expect(200)).body.data;
    expect(poor.total).toBe(2);
    expect(poor.entries.every(entry => !entry.people.length && entry.eventDatePrecision !== 'day')).toBe(true);
    const retained = (await request(app).get('/api/secretary/history?tier=auto-retained').expect(200)).body.data;
    expect(retained.entries.map(entry => entry.souvenirNoteId)).toEqual(['']);
  });

  test('orders a tier by exchange, by person or as a stable sample', async () => {
    const byThread = (await request(app).get('/api/secretary/history?tier=rich&group=thread').expect(200)).body.data;
    expect(byThread.ordering).toBe('grouped-by-thread');
    expect(byThread.entries.map(entry => entry.text)).toEqual(['Synthetic fact 02', 'Synthetic fact 01']);
    const byPerson = (await request(app).get('/api/secretary/history?tier=rich&group=person').expect(200)).body.data;
    expect(byPerson.entries.map(entry => entry.people[0])).toEqual(['Person A', 'Person B']);
    const sample = (await request(app).get('/api/secretary/history?tier=poor&group=sample').expect(200)).body.data;
    expect(sample.entries.map(entry => entry.text)).toEqual(['Synthetic fact 06', 'Synthetic fact 05']);
  });

  test('refuses an unknown tier or grouping', async () => {
    await request(app).get('/api/secretary/history?tier=everything').expect(400);
    await request(app).get('/api/secretary/history?tier=rich&group=random').expect(400);
  });
});
