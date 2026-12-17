'use strict';

const mockGetGeneralistLeaderboard = jest.fn();
const mockGetDashboard = jest.fn();
jest.mock('../../src/services/benchmark', () => ({
  getGeneralistLeaderboard: (...args) => mockGetGeneralistLeaderboard(...args),
  getDashboard: (...args) => mockGetDashboard(...args),
}));

const express = require('express');
const router = require('../../routes/benchmark/analytics');
const { startTestHttpHarness } = require('../helpers/testHttpServer');

describe('leaderboard cloud filter route', () => {
  let harness;

  beforeAll(async () => {
    const app = express();
    app.use('/api/benchmark', router);
    harness = await startTestHttpHarness(app);
  });

  afterAll(async () => harness?.close());

  beforeEach(() => {
    mockGetGeneralistLeaderboard.mockReset();
    mockGetGeneralistLeaderboard.mockResolvedValue({ leaderboard: [] });
    mockGetDashboard.mockReset();
    mockGetDashboard.mockResolvedValue({ overview: {}, model_stats: [] });
  });

  test('includes cloud targets by default', async () => {
    await harness.request.get('/api/benchmark/generalist-leaderboard').expect(200);
    expect(mockGetGeneralistLeaderboard).toHaveBeenCalledWith(expect.objectContaining({ includeCloud: true }));
    expect(mockGetGeneralistLeaderboard.mock.calls[0][0]).not.toHaveProperty('trustScope');
  });

  test('requests every series only when explicitly selected', async () => {
    await harness.request.get('/api/benchmark/generalist-leaderboard?series=all').expect(200);
    expect(mockGetGeneralistLeaderboard.mock.calls[0][0]).toMatchObject({ series: 'all', includeUnavailableModels: true });
    await harness.request.get('/api/benchmark/generalist-leaderboard').expect(200);
    expect(mockGetGeneralistLeaderboard.mock.calls[1][0]).not.toHaveProperty('series');
    await harness.request.get('/api/benchmark/generalist-leaderboard?series=all&includeUnavailableModels=false').expect(200);
    expect(mockGetGeneralistLeaderboard.mock.calls[2][0]).toMatchObject({ series: 'all', includeUnavailableModels: false });
  });

  test.each(['on', 'off', 'mixed', 'unknown'])('requests the %s reasoning ranking', async reasoningMode => {
    await harness.request.get('/api/benchmark/generalist-leaderboard').query({ series: 'all', reasoningMode }).expect(200);
    expect(mockGetGeneralistLeaderboard.mock.calls[0][0]).toMatchObject({
      series: 'all', includeUnavailableModels: true, reasoningMode
    });
  });

  test('passes includeCloud=false to server-side ranking and statistics', async () => {
    await harness.request.get('/api/benchmark/generalist-leaderboard?includeCloud=false').expect(200);
    expect(mockGetGeneralistLeaderboard).toHaveBeenCalledWith(expect.objectContaining({ includeCloud: false }));
    await harness.request.get('/api/benchmark/dashboard?includeCloud=false').expect(200);
    expect(mockGetDashboard).toHaveBeenCalledWith(expect.objectContaining({ includeCloud: false }));
  });
});

test('only the explicit generation ledger request opts out of current grades', () => {
  const { generalistLeaderboardOptions } = require('../../routes/benchmark/leaderboardOptions');
  expect(generalistLeaderboardOptions({ evidence: 'generations' }).evidence).toBe('generations');
  expect(generalistLeaderboardOptions({ evidence: 'other' })).not.toHaveProperty('evidence');
  expect(generalistLeaderboardOptions({})).not.toHaveProperty('evidence');
});
