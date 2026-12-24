'use strict';

const HostPreference = require('../../models/HostPreference');
const RuntimeCoordination = require('../../models/RuntimeCoordination');
const service = require('../../src/services/runtimeCoordinationService');

const host = 'http://daily:11434';
const cpu = 'http://daily:11435';
const alias = 'http://alias:11434';
const judge = { host, model: 'resident', numCtx: 32768 };
const request = { principal: 'benchmark-service', requestId: 'launch', workloadId: 'batch',
  kind: 'benchmark', hosts: [host, cpu] };
const shared = { ...request, sharedHosts: [host], judges: [judge] };
const blocked = { acquired: false, code: 'BENCHMARK_HOST_PROTECTED' };

describe('protected benchmark hosts at Core admission', () => {
  const saved = process.env;
  beforeEach(async () => {
    process.env = { ...saved, AGENTX_BENCHMARK_PROTECTED_HOSTS: 'http://DAILY:11434/',
      AGENTX_RUNTIME_RESOURCES_JSON: JSON.stringify([{ id: 'device', endpoints: [host, alias] }]) };
    await RuntimeCoordination.deleteMany({});
    await HostPreference.collection.insertOne({ hostUrl: host, pinnedModels: [{ model: 'resident', contextSize: 32768 }] });
  });
  afterEach(async () => {
    process.env = saved;
    await RuntimeCoordination.deleteMany({});
    await HostPreference.deleteMany({ hostUrl: host });
  });

  test.each([
    ['exclusive target', request],
    ['cloud batch with exclusive judge', { ...request, kind: 'benchmark-cloud' }],
    ['unknown judge', { ...shared, judges: [] }],
    ['other model', { ...shared, judges: [{ ...judge, model: 'other' }] }],
    ['smaller window', { ...shared, judges: [{ ...judge, numCtx: 8192 }] }],
    ['second incompatible judge', { ...shared, judges: [judge, { ...judge, numCtx: 8192 }] }],
    ['alias of the device', { ...request, hosts: [alias] }],
    ['sharing revoked by physical overlap', { ...shared, hosts: [host, alias] }]
  ])('rejects %s without reserving any host', async (_case, input) => {
    await expect(service.acquireWorkload(input)).resolves.toMatchObject(blocked);
    expect(await RuntimeCoordination.countDocuments({ 'workloads.0': { $exists: true } })).toBe(0);
    await expect(service.acquireWorkload({ ...request, hosts: [cpu] })).resolves.toMatchObject({ acquired: true });
  });

  test.each([
    ['shared pin', shared],
    ['second reserved endpoint', { ...request, hosts: ['http://voice:11434'] }],
    ['shared alias', { ...shared, hosts: [alias], sharedHosts: [alias], judges: [{ ...judge, host: alias }] }],
    ['secondary judge', { ...request, hosts: [cpu], judges: [judge] }],
    ['judge workload', { ...request, kind: 'judge' }],
    ['recovery with a new identity', { ...request, kind: 'judge-recovery' }],
    ['qualification', { ...request, kind: 'tool-capability-qualification' }]
  ])('reserved mode keeps %s off the conversation and speech GPUs', async (_case, input) => {
    process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS += ',http://voice:11434';
    process.env.AGENTX_BENCHMARK_PROTECTED_MODE = 'reserved';
    await expect(service.acquireWorkload(input)).resolves.toMatchObject(blocked);
    expect(await RuntimeCoordination.countDocuments({ 'workloads.0': { $exists: true } })).toBe(0);
    await expect(service.acquireWorkload({ ...request, hosts: [cpu] })).resolves.toMatchObject({ acquired: true });
    await expect(service.acquireInference({ principal: 'conversation', requestId: 'voice-turn', host,
      model: judge.model, runtimeOptions: { num_ctx: judge.numCtx } })).resolves.toMatchObject({ acquired: true });
  });

  test('an exact shared judge can coexist with a normal turn but cannot claim the host', async () => {
    const receipt = await service.acquireWorkload(shared);
    expect(receipt).toMatchObject({ acquired: true, sharedHosts: [host] });
    const proof = { id: receipt.admissionId, generation: receipt.generation,
      principal: request.principal, workloadId: request.workloadId, host };
    await expect(service.assertWorkloadAdmission(proof)).resolves.toMatchObject({ admitted: true });
    await expect(service.assertWorkloadAdmission({ ...proof, requireReserved: true })).resolves.toMatchObject({ admitted: false });
    await expect(service.assertWorkloadAdmission({ ...proof, host: cpu, requireReserved: true })).resolves.toMatchObject({ admitted: true });
    await expect(service.acquireInference({ principal: 'conversation', requestId: 'turn', host,
      model: judge.model, runtimeOptions: { num_ctx: judge.numCtx } })).resolves.toMatchObject({ acquired: true });
  });

  test('does not strand an existing owner or relax non-benchmark policy', async () => {
    delete process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS;
    const receipt = await service.acquireWorkload(request);
    expect(receipt.acquired).toBe(true);
    process.env.AGENTX_BENCHMARK_PROTECTED_HOSTS = host;
    await expect(service.acquireWorkload(request)).resolves.toMatchObject({
      acquired: true, idempotent: true, admissionId: receipt.admissionId
    });
    await expect(service.release('workload', { id: receipt.admissionId, generation: receipt.generation,
      principal: request.principal })).resolves.toMatchObject({ released: true });
    await expect(service.acquireWorkload({ ...request, requestId: 'new' })).resolves.toMatchObject(blocked);
    await expect(service.acquireWorkload({ ...request, requestId: 'other', kind: 'image' }))
      .resolves.toMatchObject({ acquired: true });
  });
});
