'use strict';

jest.mock('../../../src/services/profiler/hostRuntimeSettingsService', () => ({ syncHostRuntimeSettings: jest.fn(async () => ({ synced: false })) }));

jest.mock('../../../src/clients/coreApiClient', () => ({ getModelRegistryByName: jest.fn() }));
jest.mock('../../../src/services/benchmark/modelDigestService', () => ({ getModelDigest: jest.fn() }));
jest.mock('../../../src/services/profiler/hostProfileService', () => ({ getById: jest.fn() }));
jest.mock('../../../src/clients/ollamaClient', () => ({
  getVersion: jest.fn(),
  listModels: jest.fn(),
  listRunning: jest.fn()
}));

const { getModelRegistryByName } = require('../../../src/clients/coreApiClient');
const { getModelDigest } = require('../../../src/services/benchmark/modelDigestService');
const hostProfiles = require('../../../src/services/profiler/hostProfileService');
const { syncHostRuntimeSettings } = require('../../../src/services/profiler/hostRuntimeSettingsService');
const ollama = require('../../../src/clients/ollamaClient');
const {
  resolveArtifactIdentity,
  resolveRuntimeArtifactReceipt,
  runtimeReceiptMatchesProfile
} = require('../../../src/services/profiler/artifactIdentityService');

const HOST_URL = 'http://host-a:11434';
const RAW_DIGEST = 'a'.repeat(64);
const EXACT_DIGEST = `sha256:${RAW_DIGEST}`;

describe('profiler artifact identity service', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    getModelDigest.mockResolvedValue('sha256:exact');
    hostProfiles.getById.mockResolvedValue({
      hostId: 'host-a',
      hostUrl: HOST_URL,
      gpu: { model: 'GPU', vramTotalMiB: 24576 },
      ollama: { version: '1.0.0', backend: 'cuda' }
    });
    getModelRegistryByName.mockResolvedValue({
      _id: 'registry-a',
      modelName: 'owner/model:8b-q4',
      installations: [{
        hostUrl: HOST_URL,
        digest: 'sha256:exact',
        status: 'active',
        isActive: true
      }]
    });
  });

  it('qualifies the exact tag against the host installation digest', async () => {
    const identity = await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', `${HOST_URL}/`);
    expect(getModelRegistryByName).toHaveBeenCalledWith('owner/model:8b-q4', { host: HOST_URL });
    expect(identity).toMatchObject({
      model: 'owner/model:8b-q4',
      hostId: 'host-a',
      hostUrl: HOST_URL,
      digest: 'sha256:exact',
      registryDigest: 'sha256:exact',
      registryQualified: true
    });
    expect(identity.runtimeFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it('refreshes runtime observations for a Full measurement even inside the settings sync interval', async () => {
    await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL, { refreshRuntimeSettings: true });
    expect(syncHostRuntimeSettings).toHaveBeenCalledWith({ hostId: 'host-a', hostUrl: HOST_URL }, { force: true });
  });

  it('carries the installed Ollama version outside the runtime fingerprint (#908)', async () => {
    const service = require('../../../src/services/profiler/artifactIdentityService');
    service._resetVersionCacheForTests();
    ollama.getVersion.mockResolvedValueOnce({ version: '0.34.4' });
    const before = await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL);
    ollama.getVersion.mockResolvedValueOnce({ version: '0.40.8' });
    const after = await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL);
    expect(before.runtime).toMatchObject({ ollamaVersion: '0.34.4', gpuDriver: null });
    expect(after.runtime).toMatchObject({ ollamaVersion: '0.40.8' });
    expect(after.runtimeFingerprint).toBe(before.runtimeFingerprint);
  });

  it('records observed drivers on new measurement artifacts without re-keying historical identities', async () => {
    const profile = { hostId: 'host-a', hostUrl: HOST_URL,
      gpus: [{ index: 0, uuid: 'GPU-A', model: 'Synthetic GPU', vramTotalMiB: 24576, driver: null }] };
    hostProfiles.getById.mockResolvedValue(profile);
    const before = await resolveArtifactIdentity('synthetic-artifact', 'host-a', HOST_URL, { requireRegistry: false });
    hostProfiles.getById.mockResolvedValue({ ...profile, gpuDriverObservation: {
      gpus: [{ ...profile.gpus[0], driver: '580.95.05' }], observedAt: new Date(Date.now() - 1000), staleAfterMs: 90000, status: 'observed', source: 'agentx-data'
    } });
    const after = await resolveArtifactIdentity('synthetic-artifact', 'host-a', HOST_URL, { requireRegistry: false });
    expect(after.runtime.gpuDriver).toBe('580.95.05');
    expect(after.runtimeFingerprint).toBe(before.runtimeFingerprint);
    expect(before.runtime.gpuDriver).toBeNull();
  });

  it('reads the version from a short cache for dashboards and live for measurements', async () => {
    const service = require('../../../src/services/profiler/artifactIdentityService');
    service._resetVersionCacheForTests();
    ollama.getVersion.mockResolvedValue({ version: '0.40.8' });
    await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL, { refresh: false });
    await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL, { refresh: false });
    expect(ollama.getVersion).toHaveBeenCalledTimes(1);
    await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL, { refresh: true });
    expect(ollama.getVersion).toHaveBeenCalledTimes(2);
  });

  it('keeps identity resolution working when the version cannot be read', async () => {
    const service = require('../../../src/services/profiler/artifactIdentityService');
    service._resetVersionCacheForTests();
    ollama.getVersion.mockRejectedValueOnce(new Error('connection refused'));
    const identity = await resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL);
    expect(identity.registryQualified).toBe(true);
    expect(identity.runtime.ollamaVersion).toBeNull();
  });

  it('does not borrow registry identity from a different namespace', async () => {
    getModelRegistryByName.mockResolvedValue({
      modelName: 'ax/owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: 'sha256:exact', isActive: true }]
    });

    await expect(resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL))
      .rejects.toThrow(/registry is missing or stale/i);
  });

  it('rejects registry digest drift', async () => {
    getModelRegistryByName.mockResolvedValue({
      modelName: 'owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: 'sha256:old', isActive: true }]
    });

    await expect(resolveArtifactIdentity('owner/model:8b-q4', 'host-a', HOST_URL))
      .rejects.toThrow(/registry is missing or stale/i);
  });

  it('publishes a fresh canonical runtime receipt entirely from live server evidence', async () => {
    getModelDigest.mockResolvedValue(RAW_DIGEST);
    getModelRegistryByName.mockResolvedValue({
      _id: 'registry-a',
      modelName: 'owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: EXACT_DIGEST, status: 'active', isActive: true }]
    });
    ollama.listModels.mockResolvedValue({
      models: [{ name: 'owner/model:8b-q4', digest: RAW_DIGEST, size: 9_000_000_000 }]
    });
    ollama.listRunning.mockResolvedValue({
      models: [{
        name: 'owner/model:8b-q4',
        digest: RAW_DIGEST,
        size: 8_500_000_000,
        size_vram: 8_500_000_000,
        context_length: 32_768
      }]
    });
    ollama.getVersion.mockResolvedValue({ version: '0.11.10' });

    const receipt = await resolveRuntimeArtifactReceipt(
      'owner/model:8b-q4',
      'host-a',
      HOST_URL,
      { observedAt: '2026-09-04T18:00:00.000Z' }
    );

    expect(receipt).toMatchObject({
      contract: 'agentx.runtime-artifact-identity/v1',
      model: 'owner/model:8b-q4',
      tag: 'owner/model:8b-q4',
      hostId: 'host-a',
      hostUrl: HOST_URL,
      digest: EXACT_DIGEST,
      artifactSize: 9_000_000_000,
      residentSize: 8_500_000_000,
      sizeVram: 8_500_000_000,
      fullVram: true,
      contextLength: 32_768,
      runtimeVersion: '0.11.10',
      freshness: { state: 'fresh', observedAt: '2026-09-04T18:00:00.000Z' },
      provenance: { authority: 'agentx-product-benchmark', mode: 'live_server_observation' }
    });
    expect(receipt.runtimeFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(receipt.receiptId).toMatch(/^[a-f0-9]{64}$/);
    expect(runtimeReceiptMatchesProfile(receipt, {
      modelName: 'owner/model:8b-q4',
      hostId: 'host-a',
      artifact: {
        model: 'owner/model:8b-q4',
        hostId: 'host-a',
        hostUrl: HOST_URL,
        digest: EXACT_DIGEST
      },
      profile: { recommendedInteractiveContext: 32_768 }
    }, { now: '2026-09-04T18:00:15.000Z' })).toBe(true);
  });

  it('rejects an old resident blob after the installed tag is repointed', async () => {
    getModelDigest.mockResolvedValue(EXACT_DIGEST);
    getModelRegistryByName.mockResolvedValue({
      modelName: 'owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: EXACT_DIGEST, isActive: true }]
    });
    ollama.listModels.mockResolvedValue({
      models: [{ name: 'owner/model:8b-q4', digest: EXACT_DIGEST, size: 9_000_000_000 }]
    });
    ollama.listRunning.mockResolvedValue({
      models: [{
        name: 'owner/model:8b-q4', digest: `sha256:${'b'.repeat(64)}`,
        size: 8_500_000_000, size_vram: 8_500_000_000, context_length: 32_768
      }]
    });
    ollama.getVersion.mockResolvedValue({ version: '0.11.10' });

    await expect(resolveRuntimeArtifactReceipt('owner/model:8b-q4', 'host-a', HOST_URL))
      .rejects.toThrow(/resident runtime.*same digest/i);
  });

  it('fails closed when residency cannot prove live VRAM and context', async () => {
    getModelDigest.mockResolvedValue(EXACT_DIGEST);
    getModelRegistryByName.mockResolvedValue({
      modelName: 'owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: EXACT_DIGEST, isActive: true }]
    });
    ollama.listModels.mockResolvedValue({
      models: [{ name: 'owner/model:8b-q4', digest: EXACT_DIGEST, size: 9_000_000_000 }]
    });
    ollama.listRunning.mockResolvedValue({ models: [] });
    ollama.getVersion.mockResolvedValue({ version: '0.11.10' });

    await expect(resolveRuntimeArtifactReceipt('owner/model:8b-q4', 'host-a', HOST_URL))
      .rejects.toThrow(/not resident/i);
  });

  it('refuses a receipt when residency or context changes across the bounded double-read', async () => {
    getModelDigest.mockResolvedValue(EXACT_DIGEST);
    getModelRegistryByName.mockResolvedValue({
      _id: 'registry-a',
      modelName: 'owner/model:8b-q4',
      installations: [{ hostUrl: HOST_URL, digest: EXACT_DIGEST, isActive: true }]
    });
    ollama.listModels.mockResolvedValue({
      models: [{ name: 'owner/model:8b-q4', digest: EXACT_DIGEST, size: 9_000_000_000 }]
    });
    ollama.listRunning
      .mockResolvedValueOnce({
        models: [{
          name: 'owner/model:8b-q4', digest: EXACT_DIGEST,
          size: 8_500_000_000, size_vram: 8_500_000_000, context_length: 32_768
        }]
      })
      .mockResolvedValueOnce({
        models: [{
          name: 'owner/model:8b-q4', digest: EXACT_DIGEST,
          size: 8_500_000_000, size_vram: 8_500_000_000, context_length: 65_536
        }]
      });
    ollama.getVersion.mockResolvedValue({ version: '0.11.10' });

    await expect(resolveRuntimeArtifactReceipt('owner/model:8b-q4', 'host-a', HOST_URL))
      .rejects.toThrow(/changed while.*observed/i);
  });
});
