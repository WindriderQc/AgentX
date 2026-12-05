'use strict';

// Disposable Benchmark profiler writer. The run journal, mutation observation,
// HostProfile model and MongoDB are real; the Core admission that normally
// provides the recovery identity is a fixture. The parent kills this process
// at the boundary named by PROFILER_CRASH_AT and never lets it finish.
const stub = (path, exports) => {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
};
stub('../../config/logger', { info() {}, warn() {}, error() {}, debug() {} });
stub('../../src/helpers/ollamaHostConfig', { getConfiguredHosts: () => [] });
stub('../../src/helpers/ollamaTargetAdmission', { admitOllamaTargetResolved: async url => url });
stub('../../src/clients/coreApiClient', {
  getWorkloadRecoveryIdentity: operationId => ({ recoveryId: `recovery-${operationId}`, recoveryRequestId: `request-${operationId}` })
});

const mongoose = require('mongoose');
const { createRunJournal } = require('../../src/services/profiler/profilerRunJournal');
const { observeJsonMutation } = require('../../src/services/profiler/profilerMutationObservation');

const phase = process.env.PROFILER_CRASH_AT;
delete process.env.PROFILER_CRASH_AT;
const host = { hostId: 'fixture', hostUrl: process.env.PROFILER_OLLAMA_URL, modelName: 'fixture:1' };
const send = event => process.send?.({ event });
const hold = () => new Promise(() => {});
const post = async (url, body) => {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`fixture peer ${response.status}`);
  return response.json();
};

(async () => {
  await mongoose.connect(process.env.PROFILER_MONGO_URI, { serverSelectionTimeoutMS: 5000 });
  if (phase === 'before-journal') { send('boundary'); return hold(); }
  const attempt = phase === 'resume-matrix' ? 'v9' : 'v8';
  const lease = {
    operationId: `profile-${attempt}`, signal: new AbortController().signal,
    assertActive() {}, assertDispatchActive: async () => true, attachReconciliation() {},
    abandon: async () => ({ abandoned: true }),
    authorityProof: () => ({ admissionId: `admission-${attempt}`, generation: `generation-${attempt}`, principal: 'benchmark-service' })
  };
  const journal = await createRunJournal(lease, host);
  if (phase === 'after-journal') { send('boundary'); return hold(); }
  if (phase === 'between-matrix-cells' || phase === 'resume-matrix') {
    const { openStageCheckpoint } = require('../../src/services/profiler/profilerStageCheckpoint');
    await journal.run(async () => {
      const artifact = { ...host, model: host.modelName, digest: 'd'.repeat(64), runtimeFingerprint: 'r'.repeat(64),
        registryQualified: true, runtime: { ollamaVersion: 'fixture' } };
      const stages = await openStageCheckpoint({ depth: 'full', artifact, settings: {}, residents: [],
        siblingEndpoints: [], notify() {} }, { getPreference: async () => ({}), published: async () => false });
      for (const cell of ['p512d64', 'p512d256']) {
        if (stages.readCell(cell)) continue;
        await observeJsonMutation(() => post(`${host.hostUrl}/api/generate`, { cell }));
        await stages.saveCell(cell, { cell: { status: 'pass' }, nextFillScale: 1 });
        if (phase === 'between-matrix-cells') { send('boundary'); await hold(); }
      }
    }, host.modelName);
    send('boundary');
    return hold();
  }
  // after-dispatch: the parent kills this process when Ollama receives the request.
  await journal.run(() => observeJsonMutation(() => post(`${host.hostUrl}/api/generate`, { model: host.modelName })), host.modelName);
  if (phase === 'after-terminal') { send('boundary'); return hold(); }
  await journal.beforeWorkloadRelease({ failed: 0, details: [{ runtimeRestore: { verified: true } }] });
  await post(process.env.PROFILER_CORE_RELEASE_URL, { workloadId: lease.operationId });
  if (phase === 'after-release') { send('boundary'); return hold(); }
  throw new Error(`Unknown crash boundary: ${phase}`);
})().catch(error => {
  send(`error:${error.message}`);
  process.exit(1);
});
