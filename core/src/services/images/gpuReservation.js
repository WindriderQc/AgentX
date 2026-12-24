'use strict';
const coordination = require('../runtimeCoordinationService');
const { captureBenchmarkRuntime, benchmarkRuntimeSnapshotIdentity, benchmarkResidentExpiryMatches, desiredBenchmarkResidents } = require('../benchmarkRuntimeSnapshot');
const { fetchRunningModelInfosStrict, isEmbeddingModelName } = require('../hostPinPrimitives');
const { warmDefaultModel, unloadModel } = require('../hostModelRuntime');
const { placementRestored } = require('../benchmarkRuntimeRestore');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const PRINCIPAL = 'core-local-images';

// The snapshot's artifactSize comes from /api/ps, which reports the running
// allocation. A text reload can change that allocation while the model digest
// and context stay identical. Accept a change only with full VRAM on both reads.
function footprintMatches(target, actual) {
  const before = target.artifactSize, after = actual.size;
  const priorVram = target.sizeVram, currentVram = actual.size_vram ?? actual.sizeVram;
  if (![before, after, priorVram, currentVram].every(Number.isSafeInteger)
      || before <= 0 || after <= 0 || priorVram < 0 || currentVram < 0
      || priorVram > before || currentVram > after) return false;
  return before === after || (!isEmbeddingModelName(target.model) && priorVram === before && currentVram === after);
}

function inventoryMatches(residents, running) {
  if (running.length !== residents.length || new Set(residents.map(r => r.model)).size !== residents.length) return false;
  return residents.every(target => {
    if (typeof target.model !== 'string' || !target.model.trim()
        || !Number.isSafeInteger(target.contextLength) || target.contextLength <= 0) return false;
    const actual = running.find(x => (x.name || x.model) === target.model);
    return actual && typeof target.digest === 'string' && target.digest.trim() && actual.digest === target.digest
      && footprintMatches(target, actual) && placementRestored(target, actual)
      && actual.context_length === target.contextLength && benchmarkResidentExpiryMatches(target, actual);
  });
}

async function restoreSnapshots(snapshots, assertOwned) {
  for (const [host, snap] of Object.entries(snapshots)) {
    if (!snap?.exact || !Array.isArray(snap.residents) || snap.identityDigest !== benchmarkRuntimeSnapshotIdentity(snap)) throw new Error('Exact GPU snapshot is required');
    const residents = desiredBenchmarkResidents(snap);
    residents.sort((a, b) => Number(isEmbeddingModelName(a.model)) - Number(isEmbeddingModelName(b.model)));
    await assertOwned();
    const runningBefore = await fetchRunningModelInfosStrict(host);
    // Recovery may observe a prior successful reload. Verify the whole host
    // under the same fence before deciding that no mutation is necessary.
    await assertOwned();
    if (inventoryMatches(residents, runningBefore)) continue;
    if (runningBefore.some(x => !residents.some(r => r.model === (x.name || x.model)))) throw new Error('Unexpected GPU resident prevents restoration');
    for (const resident of residents) {
      await assertOwned();
      const existing = runningBefore.find(x => (x.name || x.model) === resident.model);
      if (existing && (existing.context_length !== resident.contextLength || !placementRestored(resident, existing))) {
        const reset = await unloadModel(host, resident.model);
        if (reset.status !== 'ok') throw new Error('Resident reset is unverified');
        const deadline = Date.now() + 15000;
        while ((await fetchRunningModelInfosStrict(host)).some(x => (x.name || x.model) === resident.model)) {
          await assertOwned();
          if (Date.now() >= deadline) throw new Error('Resident reset did not settle');
          await sleep(250);
        }
      }
      const remaining = () => resident.keepAlive === -1 ? -1 : Math.max(1, Math.ceil((new Date(resident.expiresAt) - Date.now()) / 1000));
      // Restore text models with a load receipt and the exact inventory check below.
      // Embeddings retain their native warmup.
      const options = { keepAlive: remaining(), contextSize: resident.contextLength, loadOnly: !isEmbeddingModelName(resident.model),
        ...await require('../pinThreadLookup').pinRunnerOptions(host, resident.model) };
      const started = Date.now();
      let r = await warmDefaultModel(host, resident.model, options);
      if (r.status === 'ok' && options.keepAlive !== -1 && Date.now() - started > 1000) {
        await assertOwned(); r = await warmDefaultModel(host, resident.model, { ...options, keepAlive: remaining() });
      }
      if (r.status !== 'ok') {
        const detail = Number.isInteger(r.httpStatus) ? ` (HTTP ${r.httpStatus})` : '';
        throw new Error('GPU resident restoration failed' + detail);
      }
    }
    await assertOwned();
    const running = await fetchRunningModelInfosStrict(host);
    if (!inventoryMatches(residents, running)) throw new Error('GPU resident restoration is unverified');
  }
}

// Only the exact PREPARED lease may be released here. A lost response
// is reconciled against its durable receipt before declaring GPU preparation over.
async function releasePrepared(proof) {
  const release = await coordination.release('workload', proof).catch(() => null);
  if (release?.released) return true;
  const receipt = await coordination.recoverRelease('workload', proof).catch(() => null);
  return receipt?.released === true;
}

async function reserve(config, operation, save, isCancelled) {
  if (operation.workerUrl && operation.workerUrl !== config.workerUrl) {
    throw new Error('Image operation is bound to its original worker');
  }
  const end = Date.now() + config.drainMs;
  const hosts = [config.workerUrl, ...config.ollamaHosts].filter(Boolean);
  // Persist the intended hosts before the first native acquisition. Absence of
  // a visible lease after a lost acknowledgement cannot prove it was refused.
  await save({ admission: { phase: 'acquiring', hosts } });
  let lease;
  do {
    if (await isCancelled()) throw Object.assign(new Error('Image request cancelled'), { cancelled: true });
    try {
      lease = await coordination.acquireWorkload({ principal: PRINCIPAL, requestId: operation._id,
        workloadId: operation._id, kind: 'images', hosts, ttl: 120000 });
    } catch (cause) {
      throw Object.assign(new Error('Image GPU admission is unconfirmed. Reconcile the original operation.', { cause }), { runtimeUnknown: true });
    }
    if (lease.acquired) break;
    if (operation.admissionPolicy === 'opportunistic' || Date.now() >= end) throw new Error('GPU busy. Make a new request when it is available.');
    await sleep(1000);
  } while (true);
  let lost = false, version = lease.recoveryVersion;
  const proof = { id: lease.admissionId, generation: lease.generation, principal: PRINCIPAL };
  const recovery = { recoveryId: lease.recoveryId, recoveryGeneration: lease.recoveryGeneration, principal: PRINCIPAL };
  const assertOwned = async () => {
    if (lost || !(await coordination.assertWorkloadAdmission({ ...proof, workloadId: operation._id })).admitted) {
      throw new Error('Image GPU reservation lost; recovery is required');
    }
  };
  const timer = setInterval(() => {
    coordination.heartbeat('workload', { ...proof, ttl: 120000 })
      .then(r => { if (!r.heartbeat) lost = true; }).catch(() => { lost = true; });
  }, 20000);
  timer.unref();
  const transition = async (state, receipt) => {
    await assertOwned();
    const r = await coordination.transitionWorkloadRecovery({ ...recovery, expectedVersion: version, state,
      receipt: { contract: 'agentx.image-runtime/v1', operationId: operation._id, ...receipt } });
    if (!r.transitioned) throw new Error('Image GPU recovery journal update refused');
    version = r.recoveryVersion;
  };
  const snapshots = {};
  let mutated = false;
  try {
    await save({ admission: lease });
    for (const host of config.ollamaHosts) {
      await assertOwned();
      try { snapshots[host] = await captureBenchmarkRuntime(host); }
      catch (cause) { throw new Error('Image reservation could not capture the Ollama resident inventory: ' + cause.message, { cause }); }
    }
    await save({ snapshot: snapshots });
    const opportunistic = operation.admissionPolicy === 'opportunistic';
    // An immediate image leaves its worker's keepResidents loaded. It unloads
    // the other residents only when that worker opts in; otherwise their
    // presence refuses the attempt. A normal drawing unloads every resident.
    const kept = opportunistic ? config.worker?.keepResidents || [] : [];
    const unloads = !opportunistic || config.worker?.immediateUnloadsResidents === true;
    if (opportunistic
      && Object.values(snapshots).some(snapshot => !snapshot?.exact || !Array.isArray(snapshot.residents)
        || (!unloads && snapshot.residents.some(r => !kept.includes(r.model)))
        || snapshot.identityDigest !== benchmarkRuntimeSnapshotIdentity(snapshot))) {
      throw new Error(unloads ? 'Immediate images need an exact GPU resident snapshot before unloading.'
        : 'Opportunistic images never unload GPU residents.');
    }
    await transition('MUTATING', { snapshots }); mutated = true;
    // Kept residents stay loaded; restoration then only verifies that they
    // are still exactly as captured.
    for (const [host, snap] of unloads ? Object.entries(snapshots) : []) {
      const captured = name => snap.residents.some(r => r.model === name);
      for (const resident of snap.residents.filter(r => !kept.includes(r.model))) {
        await assertOwned();
        const r = await unloadModel(host, resident.model);
        if (r.status !== 'ok') throw new Error('Unable to unload a GPU resident');
      }
      // Ollama acknowledges scheduling unload before /api/ps loses the runner.
      // Observe settlement under the same fence; an acknowledgement is not enough.
      const deadline = Date.now() + 15000;
      while (true) {
        await assertOwned();
        const names = (await fetchRunningModelInfosStrict(host)).map(x => x.name || x.model);
        if (names.every(name => kept.includes(name) && captured(name))) break;
        if (Date.now() >= deadline || names.some(name => !captured(name))) {
          throw new Error('GPU residents were not unloaded');
        }
        await sleep(250);
      }
    }
  } catch (error) {
    clearInterval(timer);
    if (!mutated && !await releasePrepared(proof)) {
      throw Object.assign(new Error('Image reservation release is unconfirmed: ' + error.message, { cause: error }), { runtimeUnknown: true });
    }
    // A failed unload can still be in flight. Keep the durable reservation.
    throw Object.assign(error, { runtimeUnknown: mutated });
  }
  async function restore() {
    await restoreSnapshots(snapshots, assertOwned);
    await transition('RESTORED', { residentsRestored: true });
    const released = await coordination.resolveWorkloadRecovery(recovery);
    if (!released.released) throw new Error('Image GPU reservation release is unverified');
    clearInterval(timer);
  }
  return { assertOwned, verified: receipt => transition('VERIFIED', receipt), restore,
    quarantine: async reason => {
      clearInterval(timer);
      await transition('UNKNOWN', { reason }).catch(() => {});
    } };
}
module.exports = { reserve, restoreSnapshots, releasePrepared, PRINCIPAL };
