'use strict';

const { assertBenchmarkHosts } = require('../../../../shared/benchmarkProtectedHosts');
const { nativeHarnessHost } = require('../benchmark/nativeHarnessHost');

// Shared by the operator scripts that run local Hermes repository cells.
function liveDependencies(overrides = {}) {
  return {
    harness: overrides.harness || require('../benchmark/harnessBrokerClient'),
    claims: overrides.claims || require('../benchmark/benchmarkClaimLifecycle'),
    core: overrides.core || require('../../clients/coreApiClient'),
    emit: overrides.emit || (event => process.stdout.write(JSON.stringify(event) + '\n'))
  };
}

function repairPrompt(task) {
  return [
    task.instructions, 'Work in /work. Use read_file to inspect the source, then patch or write_file to apply the repair.',
    'Edit only ' + task.fixture.allowedPaths.join(', ') + '. The evaluator runs tests separately. Finish with a short summary.'
  ].join('\n');
}

async function selectNativeTarget({ host, targetFingerprint }, { harness }) {
  const catalog = await harness.getHarnessTargets({ force: true });
  const target = catalog.targets.find(t => t.fingerprint === targetFingerprint && t.available);
  if (!target || target.id !== 'hermes-local' || nativeHarnessHost(target) !== host) throw new Error('Hermes target or host drift');
  await assertBenchmarkHosts({ hosts: [host] });
  return target;
}

// Hold one host for the whole run. The claim is always released, and an
// unverified release fails the run even when every cell completed.
async function withClaimedHost({ batchId, host, claimMs, deadlineMs }, { claims, core, emit }, run) {
  const requestId = 'benchmark:' + batchId;
  const controller = new AbortController();
  const claimed = await claims.acquireBenchmarkClaims([host], batchId, claimMs, { requestId });
  let heartbeat;
  const cancel = () => controller.abort(new Error('Native run interrupted'));
  const timer = setTimeout(cancel, deadlineMs);
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    heartbeat = claims.startBenchmarkClaimHeartbeat(claimed, batchId, claimMs,
      { onFatal: error => controller.abort(error) });
    await heartbeat.ready;
    heartbeat.assertActive();
    const claim = core.getBenchmarkClaimIdentity(host, batchId);
    if (claimed.length !== 1 || claimed[0] !== host || !claim) throw new Error('Missing Core claim');
    emit({ event: 'admitted', batchId, host, claim });
    await run({ runtimeClaims: [{ host, ...claim }], signal: controller.signal, assertActive: () => heartbeat.assertActive() });
  } finally {
    clearTimeout(timer);
    try {
      await heartbeat?.drainHosts();
      const release = await claims.releaseBenchmarkClaims(claimed, batchId);
      emit({ event: 'release', batchId, release });
      if (release.failed || release.released !== 1 || !release.details[0].releaseReceipt
        || !release.workloadAdmission?.released) throw new Error('Restoration or admission release unverified');
    } finally {
      await heartbeat?.drain();
      process.off('SIGINT', cancel);
      process.off('SIGTERM', cancel);
    }
  }
}

module.exports = { liveDependencies, repairPrompt, selectNativeTarget, withClaimedHost };
