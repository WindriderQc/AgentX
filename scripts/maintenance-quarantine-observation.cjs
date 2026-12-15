'use strict';

// Only opt-in native Windows listeners can attest an earlier OS restart here.
// No restart, model call or retry is performed. A TCP endpoint, successful
// /api/version, an empty /api/ps or a PID change alone is not a restart proof.
const { isIPv4 } = require('node:net');

const CONFIRMATION = 'OLLAMA_RUNTIME_RESTARTED_AND_PRIOR_REQUESTS_TERMINATED';
const MAX_SAMPLE_SKEW_MS = 15_000;
const MIN_BOOT_AFTER_UNKNOWN_MS = 60_000;
const CONFIRMABLE_PINS = new Map([
  ['pin-warm', 'core-startup-pin-warm'],
  ['pin-restore', 'core-pin-reconciler']
]);

function targetFor(host, targets) {
  const url = new URL(host);
  const ssh = Object.hasOwn(targets, host) ? targets[host]?.ssh : null;
  if (url.origin !== host || url.protocol !== 'http:' || !isIPv4(url.hostname) || !url.port
    || typeof ssh !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(ssh)) {
    throw new Error('No exact Windows listener observation is configured for this endpoint');
  }
  return { address: url.hostname, port: Number(url.port), ssh };
}

function listenerProbe({ address, port, ssh }) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$ProgressPreference = 'SilentlyContinue'",
    `$address = '${address}'`,
    `$port = ${port}`,
    'Get-NetIPAddress -AddressFamily IPv4 -IPAddress $address | Out-Null',
    "$listeners = @(Get-NetTCPConnection -State Listen -LocalPort $port | Where-Object { $_.LocalAddress -in @($address, '0.0.0.0', '::') })",
    '$owners = @($listeners.OwningProcess | Sort-Object -Unique)',
    "if ($owners.Count -ne 1) { throw 'No single local listener' }",
    '$process = Get-Process -Id $owners[0]',
    "if ($process.ProcessName -ne 'ollama') { throw 'The listener is not native Ollama' }",
    '$boot = (Get-CimInstance Win32_OperatingSystem).LastBootUpTime',
    '[pscustomobject]@{address=$address;port=$port;pid=$process.Id;bootAt=$boot.ToUniversalTime().ToString(\'o\');startedAt=$process.StartTime.ToUniversalTime().ToString(\'o\');hostNow=[DateTime]::UtcNow.ToString(\'o\')} | ConvertTo-Json -Compress'
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    '--', ssh, `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`];
}

function parseObservation(stdout, target, before, after) {
  const row = JSON.parse(stdout.trim());
  const boot = Date.parse(row?.bootAt);
  const start = Date.parse(row?.startedAt);
  const sample = Date.parse(row?.hostNow);
  if (row?.address !== target.address || row.port !== target.port
    || !Number.isSafeInteger(row.pid) || row.pid <= 0
    || ![boot, start, sample].every(Number.isFinite) || boot > start || start > sample
    || sample < before - MAX_SAMPLE_SKEW_MS || sample > after + MAX_SAMPLE_SKEW_MS) {
    throw new Error('Invalid, time-skewed or mismatched listener observation');
  }
  return { pid: row.pid, bootAt: new Date(boot).toISOString(), startedAt: new Date(start).toISOString() };
}

function sameListener(a, b) {
  return a.pid === b.pid && a.bootAt === b.bootAt && a.startedAt === b.startedAt;
}

function provedCandidates(rows, observation) {
  return rows.filter(row => row.state === 'UNKNOWN'
    && !row.workloadAdmissionId && !row.workloadGeneration
    && row.id && row.generation && CONFIRMABLE_PINS.has(row.kind) && CONFIRMABLE_PINS.get(row.kind) === row.principal
    && Date.parse(observation.bootAt) - Date.parse(row.unknownAt) >= MIN_BOOT_AFTER_UNKNOWN_MS);
}

async function observeWindowsRestart({ target, host, run, http, now = Date.now }) {
  const sample = () => {
    const before = now();
    const { output } = run('ssh', listenerProbe(target), { timeoutMs: 12_000, stdoutOnly: true });
    return parseObservation(output, target, before, now());
  };
  const first = sample();
  const version = await http(`${host}/api/version`, { timeoutMs: 3000, noRedirect: true });
  if (!version.ok || typeof version.json?.version !== 'string' || !version.json.version) {
    throw new Error('The exact Ollama endpoint is not ready');
  }
  const second = sample();
  if (!sameListener(first, second)) throw new Error('Listener identity changed during observation');
  return second;
}

function quietObservationRows(state, snapshot, host, windowsObservation) {
  if (!state.unknown.length) return [];
  if (state.active.length || state.workloads.length || snapshot.maintenance
    || snapshot.physicalResources?.configurationValid === false || snapshot.physicalResources?.mappingChangeBlocked === true) {
    throw new Error('Active work or maintenance owns this endpoint');
  }
  const hostInferences = snapshot.inferences.filter(row => row.host === host);
  const resources = new Set([...state.unknown, ...hostInferences].flatMap(row => row.resourceIds || []));
  const sharesResource = row => Array.isArray(row.resourceIds) && row.resourceIds.some(id => resources.has(id));
  if (hostInferences.length !== state.unknown.length || hostInferences.some(row => row.quarantined !== true)
    || snapshot.inferences.some(row => row.host !== host && sharesResource(row))
    || snapshot.workloads.some(row => row.hosts?.includes(host) || sharesResource(row))
    || snapshot.hostControls?.some(row => row.active && (row.hosts?.includes(host) || sharesResource(row)))) {
    throw new Error('An endpoint or a shared resource still has conflicting or changing work');
  }
  return provedCandidates(state.unknown, windowsObservation);
}

async function reconcileQuarantine(config, options, { run, http, activeWork, quarantinedOn, coreUrl, takeLead, refuse }) {
  const host = String(options.host || '').replace(/\/+$/, '');
  const target = targetFor(host, config.windowsObservers);
  const initial = await activeWork(coreUrl);
  if (!initial.inferences.some(row => row.host === host && row.quarantined === true
    && CONFIRMABLE_PINS.has(row.kind))) {
    return { host, observed: false, recovered: [], noChange: true, note: 'No quarantined pin on this endpoint' };
  }

  const observation = await observeWindowsRestart({ target, host, run, http });
  const check = async () => quietObservationRows(await quarantinedOn(config, host), await activeWork(coreUrl), host, observation);
  const candidates = await check();
  if (!candidates.length) throw refuse('No OS restart proves the exact quarantined pin ended');

  // Pin fencing already prevents new conflicting admissions. Serializing the
  // operator effect keeps it separate from deployments and controlled restarts.
  takeLead(`reconcile-quarantine ${host}`);
  const verified = await check();
  if (verified.length !== candidates.length || !candidates.every(row =>
    verified.some(item => item.id === row.id && item.generation === row.generation))) {
    throw refuse('Quarantine changed during restart verification');
  }
  const recovered = [];
  for (const row of verified) {
    const result = await http(`${coreUrl}/api/runtime/inference-admissions/${encodeURIComponent(row.id)}/recover-runtime-restart`, {
      method: 'POST', body: {
        generation: row.generation, contract: 'agentx.ollama-runtime-restart/v1',
        runtimeRestarted: true, confirmation: CONFIRMATION, restartedAt: observation.startedAt
      }
    });
    if (!result.ok || result.json?.data?.recovered !== true || result.json.data.admissionId !== row.id
      || result.json.data.generation !== row.generation) {
      throw new Error('Core did not attest the exact release; reconcile the original admission before trying again');
    }
    recovered.push({ id: row.id, kind: row.kind, releasedAt: result.json.data.releasedAt });
  }
  return { host, observed: true, proof: 'native-windows-os-restart-and-exact-ollama-listener', ...observation, recovered };
}

module.exports = { targetFor, listenerProbe, parseObservation, provedCandidates, quietObservationRows, observeWindowsRestart, reconcileQuarantine };
