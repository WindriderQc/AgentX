'use strict';

jest.mock('../../src/services/gpuTelemetryService', () => ({ readLatest: jest.fn() }));
const fs = require('node:fs');
const { readLatest } = require('../../src/services/gpuTelemetryService');
const { independentDeviceCapacity, localCapacity } = require('../../src/services/heavyWorkMachineCapacity');

afterEach(() => {
  jest.restoreAllMocks();
  readLatest.mockReset();
});

describe('machine capacity for independently mapped devices', () => {
  const now = Date.parse('2026-01-02T03:00:00Z');
  const ago = ms => new Date(now - ms).toISOString();
  const system = { ok: true, sampledAt: ago(500), cpuPct: 59.9, cores: 10, load1: 5.99,
    memoryAvailableMiB: 16384, memoryTotalMiB: 32768 };
  const host = { ollamaUrl: 'http://worker.test:11434', status: 'ok', freshness: 'fresh',
    ageMs: 500, staleAfterMs: 90000, lastSampleAt: ago(500), consecutiveFailures: 0,
    gpus: [{ utilizationPct: 98 }], system };
  const check = (...hosts) => {
    readLatest.mockResolvedValueOnce({ ok: true, hosts });
    return independentDeviceCapacity('WORKER.TEST');
  };

  beforeEach(() => { jest.spyOn(Date, 'now').mockReturnValue(now); });

  test('one matching machine with sufficient headroom, irrespective of collector port', async () => {
    expect(await check({ ...host, ollamaUrl: 'http://other.test:11434' }, host)).toBe(true);
    expect(await check({ ...host, ollamaUrl: 'http://worker.test:11435' })).toBe(true);
    expect(await check(host, { ...host, ollamaUrl: 'http://worker.test:11435' })).toBe(false);
    expect(await check({ ...host, ollamaUrl: 'http://worker.test.invalid' })).toBe(false);
  });

  test('failed reads never authorize concurrent work', async () => {
    readLatest.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce({ ok: false, hosts: [host] });
    expect(await independentDeviceCapacity('worker.test')).toBe(false);
    expect(await independentDeviceCapacity('worker.test')).toBe(false);
  });

  test.each([
    { status: 'error' }, { freshness: 'stale' }, { consecutiveFailures: 1 }, { lastError: 'failed' },
    { ageMs: -1 }, { staleAfterMs: null }, { staleAfterMs: 499 }, { lastSampleAt: ago(-1) },
    { lastSampleAt: ago(90001), staleAfterMs: 180000 }, { gpus: [] }, { gpus: [{ utilizationPct: null }] },
    { system: undefined }
  ])('rejects missing, stale or inconsistent host readings %j', async change => {
    expect(await check({ ...host, ...change })).toBe(false);
  });

  test.each([
    { ok: false }, { sampledAt: ago(90001) }, { sampledAt: ago(-1) }, { sampledAt: 'invalid' },
    { cpuPct: 60 }, { cpuPct: null }, { cpuPct: -1 }, { load1: 6 }, { load1: Infinity },
    { cores: 0 }, { cores: null }, { memoryAvailableMiB: 16383 }, { memoryTotalMiB: 8192 }
  ])('rejects busy or invalid system readings %j', async change => {
    expect(await check({ ...host, system: { ...system, ...change } })).toBe(false);
  });
});

describe('local headroom for an instance-authorized pair', () => {
  const limits = { minAvailableMiB: 1024, maxLoad1: 4, maxCpuPressure: 15, maxMemoryPressure: 2, maxIoPressure: 5 };
  const sample = 'some avg10=1.00 avg60=0.20 avg300=0.04 total=18000\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n';
  let readings;
  beforeEach(() => {
    readings = {
      '/proc/meminfo': 'MemTotal: 2097152 kB\nMemAvailable:    1048576 kB\n',
      '/proc/loadavg': '4.00 3.00 2.20 3/50 710\n',
      '/proc/pressure/cpu': sample, '/proc/pressure/memory': sample, '/proc/pressure/io': sample
    };
    jest.spyOn(fs, 'readFileSync').mockImplementation(file => {
      if (!(file in readings)) throw new Error('missing proc reading');
      return readings[file];
    });
  });

  test('honors configured limits and validates policy values', () => {
    expect(localCapacity(limits)).toBe(true);
    for (const change of [{ maxLoad1: 3.99 }, { minAvailableMiB: 1025 }, { minAvailableMiB: -1 },
      { maxCpuPressure: NaN }, { maxIoPressure: 101 }, { maxMemoryPressure: null }]) {
      expect(localCapacity({ ...limits, ...change })).toBe(false);
    }
  });

  test.each(['cpu', 'memory', 'io'])('rejects either overloaded %s interval, missing or malformed PSI', resource => {
    const path = '/proc/pressure/' + resource;
    for (const value of [sample.replace('1.00', '30.00'), sample.replace('0.20', '31.00'),
      sample.replace('some', 'full'), sample.replace('0.20', '-1.0'), sample + sample]) {
      readings[path] = value;
      expect(localCapacity(limits)).toBe(false);
    }
    delete readings[path];
    expect(localCapacity(limits)).toBe(false);
  });

  test.each(['meminfo', 'loadavg'])('missing or unreadable %s', file => {
    readings['/proc/' + file] = 'bad reading';
    expect(localCapacity(limits)).toBe(false);
    delete readings['/proc/' + file];
    expect(localCapacity(limits)).toBe(false);
  });
});
