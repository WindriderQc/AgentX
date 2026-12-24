'use strict';

const mongoose = require('mongoose');
const mongoOptions = require('../../../../shared/testing/mongoOptions');
const { MongoMemoryServer } = require('mongodb-memory-server');

jest.mock('../../../src/clients/coreApiClient', () => ({ getWorkloadRecoveryIdentity: jest.fn() }));

const { getWorkloadRecoveryIdentity } = require('../../../src/clients/coreApiClient');
const BenchmarkAuthorityReconciliation = require('../../../models/BenchmarkAuthorityReconciliation');
const guard = require('../../../src/services/benchmark/workloadAuthorityGuard');

const WORKLOAD = 'judge-batch:batch-1';

function admission(id) {
    return {
        recoveryId: `recovery-${id}`,
        recoveryRequestId: `recovery:${WORKLOAD}`,
        admissionId: `admission-${id}`,
        generation: `generation-${id}`,
        principal: 'benchmark-service'
    };
}

function nativeRelease(id) {
    const { admissionId, generation, principal, recoveryId } = admission(id);
    return {
        coordinationKind: 'workload', released: true, admissionId, generation, principal,
        requestId: WORKLOAD, workloadId: WORKLOAD, kind: 'judge', batchId: 'batch-1',
        hosts: ['http://host:11434'], recoveryRequired: true, recoveryId,
        recoveryGeneration: `recovery-generation-${id}`, recoveryOwnerId: null,
        recoveryState: 'RESTORED', recoveryVersion: 3, cancellation: null,
        recoveryReceipt: { contract: 'agentx.workload-recovery/v1', event: 'authority-restored', workloadId: WORKLOAD },
        releasedAt: '2026-01-01T00:00:00.123Z'
    };
}

async function verifiedGuard(id) {
    getWorkloadRecoveryIdentity.mockReturnValue(admission(id));
    await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, batchId: 'batch-1', phase: 'judge' });
    return guard.verifyWorkloadAuthority(WORKLOAD, { event: 'managed-workload-complete' });
}

async function completeRun(id) {
    getWorkloadRecoveryIdentity.mockReturnValue(admission(id));
    await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, batchId: 'batch-1', phase: 'judge' });
    await guard.verifyWorkloadAuthority(WORKLOAD, { run: id });
    return guard.resolveWorkloadAuthority(WORKLOAD, { released: true, run: id });
}

let mongoServer;

beforeAll(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri(), mongoOptions);
});

afterAll(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
});

afterEach(async () => {
    await BenchmarkAuthorityReconciliation.deleteMany({});
});

describe('workload authority guard', () => {
    test('a release already projected by the reconciler acknowledges the same receipt without rewriting it', async () => {
        await verifiedGuard('a');
        const receipt = nativeRelease('a');
        const recovered = await guard.resolveWorkloadAuthority(WORKLOAD, {
            recovered: true, ...receipt, releasedAt: new Date(receipt.releasedAt)
        });
        await expect(guard.resolveWorkloadAuthority(WORKLOAD, receipt)).resolves.toEqual(recovered);
        expect(await BenchmarkAuthorityReconciliation.findById(recovered._id).lean()).toEqual(recovered);
    });

    test('a resolved workload alone cannot prove a different or incomplete release', async () => {
        await verifiedGuard('a');
        const receipt = nativeRelease('a');
        const resolved = await guard.resolveWorkloadAuthority(WORKLOAD, receipt);
        for (const change of [
            { released: false }, { releasedAt: '2026-01-01T00:00:00.124Z' },
            { generation: 'other' }, { admissionId: 'other' }, { principal: 'other' },
            { workloadId: 'other' }, { requestId: 'other' }, { hosts: ['http://other:11434'] },
            { recoveryId: 'other' }, { recoveryGeneration: 'other' }, { recoveryState: 'UNKNOWN' },
            { recoveryReceipt: { ...receipt.recoveryReceipt, event: 'other' } }
        ]) {
            await expect(guard.resolveWorkloadAuthority(WORKLOAD, { ...receipt, ...change }))
                .rejects.toThrow('could not be projected');
        }
        expect(await BenchmarkAuthorityReconciliation.findById(resolved._id).lean()).toEqual(resolved);
    });

    test('even identical minimal receipts cannot acknowledge a second release', async () => {
        await completeRun('a');
        await expect(guard.resolveWorkloadAuthority(WORKLOAD, { released: true, run: 'a' }))
            .rejects.toThrow('could not be projected');
    });

    test('a stale release cannot resolve the new admission of a rearmed guard', async () => {
        await verifiedGuard('a');
        await guard.resolveWorkloadAuthority(WORKLOAD, nativeRelease('a'));
        const rearmed = await verifiedGuard('b');
        const receipt = nativeRelease('b');
        for (const stale of [nativeRelease('a'), { ...receipt, admissionId: 'admission-a' },
            { ...receipt, generation: 'generation-a' }]) {
            await expect(guard.resolveWorkloadAuthority(WORKLOAD, stale)).rejects.toThrow('could not be projected');
        }
        expect(await BenchmarkAuthorityReconciliation.findById(rearmed._id).lean()).toEqual(rearmed);
        await expect(guard.resolveWorkloadAuthority(WORKLOAD, receipt)).resolves.toMatchObject({ state: 'resolved' });
    });

    test('a second run of the same workload id completes after the first one resolved', async () => {
        await completeRun('a');
        const second = await completeRun('b');

        expect(second).toMatchObject({ state: 'resolved', admissionId: 'admission-b', releaseReceipt: { run: 'b' } });
        expect(await BenchmarkAuthorityReconciliation.countDocuments({ resultId: `workload:${WORKLOAD}` })).toBe(1);
    });

    test('a guard still pending for an earlier admission is not taken over', async () => {
        getWorkloadRecoveryIdentity.mockReturnValue(admission('a'));
        await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, phase: 'judge' });

        getWorkloadRecoveryIdentity.mockReturnValue(admission('b'));
        const guardRecord = await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, phase: 'judge' });

        expect(guardRecord).toMatchObject({ state: 'pending_reconciliation', admissionId: 'admission-a' });
    });

    test('preparing twice for the same admission keeps one pending guard', async () => {
        getWorkloadRecoveryIdentity.mockReturnValue(admission('a'));
        await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, phase: 'judge' });
        const again = await guard.prepareWorkloadAuthority({ workloadId: WORKLOAD, phase: 'judge' });

        expect(again).toMatchObject({ state: 'pending_reconciliation', admissionId: 'admission-a' });
        await expect(guard.verifyWorkloadAuthority(WORKLOAD)).resolves.toMatchObject({ state: 'verified' });
    });
});
