'use strict';

const request = require('supertest');

// The shared guard has its own network tests. Here the service uses the
// suite's disposable Mongo URI and binds to an ephemeral loopback port.
jest.mock('../../../shared/isolatedBoot', () => ({ isolatedBoot: () => true }));
jest.mock('../../utils/backgroundJobs', () => ({ backgroundJobsEnabled: () => true }));

test('Data serves restored records without stale repairs, collectors or scheduled work', async () => {
  process.env.PORT = '0';
  process.env.HOST = '127.0.0.1';
  const workers = [
    [require('../../controllers/storageController'), 'cleanupStaleScans'],
    [require('../../services/janitorRunner'), 'sweepStaleRuns'],
    [require('../../services/iot'), 'start'],
    [require('../../services/mqttMonitor'), 'init'],
    [require('../../services/activityWatch'), 'start'],
    [require('../../services/liveData'), 'init'],
    [require('../../services/janitorScheduler'), 'init']
  ].map(([service, method]) => jest.spyOn(service, method).mockImplementation(() => {}));
  const runtime = require('../../server');
  try {
    const server = await runtime.start();
    await request(server).get('/health').expect(200);
    await request(server).get('/api/v1/storage/summary').expect(200);
    for (const worker of workers) expect(worker).not.toHaveBeenCalled();
  } finally {
    await runtime.shutdown();
    jest.restoreAllMocks();
  }
}, 30_000);
