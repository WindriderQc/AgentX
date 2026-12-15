'use strict';

const express = require('express');
const request = require('supertest');
jest.mock('../../../src/services/profiler/profilerQueueReceipt', () => ({
  ...jest.requireActual('../../../src/services/profiler/profilerQueueReceipt'),
  createQueueReceipt: jest.fn().mockResolvedValue(undefined),
  saveQueueReceipt: jest.fn().mockResolvedValue(undefined),
  findQueueReceipt: jest.fn().mockResolvedValue(null),
  readQueueProgress: jest.fn().mockResolvedValue(null)
}));
jest.mock('../../../src/services/profiler/profilerRunJournal', () => ({
  runJournaledProfile: jest.fn(async (_lease, _host, operation) => operation())
}));

jest.mock('../../../src/services/profiler/profilerOrchestrator', () => ({
  profile: jest.fn().mockResolvedValue({ ok: true }),
  scout: jest.fn().mockResolvedValue([]),
  fullPipeline: jest.fn().mockResolvedValue({
    completed: true,
    benchmarkQualified: true,
    results: [],
    failures: []
  })
}));
jest.mock('../../../src/services/profiler/hostProfileService', () => ({
  getById: jest.fn(),
  getAll: jest.fn()
}));
jest.mock('../../../src/services/profiler/modelProfileService', () => ({
  getAll: jest.fn()
}));
jest.mock('../../../src/services/hostTestService', () => ({
  checkHost: jest.fn()
}));
jest.mock('../../../src/clients/coreApiClient', () => ({
  coreRequest: jest.fn().mockResolvedValue({ ok: true }),
  acquireWorkloadAdmission: jest.fn().mockResolvedValue({ acquired: true }),
  heartbeatWorkloadAdmission: jest.fn().mockResolvedValue({ heartbeat: true }),
  releaseWorkloadAdmission: jest.fn().mockResolvedValue({ released: true }),
  getDedicationStatuses: jest.fn().mockResolvedValue([]),
  resolveHostKey: jest.fn(),
  restoreDedication: jest.fn().mockResolvedValue(undefined),
  claimHostForBenchmark: jest.fn().mockResolvedValue({ claimed: true }),
  heartbeatBenchmarkClaim: jest.fn().mockResolvedValue({ heartbeat: true }),
  releaseBenchmarkClaim: jest.fn().mockResolvedValue({ released: true }),
  getBenchmarkClaimIdentity: jest.fn((_host, batchId) => ({ claimBatchId: batchId, claimGeneration: 'generation-1' }))
}));
jest.mock('../../../src/services/profiler/contextProposalService', () => ({
  getProposal: jest.fn()
}));
jest.mock('../../../config/logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
  debug: jest.fn()
}));

const orchestrator = require('../../../src/services/profiler/profilerOrchestrator');
const hostProfileService = require('../../../src/services/profiler/hostProfileService');
const modelProfileService = require('../../../src/services/profiler/modelProfileService');
const hostTestService = require('../../../src/services/hostTestService');
const coreApiClient = require('../../../src/clients/coreApiClient');
const { activeProfiles, activeProfileQueues, clearActiveProfilingState, cleanupStaleProfiles, cleanupStaleProfileQueues } = require('../../../src/services/profiler/activeProfileState');
const { startProfileHostQueue } = require('../../../routes/profiler/pipeline');
const pipelineRouter = require('../../../routes/profiler/pipeline');

const pipelineApp = express();
pipelineApp.use(express.json());
pipelineApp.use('/api/profiler/pipeline', pipelineRouter);

const flushPromises = () => new Promise(resolve => setImmediate(resolve));

describe('profile-host queue depth selection', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearActiveProfilingState();
    hostProfileService.getById.mockResolvedValue({
      hostId: 'host-beta',
      hostUrl: 'http://localhost:11434',
      displayName: 'Example Host'
    });
    hostProfileService.getAll.mockResolvedValue([{ hostId: 'host-beta', hostUrl: 'http://localhost:11434', status: 'online' }]);
    hostTestService.checkHost.mockResolvedValue({
      available: true,
      models: ['llama3:8b']
    });
    modelProfileService.getAll.mockResolvedValue([]);
    orchestrator.profile.mockResolvedValue({ ok: true });
    coreApiClient.acquireWorkloadAdmission.mockResolvedValue({ acquired: true });
    coreApiClient.heartbeatWorkloadAdmission.mockResolvedValue({ heartbeat: true });
    coreApiClient.releaseWorkloadAdmission.mockResolvedValue({ released: true });
  });

  afterEach(() => {
    clearActiveProfilingState();
  });

  it('defaults a per-host profile queue to standard depth', async () => {
    const started = await startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0 });

    expect(started.depth).toBe('standard');
    expect(activeProfileQueues.get(started.queueId).depth).toBe('standard');
    expect(activeProfileQueues.get(started.queueId).launchConfirmed).toBe(true);

    await flushPromises();
    expect(orchestrator.profile).toHaveBeenCalledWith(
      'llama3:8b',
      'host-beta',
      'http://localhost:11434',
      'standard',
      expect.any(Object)
    );
  });

  it('preserves the Core work request identity in the native queue and progress receipt', async () => {
    const queueRequestId = '00000000-0000-4000-8000-000000000001';
    const started = await startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0, queueRequestId });
    expect(started.queueRequestId).toBe(queueRequestId);
    const progress = await request(pipelineApp).get(`/api/profiler/pipeline/profile-host/${started.queueId}/progress`).expect(200);
    expect(progress.body.data.queueRequestId).toBe(queueRequestId);
    await flushPromises();
  });

  it('refuses invalid queue correlation before host lookup or profiling', async () => {
    await expect(startProfileHostQueue({ hostId: 'host-beta', queueRequestId: 'bad-id' })).rejects.toMatchObject({ statusCode: 400 });
    expect(hostProfileService.getById).not.toHaveBeenCalled();
    expect(orchestrator.profile).not.toHaveBeenCalled();
  });

  it('keeps an old running profile and queue visible until they finish', () => {
    const old = Date.now() - 48 * 60 * 60 * 1000;
    for (const state of [activeProfiles, activeProfileQueues]) {
      state.set('running', { status: 'running', startedAt: old });
      state.set('completed', { status: 'completed', startedAt: old });
    }
    cleanupStaleProfiles();
    cleanupStaleProfileQueues();
    for (const state of [activeProfiles, activeProfileQueues]) {
      expect(state.has('running')).toBe(true);
      expect(state.has('completed')).toBe(false);
    }
  });

  it('reports a single profile complete only after pinned residency is restored', async () => {
    coreApiClient.claimHostForBenchmark.mockResolvedValue({ claimed: true });
    let finishRestore;
    coreApiClient.releaseBenchmarkClaim.mockImplementationOnce(() => new Promise(resolve => { finishRestore = resolve; }));
    const response = await request(pipelineApp).post('/api/profiler/pipeline/profile')
      .send({ modelName: 'llama3:8b', hostId: 'host-beta', depth: 'quick' });
    expect(response.status).toBe(200);
    await flushPromises();
    const tracker = activeProfiles.get(response.body.data.profileId);
    expect(tracker.status).toBe('running');
    finishRestore({ released: true, runtimeRestore: { verified: true } });
    await flushPromises();
    expect(tracker.status).toBe('completed');
  });

  it('cancels a running profile at its next checkpoint and still restores the pins', async () => {
    coreApiClient.claimHostForBenchmark.mockResolvedValue({ claimed: true });
    let reachCheckpoint;
    orchestrator.profile.mockImplementationOnce((_model, _hostId, _url, _depth, options) => new Promise((resolve, reject) => {
      // The current request finishes, then the profile reaches its next checkpoint.
      reachCheckpoint = () => { try { options.assertClaimActive(); resolve({ ok: true }); } catch (error) { reject(error); } };
    }));
    const started = await request(pipelineApp).post('/api/profiler/pipeline/profile')
      .send({ modelName: 'llama3:8b', hostId: 'host-beta', depth: 'standard' });
    const profileId = started.body.data.profileId;
    await flushPromises();

    // No abortable request is in flight: the cancel lands at the next checkpoint.
    const cancel = await request(pipelineApp).post(`/api/profiler/pipeline/profile/${profileId}/cancel`);
    expect(cancel.body.data).toMatchObject({ profileStatus: 'running', cancelRequested: true,
      cancel: { phase: 'checkpoint', abortedAt: null, budgetMs: 60_000 } });
    const progress = (await request(pipelineApp).get(`/api/profiler/pipeline/profile/${profileId}/progress`)).body.data;
    expect(progress).toMatchObject({ cancelRequested: true, cancel: { phase: 'checkpoint' }, statusMessage: 'Cancelling after the current request…' });

    reachCheckpoint();
    await flushPromises();
    const tracker = activeProfiles.get(profileId);
    expect(tracker.status).toBe('cancelled');
    expect(tracker.statusMessage).toBe('Cancelled; pinned models restored');
    expect(coreApiClient.releaseBenchmarkClaim).toHaveBeenCalled();
    expect((await request(pipelineApp).post(`/api/profiler/pipeline/profile/${profileId}/cancel`)).body.data)
      .toEqual({ profileStatus: 'cancelled', cancelRequested: false });
    expect((await request(pipelineApp).post('/api/profiler/pipeline/profile/unknown/cancel')).status).toBe(404);
  });

  it('fails closed before queue start when the host claim is rejected', async () => {
    coreApiClient.claimHostForBenchmark.mockResolvedValue({ claimed: false, reason: 'benchmark batch-42 holds this host' });

    await expect(startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0 }))
      .rejects.toMatchObject({ code: 'PROFILER_CLAIM_UNAVAILABLE' });
    expect(orchestrator.profile).not.toHaveBeenCalled();
    expect(coreApiClient.releaseBenchmarkClaim).not.toHaveBeenCalled();
  });

  it('fails closed when the claim call itself fails (core unreachable)', async () => {
    coreApiClient.claimHostForBenchmark.mockRejectedValue(new Error('ECONNREFUSED'));

    await expect(startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0 }))
      .rejects.toMatchObject({ code: 'PROFILER_CLAIM_UNAVAILABLE', statusCode: 503 });
    expect(orchestrator.profile).not.toHaveBeenCalled();
    expect(coreApiClient.releaseBenchmarkClaim).not.toHaveBeenCalled();
  });

  it('releases the claim after a claimed profile completes', async () => {
    coreApiClient.claimHostForBenchmark.mockResolvedValue({ claimed: true });

    const started = await startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0 });
    await flushPromises();

    const tracker = activeProfileQueues.get(started.queueId);
    expect(tracker.models[0].status).toBe('completed');
    expect(coreApiClient.releaseBenchmarkClaim).toHaveBeenCalledWith(
      'http://localhost:11434',
      expect.stringMatching(/^profiler-queue-/)
    );
  });

  it('honors explicit full depth for a per-host profile queue', async () => {
    const started = await startProfileHostQueue({ hostId: 'host-beta', depth: 'full', skipRecentDays: 0 });

    expect(started.depth).toBe('full');

    await flushPromises();
    expect(orchestrator.profile).toHaveBeenCalledWith(
      'llama3:8b',
      'host-beta',
      'http://localhost:11434',
      'full',
      expect.any(Object)
    );
  });

  it('holds queue fences when profiler authority invalidation is ambiguous', async () => {
    orchestrator.profile.mockRejectedValue(Object.assign(new Error('authority invalidation unavailable'), {
      authorityInvalidationFailed: true,
      code: 'PROFILER_AUTHORITY_INVALIDATION_FAILED'
    }));

    const started = await startProfileHostQueue({ hostId: 'host-beta', skipRecentDays: 0 });
    await flushPromises();
    await flushPromises();

    expect(activeProfileQueues.get(started.queueId)).toMatchObject({
      status: 'failed',
      cancelled: true
    });
    expect(coreApiClient.releaseBenchmarkClaim).not.toHaveBeenCalled();
    expect(coreApiClient.releaseWorkloadAdmission).not.toHaveBeenCalled();
  });
});

describe('full pipeline claim and depth contract', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    hostProfileService.getAll.mockResolvedValue([{ hostId: 'host-beta', hostUrl: 'http://localhost:11434', status: 'online' }]);
    coreApiClient.claimHostForBenchmark.mockResolvedValue({ claimed: true });
    coreApiClient.heartbeatBenchmarkClaim.mockResolvedValue({ heartbeat: true });
    coreApiClient.releaseBenchmarkClaim.mockResolvedValue({ released: true });
    coreApiClient.acquireWorkloadAdmission.mockResolvedValue({ acquired: true });
    coreApiClient.heartbeatWorkloadAdmission.mockResolvedValue({ heartbeat: true });
    coreApiClient.releaseWorkloadAdmission.mockResolvedValue({ released: true });
  });
  it('claims every online host and delegates to the Full pipeline', async () => {
    const response = await request(pipelineApp)
      .post('/api/profiler/pipeline/full')
      .send({ modelName: 'qwen:7b' });

    expect(response.status).toBe(200);
    expect(orchestrator.fullPipeline).toHaveBeenCalledWith(
      'qwen:7b',
      [expect.objectContaining({ hostId: 'host-beta' })],
      expect.objectContaining({ assertClaimActive: expect.any(Function), claimIdentityFor: expect.any(Function) })
    );
    expect(coreApiClient.releaseBenchmarkClaim).toHaveBeenCalled();
  });

  it('returns a non-success incomplete envelope when Full evidence is not qualified', async () => {
    orchestrator.fullPipeline.mockResolvedValueOnce({
      completed: true,
      benchmarkQualified: false,
      results: [{ hostId: 'host-beta', success: true, benchmarkQualified: false }],
      failures: []
    });

    const response = await request(pipelineApp)
      .post('/api/profiler/pipeline/full')
      .send({ modelName: 'qwen:7b' });

    expect(response.status).toBe(422);
    expect(response.body).toEqual(expect.objectContaining({
      status: 'incomplete',
      code: 'FULL_PROFILE_INCOMPLETE',
      data: expect.objectContaining({ completed: true, benchmarkQualified: false })
    }));
    expect(coreApiClient.releaseBenchmarkClaim).toHaveBeenCalled();
  });

  it('holds Full-pipeline fences when authority invalidation is ambiguous', async () => {
    orchestrator.fullPipeline.mockRejectedValueOnce(Object.assign(new Error('authority invalidation unavailable'), {
      authorityInvalidationFailed: true,
      code: 'PROFILER_AUTHORITY_INVALIDATION_FAILED'
    }));

    const response = await request(pipelineApp)
      .post('/api/profiler/pipeline/full')
      .send({ modelName: 'qwen:7b' });

    expect(response.status).toBe(500);
    expect(response.body).toMatchObject({
      status: 'error',
      code: 'PROFILER_AUTHORITY_INVALIDATION_FAILED'
    });
    expect(coreApiClient.releaseBenchmarkClaim).not.toHaveBeenCalled();
    expect(coreApiClient.releaseWorkloadAdmission).not.toHaveBeenCalled();
  });
});

describe('profiler scout target authority', () => {
  it('ignores a client-supplied URL and resolves the admitted persisted host by ID', async () => {
    hostProfileService.getById.mockResolvedValue({
      hostId: 'host-beta',
      hostUrl: 'http://localhost:11434'
    });
    orchestrator.scout.mockResolvedValue([{ hostId: 'host-beta', fit: true }]);

    const response = await request(pipelineApp)
      .post('/api/profiler/pipeline/scout')
      .send({
        modelName: 'qwen:7b',
        hosts: [{ hostId: 'host-beta', hostUrl: 'http://169.254.169.254:11434' }]
      });

    expect(response.status).toBe(200);
    expect(orchestrator.scout).toHaveBeenCalledWith('qwen:7b', [{
      hostId: 'host-beta',
      hostUrl: 'http://localhost:11434'
    }], expect.any(Object));
  });
});

describe('profile completion carries the pin context proposal', () => {
  const contextProposalService = require('../../../src/services/profiler/contextProposalService');
  afterEach(() => clearActiveProfilingState());

  it('computes the proposal once after completion and returns it with the result', async () => {
    contextProposalService.getProposal.mockResolvedValue({ status: 'proposed', offer: true, proposedContext: 98304 });
    activeProfiles.set('done-1', {
      status: 'completed', modelName: 'gemma4:12b', hostId: 'host-beta', startedAt: Date.now(), result: { profile: {} }
    });
    const first = await request(pipelineApp).get('/api/profiler/pipeline/profile/done-1/progress');
    const second = await request(pipelineApp).get('/api/profiler/pipeline/profile/done-1/progress');
    expect(first.body.data.contextProposal).toEqual({ status: 'proposed', offer: true, proposedContext: 98304 });
    expect(second.body.data.contextProposal.proposedContext).toBe(98304);
    expect(contextProposalService.getProposal).toHaveBeenCalledTimes(1);
    expect(contextProposalService.getProposal).toHaveBeenCalledWith({ modelName: 'gemma4:12b', hostId: 'host-beta' });
  });

  it('does not compute a proposal while running and reports an unavailable read', async () => {
    activeProfiles.set('run-1', { status: 'running', modelName: 'gemma4:12b', hostId: 'host-beta', startedAt: Date.now() });
    const running = await request(pipelineApp).get('/api/profiler/pipeline/profile/run-1/progress');
    expect(running.body.data.contextProposal).toBeNull();
    contextProposalService.getProposal.mockRejectedValue(new Error('Host not found'));
    activeProfiles.set('done-2', { status: 'completed', modelName: 'gemma4:12b', hostId: 'host-beta', startedAt: Date.now() });
    const done = await request(pipelineApp).get('/api/profiler/pipeline/profile/done-2/progress');
    expect(done.body.data.contextProposal).toEqual({ status: 'unavailable', offer: false, reason: 'Host not found' });
  });
});

describe('Core launch receipt transport', () => {
  const queueRequestId = '00000000-0000-4000-8000-000000000001';
  beforeEach(() => { clearActiveProfilingState(); jest.clearAllMocks(); });
  afterEach(() => clearActiveProfilingState());

  it('returns a typed no-start verdict only before native admission', async () => {
    hostProfileService.getById.mockResolvedValue({ hostId: 'fixture', hostUrl: 'http://localhost:11434' });
    hostTestService.checkHost.mockResolvedValue({ available: false, error: 'Synthetic offline host' });
    const queueDispatchId = '00000000-0000-4000-8000-000000000002';
    const response = await request(pipelineApp).post('/api/profiler/pipeline/profile-host').send({ hostId: 'fixture', queueRequestId, queueDispatchId });
    expect(response.status).toBe(503);
    expect(response.body.launchReceipt).toMatchObject({ contract: 'agentx.queue-launch/v1', requestId: queueRequestId, kind: 'profiler', outcome: 'not-started' });
    expect(coreApiClient.acquireWorkloadAdmission).not.toHaveBeenCalled();
    expect(activeProfileQueues.size).toBe(0);
    expect(coreApiClient.coreRequest).toHaveBeenCalledWith(`/api/cluster/schedule/work-queue/${queueRequestId}/refused`,
      { method: 'POST', body: JSON.stringify({ dispatchId: queueDispatchId, code: 'LAUNCH_REFUSED', reason: 'Host unreachable: Synthetic offline host' }) });
  });

  it('does not call a conflict with its own running intent a no-start refusal', async () => {
    hostProfileService.getById.mockResolvedValue({ hostId: 'fixture', hostUrl: 'http://localhost:11434' });
    activeProfileQueues.set('original', { hostId: 'fixture', queueRequestId, status: 'running', startedAt: Date.now() });
    const response = await request(pipelineApp).post('/api/profiler/pipeline/profile-host').send({ hostId: 'fixture', queueRequestId });
    expect(response.status).toBe(409);
    expect(response.body.launchReceipt).toBeUndefined();
    expect(coreApiClient.acquireWorkloadAdmission).not.toHaveBeenCalled();
  });
  it('exposes the pre-admission tracker as unconfirmed while inventory is pending', async () => {
    hostProfileService.getById.mockResolvedValue({ hostId: 'fixture', hostUrl: 'http://localhost:11434' });
    let finishProbe;
    hostTestService.checkHost.mockReturnValueOnce(new Promise(resolve => { finishProbe = resolve; }));
    const pending = startProfileHostQueue({ hostId: 'fixture', queueRequestId }).catch(error => error);
    await flushPromises();
    const [[queueId]] = activeProfileQueues;
    const response = await request(pipelineApp).get(`/api/profiler/pipeline/profile-host/${queueId}/progress`);
    expect(response.body.data.launchConfirmed).toBe(false);
    expect(coreApiClient.acquireWorkloadAdmission).not.toHaveBeenCalled();
    finishProbe({ available: false, error: 'Synthetic offline host' });
    expect((await pending).notStarted).toBe(true);
    expect(activeProfileQueues.size).toBe(0);
  });

  it('finds completed and failed trackers by exact identity after a lost launch reply', async () => {
    for (const status of ['completed', 'failed']) {
      activeProfileQueues.set(status, { hostId: 'fixture', queueRequestId, status, startedAt: Date.now(), finishedAt: Date.now() });
    }
    activeProfileQueues.set('foreign', { hostId: 'fixture', queueRequestId: 'foreign', status: 'completed', startedAt: Date.now(), finishedAt: Date.now() });
    const ordinary = await request(pipelineApp).get('/api/profiler/pipeline/profile-host/active');
    expect(ordinary.body.data.active).toEqual([]);
    const exact = await request(pipelineApp).get(`/api/profiler/pipeline/profile-host/active?queueRequestId=${queueRequestId}`);
    expect(exact.body.data.active.map(row => row.queueId).sort()).toEqual(['completed', 'failed']);
    expect((await request(pipelineApp).get('/api/profiler/pipeline/profile-host/active?queueRequestId=invalid')).status).toBe(400);
  });
});

test('a retained terminal Core identity cannot launch another Profiler queue', async () => {
  clearActiveProfilingState(); jest.clearAllMocks();
  const queueRequestId = '00000000-0000-4000-8000-000000000001';
  hostProfileService.getById.mockResolvedValue({ hostId: 'fixture', hostUrl: 'http://localhost:11434' });
  activeProfileQueues.set('original', { hostId: 'fixture', queueRequestId, status: 'completed', startedAt: Date.now(), finishedAt: Date.now() });
  try {
    const response = await request(pipelineApp).post('/api/profiler/pipeline/profile-host').send({ hostId: 'fixture', queueRequestId });
    expect(response.status).toBe(409);
    expect(response.body.launchReceipt).toBeUndefined();
    expect(coreApiClient.acquireWorkloadAdmission).not.toHaveBeenCalled();
    expect(activeProfileQueues.size).toBe(1);
  } finally { clearActiveProfilingState(); }
});
