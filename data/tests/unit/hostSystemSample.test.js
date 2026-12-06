'use strict';

const {
  LINUX_FILES,
  WINDOWS_SCRIPT,
  cpuPercent,
  parseLinux,
  parseWindows,
  systemCommand,
  systemReading
} = require('../../../integrations/data-collectors/hostSystemSample');
const { loadHosts, readSettings, sampleSystem } = require('../../../integrations/data-collectors/gpu-agent');

const settings = { ...readSettings({}), hostTimeoutMs: 10_000 };

const proc = (user, system, idle, iowait) => [
  `cpu  ${user} 0 ${system} ${idle} ${iowait} 0 0 0 0 0`,
  'cpu0 500 0 250 4000 250 0 0 0 0 0',
  'cpu1 500 0 250 4000 250 0 0 0 0 0',
  'intr 12345 1 2 3',
  'ctxt 999',
  'btime 1700000000',
  'procs_running 3',
  'MemTotal:       65536000 kB',
  'MemFree:         1000000 kB',
  'MemAvailable:   32768000 kB',
  'SwapTotal:       8388608 kB',
  'SwapFree:        8126464 kB',
  '5.92 5.10 4.80 3/912 41234',
  '266400.12 4000000.55',
  ''
].join('\n');

const WINDOWS_OUTPUT = 'cpu 37\r\ncores 16\r\nmemTotalKiB 33554432\r\nmemFreeKiB 16777216\r\nuptimeSec 90061\r\n';

describe('host system readings', () => {
  test('parses /proc into memory, load, uptime and processor counters', () => {
    expect(parseLinux(proc(1000, 500, 8000, 500))).toEqual({
      os: 'linux',
      counters: { busy: 1500, total: 10000 },
      cores: 2,
      load1: 5.92,
      load5: 5.1,
      load15: 4.8,
      memoryTotalMiB: 64000,
      memoryAvailableMiB: 32000,
      swapTotalMiB: 8192,
      swapUsedMiB: 256,
      uptimeSec: 266400
    });
    expect(() => parseLinux('garbage\n')).toThrow('unexpected /proc output');
  });

  test('processor use is the busy share between two cycles, never a guess on the first', () => {
    const host = { id: 'gpu-a' };
    const cpuState = new Map();
    const first = systemReading(host, proc(1000, 500, 8000, 500), cpuState);
    expect(first).toMatchObject({ ok: true, os: 'linux', cpuPct: null, memoryAvailableMiB: 32000 });
    expect(first).not.toHaveProperty('counters');
    // +600 user +300 system +400 idle +100 iowait: 900 busy of 1400.
    expect(systemReading(host, proc(1600, 800, 8400, 600), cpuState).cpuPct).toBe(64.3);
    expect(cpuPercent({ busy: 10, total: 100 }, { busy: 10, total: 100 })).toBeNull();
    expect(cpuPercent(null, { busy: 10, total: 100 })).toBeNull();
  });

  test('parses the Windows query, including a culture decimal separator', () => {
    expect(parseWindows(WINDOWS_OUTPUT)).toEqual({
      os: 'windows', cpuPct: 37, cores: 16, load1: null, load5: null, load15: null,
      memoryTotalMiB: 32768, memoryAvailableMiB: 16384, swapTotalMiB: null, swapUsedMiB: null, uptimeSec: 90061
    });
    expect(parseWindows(WINDOWS_OUTPUT.replace('cpu 37', 'cpu 37,5')).cpuPct).toBe(37.5);
    expect(parseWindows(WINDOWS_OUTPUT.replace('cpu 37', 'cpu ')).cpuPct).toBeNull();
    expect(() => parseWindows('')).toThrow('unexpected PowerShell output');
  });

  test('reads with one fixed read-only command per host', () => {
    const [linux, windows, local] = loadHosts({ GPU_AGENT_HOSTS_JSON: JSON.stringify([
      { id: 'gpu-a', ssh: 'user@gpu-a.example', ollamaService: 'ollama.service' },
      { id: 'gpu-w', ssh: 'user@gpu-w.example', ollamaService: 'windows' },
      { id: 'core', local: true }
    ]) });
    const ssh = (host, _settings, text) => ({ file: 'ssh', args: ['--', host.ssh, text] });
    expect(systemCommand(linux, settings, ssh).args.at(-1)).toBe(`cat ${LINUX_FILES.join(' ')}`);
    const remoteWindows = systemCommand(windows, settings, ssh).args.at(-1).split(' ');
    expect(remoteWindows.slice(0, 4)).toEqual(['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand']);
    expect(Buffer.from(remoteWindows[4], 'base64').toString('utf16le')).toBe(WINDOWS_SCRIPT);
    expect(WINDOWS_SCRIPT).not.toMatch(/Set-|Remove-|Stop-|Invoke-/);
    expect(systemCommand(local, settings, ssh)).toEqual({ file: 'cat', args: LINUX_FILES });
  });

  test('a failed or unreadable host is a reading error, not a thrown exception', async () => {
    const [host] = loadHosts({ GPU_AGENT_HOSTS_JSON: '[{"id":"gpu-a","ssh":"user@gpu-a.example"}]' });
    const failing = jest.fn((file, args, options, callback) => setImmediate(() => callback(new Error('exit 255'), '', 'Permission denied (publickey).')));
    await expect(sampleSystem(host, settings, failing)).resolves.toMatchObject({ ok: false, error: 'Permission denied (publickey).' });
    const garbage = jest.fn((file, args, options, callback) => setImmediate(() => callback(null, 'nope', '')));
    await expect(sampleSystem(host, settings, garbage)).resolves.toMatchObject({ ok: false, error: 'unexpected /proc output' });
    const ok = jest.fn((file, args, options, callback) => setImmediate(() => callback(null, proc(1000, 500, 8000, 500), '')));
    const reading = await sampleSystem(host, settings, ok);
    expect(reading).toMatchObject({ ok: true, os: 'linux', cores: 2 });
    expect(Date.parse(reading.sampledAt)).not.toBeNaN();
  });
});
