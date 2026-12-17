'use strict';
const Images = require('../../models/ImageOperation');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const coordination = require('../../src/services/runtimeCoordinationService');
jest.mock('../../src/services/hostPinPrimitives', () => {
  const real = jest.requireActual('../../src/services/hostPinPrimitives');
  return { ...real, fetchRunningModelInfosStrict: jest.fn() };
});
jest.mock('../../src/services/hostModelRuntime', () => ({ warmDefaultModel: jest.fn(), unloadModel: jest.fn() }));
jest.mock('../../src/services/pinThreadLookup', () => ({
  pinRunnerOptions: jest.fn(async (_host, model) => model === 'gemma:12b' ? { numThread: 8, draftNumPredict: 3 } : {})
}));
jest.mock('../../src/services/benchmarkRuntimeSnapshot', () => ({
  ...jest.requireActual('../../src/services/benchmarkRuntimeSnapshot'), captureBenchmarkRuntime: jest.fn()
}));
const { fetchRunningModelInfosStrict } = require('../../src/services/hostPinPrimitives');
const { warmDefaultModel, unloadModel } = require('../../src/services/hostModelRuntime');
const { captureBenchmarkRuntime, benchmarkRuntimeSnapshotIdentity } = require('../../src/services/benchmarkRuntimeSnapshot');
const { reserve, restoreSnapshots } = require('../../src/services/images/gpuReservation');
const { createComfyExecution } = require('../../src/services/images/comfyExecution');
const { recoverOperation } = require('../../src/services/images/imageRecovery');
const host = 'http://127.0.0.1:11434';
const resident = (model, contextLength) => ({ model, digest: `digest-${model}`, artifactSize: 1000,
  sizeVram: 1000, contextLength, keepAlive: -1, expiresAt: '2319-01-01T00:00:00Z' });
const runningInfo = r => ({ name: r.model, digest: r.digest, size: r.artifactSize,
  size_vram: r.sizeVram, context_length: r.contextLength, expires_at: r.expiresAt });

describe('image GPU handoff and original-job recovery', () => {
  let snap, running;
  beforeEach(async () => {
    jest.clearAllMocks();
    await RuntimeCoordination.deleteMany({});
    snap = { exact: true, capturedAt: new Date(), source: 'ollama_ps',
      residents: [resident('qllama/bge-m3:f16', 4096), resident('gemma:12b', 114688)] };
    snap.identityDigest = benchmarkRuntimeSnapshotIdentity(snap);
    running = snap.residents.map(runningInfo);
    captureBenchmarkRuntime.mockResolvedValue(snap);
    fetchRunningModelInfosStrict.mockImplementation(async () => running);
    unloadModel.mockImplementation(async (_host, name) => { running = running.filter(r => r.name !== name); return { status: 'ok' }; });
    warmDefaultModel.mockImplementation(async (_host, name) => {
      running = running.filter(r => r.name !== name);
      running.push(runningInfo(snap.residents.find(r => r.model === name)));
      return { status: 'ok' };
    });
  });
  afterEach(async () => RuntimeCoordination.deleteMany({}));
  async function heldOperation(id) {
    const op = { _id: id, state: 'unknown', dispatchStarted: true, jobId: id };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    const reservation = await reserve({ ollamaHosts: [host], drainMs: 1 }, op, persist, async () => false);
    return { op, persist, reservation };
  }
  test('restores the large context before embeddings and releases only verified restoration', async () => {
    const { reservation } = await heldOperation('image-one');
    expect(running).toEqual([]);
    const blocked = await coordination.acquireInference({ principal: 'chat', requestId: 'during', host, model: 'gemma:12b' });
    expect(blocked.acquired).toBe(false);
    await reservation.verified({ jobTerminal: true });
    await reservation.restore();
    expect(warmDefaultModel.mock.calls.map(c => c[1])).toEqual(['gemma:12b', 'qllama/bge-m3:f16']);
    expect(warmDefaultModel.mock.calls[0][2]).toMatchObject({ contextSize: 114688, keepAlive: -1, numThread: 8, draftNumPredict: 3, loadOnly: true });
    expect(warmDefaultModel.mock.calls[1][2].loadOnly).not.toBe(true);
    expect(warmDefaultModel.mock.calls[1][2]).not.toHaveProperty('draftNumPredict');
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
    expect(await coordination.acquireInference({ principal: 'chat', requestId: 'after', host, model: 'gemma:12b' })).toMatchObject({ acquired: true });
  });
  test('opportunistic admission never unloads a resident that appeared after worker selection', async () => {
    const op = { _id: 'opportunistic-resident-race', admissionPolicy: 'opportunistic' };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    await expect(reserve({ ollamaHosts: [host], drainMs: 60000 }, op, persist, async () => false))
      .rejects.toMatchObject({ message: expect.stringContaining('never unload'), runtimeUnknown: false });
    expect(unloadModel).not.toHaveBeenCalled();
    expect(warmDefaultModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
    expect(running).toEqual(snap.residents.map(runningInfo));
  });
  test('opportunistic admission never waits for a busy physical alias', async () => {
    const original = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
    const alias = 'http://127.0.0.2:11434';
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([{ id: 'shared-card', endpoints: [host, alias] }]);
    const acquire = jest.spyOn(coordination, 'acquireWorkload');
    try {
      expect(await coordination.acquireInference({ principal: 'chat', requestId: 'busy-card', host: alias, model: 'agentx-primary' })).toMatchObject({ acquired: true });
      await expect(reserve({ ollamaHosts: [host], drainMs: 60000 },
        { _id: 'opportunistic-busy', admissionPolicy: 'opportunistic' }, jest.fn(), async () => false)).rejects.toThrow('GPU busy');
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(captureBenchmarkRuntime).not.toHaveBeenCalled();
      expect(unloadModel).not.toHaveBeenCalled();
    } finally {
      acquire.mockRestore();
      if (original === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON; else process.env.AGENTX_RUNTIME_RESOURCES_JSON = original;
    }
  });
  test('opportunistic admission on an empty worker keeps native verification and release', async () => {
    snap = { exact: true, capturedAt: new Date(), source: 'ollama_ps', residents: [] };
    snap.identityDigest = benchmarkRuntimeSnapshotIdentity(snap);
    running = []; captureBenchmarkRuntime.mockResolvedValue(snap);
    const op = { _id: 'opportunistic-empty', admissionPolicy: 'opportunistic' };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    const reservation = await reserve({ ollamaHosts: [host] }, op, persist, async () => false);
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
    expect(unloadModel).not.toHaveBeenCalled();
    await reservation.verified({ jobTerminal: true });
    await reservation.restore();
    expect(warmDefaultModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('opportunistic admission keeps a declared resident loaded and only verifies it on restore', async () => {
    snap = { exact: true, capturedAt: new Date(), source: 'ollama_ps', residents: [resident('qllama/bge-m3:f16', 4096)] };
    snap.identityDigest = benchmarkRuntimeSnapshotIdentity(snap);
    running = snap.residents.map(runningInfo); captureBenchmarkRuntime.mockResolvedValue(snap);
    const op = { _id: 'opportunistic-kept', admissionPolicy: 'opportunistic' };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    const config = { ollamaHosts: [host], worker: { id: 'desk', keepResidents: ['qllama/bge-m3:f16'] } };
    const reservation = await reserve(config, op, persist, async () => false);
    expect(unloadModel).not.toHaveBeenCalled();
    expect(running).toEqual(snap.residents.map(runningInfo));
    await reservation.verified({ jobTerminal: true });
    await reservation.restore();
    expect(unloadModel).not.toHaveBeenCalled();
    expect(running).toEqual(snap.residents.map(runningInfo));
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('opportunistic admission still refuses a resident that is not declared', async () => {
    const op = { _id: 'opportunistic-undeclared', admissionPolicy: 'opportunistic' };
    const config = { ollamaHosts: [host], drainMs: 60000, worker: { id: 'desk', keepResidents: ['qllama/bge-m3:f16'] } };
    await expect(reserve(config, op, jest.fn(async changes => Object.assign(op, changes)), async () => false))
      .rejects.toMatchObject({ message: expect.stringContaining('never unload'), runtimeUnknown: false });
    expect(unloadModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test.each([[undefined], [false], ['true']])(
    'opportunistic admission refuses an undeclared resident while its worker opt-in is %p', async immediateUnloadsResidents => {
      const op = { _id: 'opportunistic-no-opt-in', admissionPolicy: 'opportunistic' };
      const config = { ollamaHosts: [host], worker: { id: 'desk', keepResidents: ['qllama/bge-m3:f16'], immediateUnloadsResidents } };
      await expect(reserve(config, op, jest.fn(async changes => Object.assign(op, changes)), async () => false))
        .rejects.toMatchObject({ message: expect.stringContaining('never unload'), runtimeUnknown: false });
      expect(unloadModel).not.toHaveBeenCalled();
      expect(running).toEqual(snap.residents.map(runningInfo));
      expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
    });
  test.each([
    ['its other residents, leaving the kept one loaded', ['qllama/bge-m3:f16'], ['gemma:12b']],
    ['every resident when none is kept', undefined, ['qllama/bge-m3:f16', 'gemma:12b']]
  ])('an opted-in worker lets an immediate image unload %s, then restores the exact snapshot', async (_name, keepResidents, unloaded) => {
    const op = { _id: 'opportunistic-opt-in-' + unloaded.length, admissionPolicy: 'opportunistic' };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    const config = { ollamaHosts: [host], worker: { id: 'desk', immediateUnloadsResidents: true, ...(keepResidents && { keepResidents }) } };
    const reservation = await reserve(config, op, persist, async () => false);
    expect(unloadModel.mock.calls.map(c => c[1])).toEqual(unloaded);
    expect(running.map(r => r.name)).toEqual(keepResidents || []);
    expect(op.snapshot[host].residents.map(r => r.model)).toEqual(['qllama/bge-m3:f16', 'gemma:12b']);
    expect((await coordination.acquireInference({ principal: 'chat', requestId: 'during-immediate', host, model: 'gemma:12b' })).acquired).toBe(false);
    await reservation.verified({ jobTerminal: true });
    await reservation.restore();
    expect(unloadModel).toHaveBeenCalledTimes(unloaded.length);
    expect(warmDefaultModel.mock.calls.map(c => c[1])).toEqual(['gemma:12b', 'qllama/bge-m3:f16']);
    expect(warmDefaultModel.mock.calls[0][2]).toMatchObject({ contextSize: 114688, keepAlive: -1 });
    expect(running).toHaveLength(2);
    expect(running).toEqual(expect.arrayContaining(snap.residents.map(runningInfo)));
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('an opted-in immediate image still makes one acquisition attempt and never waits for a busy host', async () => {
    const acquire = jest.spyOn(coordination, 'acquireWorkload');
    try {
      expect(await coordination.acquireInference({ principal: 'chat', requestId: 'busy-host', host, model: 'agentx-primary' })).toMatchObject({ acquired: true });
      await expect(reserve({ ollamaHosts: [host], drainMs: 60000, worker: { id: 'desk', immediateUnloadsResidents: true } },
        { _id: 'opportunistic-opt-in-busy', admissionPolicy: 'opportunistic' }, jest.fn(), async () => false)).rejects.toThrow('GPU busy');
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(captureBenchmarkRuntime).not.toHaveBeenCalled();
      expect(unloadModel).not.toHaveBeenCalled();
    } finally { acquire.mockRestore(); }
  });
  test('an opted-in immediate image refuses an inexact snapshot before any unload', async () => {
    captureBenchmarkRuntime.mockResolvedValue({ ...snap, exact: false });
    const op = { _id: 'opportunistic-opt-in-inexact', admissionPolicy: 'opportunistic' };
    await expect(reserve({ ollamaHosts: [host], worker: { id: 'desk', immediateUnloadsResidents: true } }, op,
      jest.fn(async changes => Object.assign(op, changes)), async () => false))
      .rejects.toMatchObject({ message: expect.stringContaining('exact GPU resident snapshot'), runtimeUnknown: false });
    expect(unloadModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('an opted-in immediate image stays fenced when a resident outside its snapshot appears during the unload', async () => {
    unloadModel.mockImplementation(async (_host, name) => {
      running = [...running.filter(r => r.name !== name), runningInfo(resident('stranger:1b', 2048))];
      return { status: 'ok' };
    });
    const op = { _id: 'opportunistic-opt-in-stranger', admissionPolicy: 'opportunistic' };
    await expect(reserve({ ollamaHosts: [host], worker: { id: 'desk', keepResidents: ['qllama/bge-m3:f16'], immediateUnloadsResidents: true } }, op,
      jest.fn(async changes => Object.assign(op, changes)), async () => false))
      .rejects.toMatchObject({ message: 'GPU residents were not unloaded', runtimeUnknown: true });
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test('the bound image executor reserves its physical aliases before Ollama unload', async () => {
    const original = process.env.AGENTX_RUNTIME_RESOURCES_JSON;
    const workerUrl = 'http://image-worker:8188', alias = 'http://image-gpu:11435';
    process.env.AGENTX_RUNTIME_RESOURCES_JSON = JSON.stringify([
      { id: 'image-device', endpoints: [workerUrl, alias] }
    ]);
    let reservation;
    try {
      const op = { _id: 'bound-executor', workerUrl };
      const persist = jest.fn(async changes => Object.assign(op, changes));
      reservation = await reserve({ workerUrl, ollamaHosts: [host], drainMs: 1 }, op, persist, async () => false);
      expect(op.admission).toMatchObject({ hosts: [workerUrl, 'http://localhost:11434'], resourceIds: ['image-device'] });
      expect(captureBenchmarkRuntime).toHaveBeenCalledTimes(1);
      expect(captureBenchmarkRuntime).toHaveBeenCalledWith(host);
      expect(await coordination.acquireInference({ principal: 'chat', requestId: 'physical-alias',
        host: alias, model: 'gemma:12b' })).toMatchObject({ acquired: false });
      await reservation.verified({ jobTerminal: true });
      await reservation.restore();
      reservation = null;
    } finally {
      if (reservation) await reservation.quarantine('Test fixture stopped');
      if (original === undefined) delete process.env.AGENTX_RUNTIME_RESOURCES_JSON;
      else process.env.AGENTX_RUNTIME_RESOURCES_JSON = original;
    }
  });
  test('a changed executor refuses before reservation or resident mutation', async () => {
    await expect(reserve({ workerUrl: 'http://replacement:8188', ollamaHosts: [host] },
      { _id: 'wrong-executor', workerUrl: 'http://original:8188' }, jest.fn(), async () => false))
      .rejects.toThrow('original worker');
    expect(captureBenchmarkRuntime).not.toHaveBeenCalled();
    expect(unloadModel).not.toHaveBeenCalled();
    expect(await RuntimeCoordination.countDocuments()).toBe(0);
  });
  test('snapshot timeout before mutation is terminal only with the original PREPARED release receipt', async () => {
    const realRelease = coordination.release;
    const release = jest.spyOn(coordination, 'release').mockImplementationOnce(async (...args) => {
      await realRelease(...args);
      throw new Error('Lost Mongo acknowledgment');
    });
    try {
      captureBenchmarkRuntime.mockRejectedValueOnce(new Error('timed out'));
      await expect(heldOperation('image-read-timeout')).rejects.toMatchObject({
        message: expect.stringContaining('Ollama resident inventory'), runtimeUnknown: false });
      expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
      expect(unloadModel).not.toHaveBeenCalled();
    } finally { release.mockRestore(); }
  });

  test.each([false, true])('lost acquisition reconciles only its native lease or receipt (already released=%s)', async alreadyReleased => {
    const realAcquire = coordination.acquireWorkload;
    const acquire = jest.spyOn(coordination, 'acquireWorkload').mockImplementationOnce(async (...args) => {
      const lease = await realAcquire(...args);
      if (alreadyReleased) await coordination.release('workload', { id: lease.admissionId, generation: lease.generation, principal: 'core-local-images' });
      throw new Error('Lost admission acknowledgment');
    });
    const op = { _id: 'image-lost-acquisition', state: 'unknown', dispatchStarted: false };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    try {
      await expect(reserve({ ollamaHosts: [host], drainMs: 1 }, op, persist, async () => false)).rejects.toMatchObject({ runtimeUnknown: true });
      expect(persist).toHaveBeenCalledWith({ admission: { phase: 'acquiring', hosts: [host] } });
      expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(alreadyReleased ? 0 : 1);
      const client = { submit: jest.fn(), json: jest.fn() };
      expect(await recoverOperation(op, createComfyExecution({}, client).recovery, persist, jest.fn())).toMatchObject({ state: 'failed', runtimeRestored: true });
      expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
      expect(unloadModel).not.toHaveBeenCalled();
      expect(client.submit).not.toHaveBeenCalled(); expect(client.json).not.toHaveBeenCalled();
    } finally { acquire.mockRestore(); }
  });

  test('a restarted acquisition stays unknown without an exact matching host receipt; legacy pre-admission work can settle', async () => {
    const id = 'image-no-visible-admission', other = 'http://other-worker:11434';
    const op = await Images.create({ _id: id, actionKey: id, requestHash: 'synthetic', profile: { id: 'fixture' }, request: {}, state: 'unknown' });
    const persist = changes => Images.updateOne({ _id: id }, { $set: changes });
    const acquire = jest.spyOn(coordination, 'acquireWorkload').mockRejectedValueOnce(new Error('No response'));
    try {
      await expect(reserve({ ollamaHosts: [host], drainMs: 1 }, op, persist, async () => false)).rejects.toMatchObject({ runtimeUnknown: true });
      const retained = await Images.findById(id).select('+admission +snapshot').lean();
      expect(retained.admission).toEqual({ phase: 'acquiring', hosts: [host] });
      await expect(recoverOperation(retained, {}, persist, jest.fn())).rejects.toMatchObject({ statusCode: 409 });
      const wrongHost = await coordination.acquireWorkload({ principal: 'core-local-images', requestId: id, workloadId: id, kind: 'images', hosts: [other] });
      expect(wrongHost.acquired).toBe(true);
      await expect(recoverOperation(retained, {}, persist, jest.fn())).rejects.toMatchObject({ statusCode: 409 });
      expect((await Images.findById(id).lean()).state).toBe('unknown');
      expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
      const legacy = { _id: 'legacy-no-admission', state: 'unknown' };
      const saveLegacy = jest.fn(async fields => Object.assign(legacy, fields));
      expect(await recoverOperation(legacy, {}, saveLegacy, jest.fn())).toMatchObject({ state: 'failed', runtimeRestored: true });
    } finally { acquire.mockRestore(); await Images.deleteOne({ _id: id }); }
  });

  test('an unconfirmed pre-mutation release stays unknown and retains its original admission', async () => {
    const release = jest.spyOn(coordination, 'release').mockRejectedValueOnce(new Error('Release unavailable'));
    const op = { _id: 'image-lost-release', state: 'unknown', dispatchStarted: false };
    const persist = jest.fn(async changes => Object.assign(op, changes));
    try {
      captureBenchmarkRuntime.mockRejectedValueOnce(new Error('timed out'));
      await expect(reserve({ ollamaHosts: [host], drainMs: 1 }, op, persist, async () => false)).rejects.toMatchObject({ runtimeUnknown: true });
      expect(op.admission.admissionId).toBeTruthy();
      expect(await recoverOperation(op, {}, persist, jest.fn())).toMatchObject({ state: 'failed', runtimeRestored: true });
    } finally { release.mockRestore(); }
  });

  test('loss of an unload acknowledgement keeps the runtime fenced', async () => {
    unloadModel.mockRejectedValue(new Error('lost unload response'));
    await expect(heldOperation('image-unload')).rejects.toMatchObject({ runtimeUnknown: true });
    expect(warmDefaultModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test('unload acknowledgement waits for observable runner disappearance', async () => {
    fetchRunningModelInfosStrict.mockResolvedValueOnce(running).mockResolvedValueOnce([]);
    const { reservation } = await heldOperation('image-unload-settlement');
    expect(fetchRunningModelInfosStrict).toHaveBeenCalledTimes(2);
    await reservation.verified({ jobTerminal: true });
    await reservation.restore();
  });
  test('a failed load preserves the GPU fence and exposes only the HTTP status, without a second warm', async () => {
    const { reservation } = await heldOperation('image-load-http-error');
    warmDefaultModel.mockImplementationOnce(jest.requireActual('../../src/services/hostModelRuntime').warmDefaultModel);
    const call = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 500, text: async () => 'private diagnostic' });
    try {
      await reservation.verified({ jobTerminal: true });
      await expect(reservation.restore()).rejects.toThrow(/^GPU resident restoration failed \(HTTP 500\)$/);
      expect(call).toHaveBeenCalledTimes(1);
      expect(JSON.parse(call.mock.calls[0][1].body)).toMatchObject({ prompt: '', keep_alive: -1, options: { num_ctx: 114688 } });
      expect(warmDefaultModel).toHaveBeenCalledTimes(1);
    } finally {
      call.mockRestore();
      await reservation.quarantine('load refused');
    }
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test.each([950, 1050])('a fully GPU text runner can return with a new footprint of %i bytes', async size => {
    const { reservation } = await heldOperation('image-footprint-' + size);
    warmDefaultModel.mockImplementationOnce(async (_host, name) => {
      running.push({ ...runningInfo(snap.residents.find(r => r.model === name)), size, size_vram: size });
      return { status: 'ok' };
    });
    await reservation.verified({ jobTerminal: true });
    try { await reservation.restore(); }
    catch (error) { await reservation.quarantine('restoration mismatch'); throw error; }
    expect(warmDefaultModel).toHaveBeenCalledTimes(2);
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test.each([
    ['changed digest', { digest: 'different' }], ['changed context', { context_length: 4096 }],
    ['shortened lifetime', { expires_at: '2020-01-01T00:00:00Z' }], ['spill', { size_vram: 949 }],
    ['missing placement', { size_vram: undefined }], ['inconsistent placement', { size_vram: 951 }],
    ['missing size', { size: undefined }], ['zero size', { size: 0, size_vram: 0 }],
    ['unsafe byte count', { size: 2 ** 54, size_vram: 2 ** 54 }]
  ])('a new footprint with %s keeps the original GPU fence', async (reason, changes) => {
    const { reservation } = await heldOperation('image-size-mismatch');
    warmDefaultModel.mockImplementationOnce(async (_host, name) => {
      running.push({ ...runningInfo(snap.residents.find(r => r.model === name)), size: 950, size_vram: 950, ...changes });
      return { status: 'ok' };
    });
    await reservation.verified({ jobTerminal: true });
    try { await expect(reservation.restore()).rejects.toThrow('unverified'); }
    finally { await reservation.quarantine(reason); }
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test.each([
    ['embedding', 0, 1000], ['partially resident text runner', 1, 500]
  ])('a changed allocation cannot pass inventory verification for %s', async (_label, index, originalVram) => {
    snap.residents[index].sizeVram = originalVram;
    snap.identityDigest = benchmarkRuntimeSnapshotIdentity(snap);
    Object.assign(running[index], { size: 950, size_vram: 950 });
    warmDefaultModel.mockResolvedValue({ status: 'ok' });
    await expect(restoreSnapshots({ [host]: snap }, async () => {})).rejects.toThrow('unverified');
  });
  test.each(['digest', 'context_length'])('an acknowledged load with a changed %s still blocks release', async field => {
    const { reservation } = await heldOperation('image-mismatch-' + field);
    warmDefaultModel.mockImplementationOnce(async (_host, name) => {
      running.push({ ...runningInfo(snap.residents.find(r => r.model === name)), [field]: field === 'digest' ? 'different' : 4096 });
      return { status: 'ok' };
    });
    await reservation.verified({ jobTerminal: true });
    try { await expect(reservation.restore()).rejects.toThrow('unverified'); }
    finally { await reservation.quarantine('restoration mismatch'); }
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test('a spilled restored resident never counts as successful restoration', async () => {
    const { reservation } = await heldOperation('image-spill');
    warmDefaultModel.mockImplementation(async (_host, name) => {
      running.push({ ...runningInfo(snap.residents.find(r => r.model === name)), size_vram: 500 });
      return { status: 'ok' };
    });
    await reservation.verified({ jobTerminal: true });
    try { await expect(reservation.restore()).rejects.toThrow('unverified'); }
    finally { await reservation.quarantine('restoration mismatch'); }
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(1);
  });
  test('an empty queue or missing original history cannot authorize recovery', async () => {
    const { op, persist, reservation } = await heldOperation('image-missing');
    await reservation.quarantine('lost dispatch response');
    const client = { json: jest.fn().mockResolvedValue({}), free: jest.fn() };
    await expect(recoverOperation(op, createComfyExecution({}, client).recovery, persist, jest.fn())).rejects.toMatchObject({ statusCode: 409 });
    expect(client.free).not.toHaveBeenCalled();
    expect(warmDefaultModel).not.toHaveBeenCalled();
  });
  test('explicit recovery imports the original terminal image, restores once and never generates again', async () => {
    const { op, persist, reservation } = await heldOperation('image-original');
    await reservation.quarantine('lost dispatch response');
    const output = { filename: 'original.png', subfolder: 'agentx', type: 'output' };
    const client = { json: jest.fn().mockResolvedValue({ [op.jobId]: {
      status: { status_str: 'success', completed: true }, outputs: { save: { images: [output] } }
    } }), free: jest.fn().mockResolvedValue({}), submit: jest.fn() };
    const archive = jest.fn().mockResolvedValue({ sha256: 'original-artifact' });
    expect(await recoverOperation(op, createComfyExecution({}, client).recovery, persist, archive)).toMatchObject({ state: 'completed', runtimeRestored: true });
    expect(archive).toHaveBeenCalledWith(output);
    expect(client.submit).not.toHaveBeenCalled();
    expect(client.free).toHaveBeenCalledWith(expect.any(Function), false);
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('original job recovery verifies a fully resident text allocation without another load or archive', async () => {
    const { op, persist, reservation } = await heldOperation('archived-job');
    op.artifact = { sha256: 'original-artifact' };
    await reservation.verified({ jobTerminal: true });
    await reservation.quarantine('unverified restoration');
    running = snap.residents.map(runningInfo);
    Object.assign(running[1], { size: 950, size_vram: 950 });
    unloadModel.mockClear();
    const client = { json: jest.fn().mockResolvedValue({ [op.jobId]: {
      status: { status_str: 'success', completed: true }, outputs: { save: { images: [{ filename: 'original.png' }] } }
    } }), free: jest.fn().mockResolvedValue({}), submit: jest.fn() };
    const archive = jest.fn();
    await expect(recoverOperation(op, createComfyExecution({}, client).recovery, persist, archive)).rejects.toThrow('original workload owner remains live');
    jest.useFakeTimers({ now: Date.now() + 121000, doNotFake: ['hrtime', 'nextTick', 'performance',
      'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    try {
      await expect(recoverOperation(op, createComfyExecution({}, client).recovery, persist, archive)).resolves.toMatchObject({
        state: 'completed', runtimeRestored: true, artifact: { sha256: 'original-artifact' }
      });
    } finally { jest.useRealTimers(); }
    expect(client.json).toHaveBeenCalledWith('/history/' + op.jobId);
    expect(client.submit).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(warmDefaultModel).not.toHaveBeenCalled();
    expect(unloadModel).not.toHaveBeenCalled();
    expect((await RuntimeCoordination.findById('runtime').lean()).workloads).toHaveLength(0);
  });
  test('an already restored inventory still requires ownership through its observation', async () => {
    const assertOwned = jest.fn().mockResolvedValueOnce().mockRejectedValue(new Error('lost recovery'));
    await expect(restoreSnapshots({ [host]: snap }, assertOwned)).rejects.toThrow('lost recovery');
    expect(fetchRunningModelInfosStrict).toHaveBeenCalledTimes(1);
    expect(warmDefaultModel).not.toHaveBeenCalled();
    expect(unloadModel).not.toHaveBeenCalled();
  });
  test('snapshot corruption and an unrelated resident prevent runtime mutation', async () => {
    await expect(restoreSnapshots({ [host]: { ...snap, identityDigest: 'wrong' } }, async () => {})).rejects.toThrow('Exact');
    running.push({ name: 'unrelated-model' });
    await expect(restoreSnapshots({ [host]: snap }, async () => {})).rejects.toThrow('Unexpected');
    expect(warmDefaultModel).not.toHaveBeenCalled();
  });
  test('partial restoration resets a wrong context or placement before warming', async () => {
    running[0].size_vram = 500;
    running[1].context_length = 4096;
    await restoreSnapshots({ [host]: snap }, async () => {});
    expect(unloadModel.mock.calls.map(c => c[1])).toEqual(['gemma:12b', 'qllama/bge-m3:f16']);
    expect(running.every(r => r.size_vram === r.size)).toBe(true);
    expect(running.find(r => r.name === 'gemma:12b').context_length).toBe(114688);
  });
});
