'use strict';

/**
 * Read-only processor, memory and uptime readings for one GPU host, taken by
 * the gpu-agent beside nvidia-smi so a machine busy on its processor shows it.
 *
 * - Linux: one fixed `cat` of /proc files. Processor use is the busy share of
 *   /proc/stat between two cycles, so the first cycle after a start reports it
 *   as null; the load averages are there from the first cycle.
 * - Windows (a host whose `ollamaService` is "windows"): one fixed PowerShell
 *   query sent as -EncodedCommand, which cmd.exe and PowerShell both pass
 *   unchanged. Windows has no load average or swap figure here.
 *
 * A failed reading never affects the GPU sample: it is reported as
 * `{ ok: false, error }` in the host result.
 */

const LINUX_FILES = ['/proc/stat', '/proc/meminfo', '/proc/loadavg', '/proc/uptime'];
const WINDOWS_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
  '$o = Get-CimInstance Win32_OperatingSystem',
  '$c = (Get-CimInstance Win32_Processor | Measure-Object -Property LoadPercentage -Average).Average',
  "'cpu ' + $c",
  "'cores ' + [Environment]::ProcessorCount",
  "'memTotalKiB ' + $o.TotalVisibleMemorySize",
  "'memFreeKiB ' + $o.FreePhysicalMemory",
  "'uptimeSec ' + [int]((Get-Date) - $o.LastBootUpTime).TotalSeconds"
].join('; ');
const WINDOWS_ARGS = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(WINDOWS_SCRIPT, 'utf16le').toString('base64')];

function finite(value) {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const mib = kib => (kib == null ? null : Math.round(kib / 1024));
const round1 = value => (value == null ? null : Math.round(value * 10) / 10);

/** Busy and total jiffies from the aggregate `cpu` line of /proc/stat. */
function cpuCounters(fields) {
  const [user, nice, system, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = fields;
  if (![user, nice, system, idle].every(Number.isFinite)) return null;
  const total = user + nice + system + idle + iowait + irq + softirq + steal;
  return { busy: total - idle - iowait, total };
}

/** Busy share of the processor between two counter readings, or null. */
function cpuPercent(previous, next) {
  if (!previous || !next) return null;
  const total = next.total - previous.total;
  const busy = next.busy - previous.busy;
  if (!(total > 0) || busy < 0) return null;
  return round1(Math.min(100, (busy / total) * 100));
}

function parseLinux(stdout) {
  let counters = null;
  let cores = 0;
  let load = null;
  let uptimeSec = null;
  const memory = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const text = line.trim();
    let match;
    if ((match = /^cpu\s+(.+)$/.exec(text))) counters = cpuCounters(match[1].split(/\s+/).map(Number));
    else if (/^cpu\d+\s/.test(text)) cores += 1;
    else if ((match = /^(MemTotal|MemAvailable|SwapTotal|SwapFree):\s+(\d+)\s*kB$/.exec(text))) memory[match[1]] = Number(match[2]);
    else if ((match = /^(\d+\.\d+)\s+(\d+\.\d+)\s+(\d+\.\d+)\s+\d+\/\d+\s+\d+$/.exec(text))) load = match.slice(1, 4).map(Number);
    else if ((match = /^(\d+(?:\.\d+)?)\s+\d+(?:\.\d+)?$/.exec(text))) uptimeSec = Math.round(Number(match[1]));
  }
  if (!counters || !memory.MemTotal) throw new Error('unexpected /proc output');
  const swapUsed = memory.SwapTotal != null && memory.SwapFree != null ? memory.SwapTotal - memory.SwapFree : null;
  return {
    os: 'linux',
    counters,
    cores: cores || null,
    load1: load ? load[0] : null,
    load5: load ? load[1] : null,
    load15: load ? load[2] : null,
    memoryTotalMiB: mib(memory.MemTotal),
    memoryAvailableMiB: mib(memory.MemAvailable ?? null),
    swapTotalMiB: mib(memory.SwapTotal ?? null),
    swapUsedMiB: mib(swapUsed),
    uptimeSec
  };
}

function parseWindows(stdout) {
  const values = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const match = /^(cpu|cores|memTotalKiB|memFreeKiB|uptimeSec)\s+(\S*)$/.exec(line.trim());
    // A decimal may use the host's culture separator (37,5).
    if (match) values[match[1]] = finite(match[2].replace(',', '.'));
  }
  if (!values.memTotalKiB) throw new Error('unexpected PowerShell output');
  return {
    os: 'windows',
    cpuPct: values.cpu == null ? null : round1(Math.min(100, values.cpu)),
    cores: values.cores,
    load1: null,
    load5: null,
    load15: null,
    memoryTotalMiB: mib(values.memTotalKiB),
    memoryAvailableMiB: mib(values.memFreeKiB),
    swapTotalMiB: null,
    swapUsedMiB: null,
    uptimeSec: values.uptimeSec == null ? null : Math.round(values.uptimeSec)
  };
}

/**
 * The executable and arguments that read one host's system figures. Remote
 * hosts receive one fixed command through `sshCommand(host, settings, text)`.
 */
function systemCommand(host, settings, sshCommand) {
  const windows = host.ollamaService === 'windows';
  if (host.local) return windows ? { file: 'powershell', args: [...WINDOWS_ARGS] } : { file: 'cat', args: [...LINUX_FILES] };
  return sshCommand(host, settings, windows ? ['powershell', ...WINDOWS_ARGS].join(' ') : ['cat', ...LINUX_FILES].join(' '));
}

/**
 * Turn one command output into the stored reading. `cpuState` keeps each
 * Linux host's last /proc/stat counters between cycles.
 */
function systemReading(host, stdout, cpuState = new Map()) {
  if (host.ollamaService === 'windows') return { ok: true, ...parseWindows(stdout) };
  const { counters, ...reading } = parseLinux(stdout);
  const cpuPct = cpuPercent(cpuState.get(host.id), counters);
  cpuState.set(host.id, counters);
  return { ok: true, ...reading, cpuPct };
}

module.exports = {
  LINUX_FILES,
  WINDOWS_SCRIPT,
  cpuCounters,
  cpuPercent,
  parseLinux,
  parseWindows,
  systemCommand,
  systemReading
};
