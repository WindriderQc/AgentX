'use strict';

const express = require('express');
const request = require('supertest');
jest.mock('../../config/logger', () => ({ info: jest.fn(), error: jest.fn() }));
jest.mock('../../src/services/embeddingProfile', () => ({ getProfileService: jest.fn() }));
jest.mock('../../src/utils/fetchWithTimeout', () => jest.fn());
const { getProfileService } = require('../../src/services/embeddingProfile');
const outbound = require('../../src/utils/fetchWithTimeout');
const app = express();
app.use(require('../../routes/snapshots.routes'));
const read = jest.fn();

beforeEach(() => {
  jest.resetAllMocks();
  getProfileService.mockReturnValue({ read });
  read.mockResolvedValue({ active: { collection: 'current_build' } });
  outbound.mockResolvedValue({
    ok: true, json: async () => ({ result: { name: 'current.snapshot' } }),
    arrayBuffer: async () => Buffer.from('copy')
  });
});

test('snapshot operations use the serving collection even after an in-process switch', async () => {
  read.mockResolvedValueOnce({ active: { collection: 'first_build' } });
  await request(app).post('/snapshots').expect(200);
  await request(app).post('/snapshots').expect(200);
  await request(app).get('/snapshots').expect(200);
  await request(app).get('/snapshots/current.snapshot/download').expect(200);
  await request(app).delete('/snapshots/current.snapshot').set('X-AgentX-Confirm', 'DELETE current.snapshot').expect(200);
  expect(outbound.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    '/collections/first_build/snapshots', '/collections/current_build/snapshots',
    '/collections/current_build/snapshots', '/collections/current_build/snapshots/current.snapshot',
    '/collections/current_build/snapshots/current.snapshot'
  ]);
});

test('a rehearsal resolves the download and recovery URLs from one profile read', async () => {
  const previous = process.env.AGENTX_RESTORE_REHEARSAL_ENABLED;
  process.env.AGENTX_RESTORE_REHEARSAL_ENABLED = 'true';
  try {
    await request(app).post('/snapshots/current.snapshot/restore').set('X-AgentX-Confirm', 'RESTORE current.snapshot').expect(200);
    expect(read).toHaveBeenCalledTimes(1);
    const [url, options] = outbound.mock.calls[0];
    expect(url).toMatch(/\/collections\/current_build\/snapshots\/recover$/);
    expect(JSON.parse(options.body).location).toBe(url.replace(/recover$/, 'current.snapshot'));
  } finally {
    if (previous === undefined) delete process.env.AGENTX_RESTORE_REHEARSAL_ENABLED;
    else process.env.AGENTX_RESTORE_REHEARSAL_ENABLED = previous;
  }
});

test('failure to read the profile never backs up the seed collection by mistake', async () => {
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ active: {} });
  await request(app).post('/snapshots').expect(502);
  await request(app).get('/snapshots').expect(502);
  expect(outbound).not.toHaveBeenCalled();
});

test('retention is fenced to one collection and revision, even if the collection comes back', async () => {
  read.mockResolvedValue({ active: { collection: 'first_build' }, revision: 1 });
  const created = await request(app).post('/snapshots').expect(200);
  const scope = created.body.meta.snapshotProfile;
  expect(scope).toMatch(/^[a-f0-9]{64}$/);
  const list = await request(app).get('/snapshots').set('X-AgentX-Snapshot-Profile', scope).expect(200);
  expect(list.body.meta.snapshotProfile).toBe(scope);
  await request(app).get('/snapshots/current.snapshot/download').set('X-AgentX-Snapshot-Profile', scope).expect(200);
  for (const [collection, revision] of [['next_build', 1], ['first_build', 3]]) {
    read.mockResolvedValue({ active: { collection }, revision });
    await request(app).get('/snapshots').set('X-AgentX-Snapshot-Profile', scope).expect(409);
    await request(app).get('/snapshots/current.snapshot/download').set('X-AgentX-Snapshot-Profile', scope).expect(409);
    await request(app).delete('/snapshots/old.snapshot').set('X-AgentX-Confirm', 'DELETE old.snapshot')
      .set('X-AgentX-Snapshot-Profile', scope).expect(409);
  }
  expect(outbound).toHaveBeenCalledTimes(3);
  read.mockResolvedValue({ active: { collection: 'first_build' }, revision: 1 });
  await request(app).delete('/snapshots/old.snapshot').set('X-AgentX-Confirm', 'DELETE old.snapshot')
    .set('X-AgentX-Snapshot-Profile', scope).expect(200);
  expect(outbound).toHaveBeenCalledTimes(4);
});
