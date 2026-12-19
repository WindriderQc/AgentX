'use strict';

const Authority = require('../../../models/BenchmarkAuthorityReconciliation');
const { getHeavyWork } = require('../../clients/coreHeavyQueue');

const singleHost = (hosts, host) => Array.isArray(hosts) && hosts.length === 1 && hosts[0] === host;
const digest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const present = value => typeof value === 'string' && value.length > 0;

// A closed queue dispatch alone cannot establish that the native owner
// finished. Read the durable workload journal, never a caller-supplied proof.
async function workloadProof(id, host, phase, requireRelease) {
    const record = await Authority.findOne({ resultId: 'workload:' + id }).lean();
    const release = record?.releaseReceipt;
    requireRelease(record?.state === 'resolved' && record.kind === 'workload_invalidation'
        && record.resourceType === 'BenchmarkWorkload' && record.recoveryRequestId === 'recovery:' + id
        && record.phase === phase && record.workloadId === id && record.batchId == null
        && record.resolvedAt && Number.isFinite(Date.parse(record.resolvedAt))
        && release?.released === true && release.coordinationKind === 'workload'
        && release.kind === phase && release.batchId == null && singleHost(release.hosts, host)
        && release.requestId === id && release.workloadId === id
        && release.principal === 'benchmark-service' && record.admissionPrincipal === release.principal
        && present(release.admissionId) && record.admissionId === release.admissionId
        && present(release.generation) && record.admissionGeneration === release.generation
        && present(release.recoveryId) && record.recoveryId === release.recoveryId
        && release.recoveryRequired === true && release.recoveryState === 'RESTORED' && Number.isFinite(Date.parse(release.releasedAt))
        && release.recoveryReceipt?.contract === 'agentx.workload-recovery/v1'
        && release.recoveryReceipt.event === 'authority-restored');
    // Keep only the authority identifiers. The full receipt, including the
    // operator's cancellation reason, stays in the native journal.
    const { admissionId, generation, recoveryId, releasedAt } = release;
    return { record, release: { released: true, workloadId: id, admissionId, generation, recoveryId, releasedAt } };
}

async function failedDispatch(step, host, titlePrefix, requireRelease) {
    const job = await getHeavyWork(step.queueRequestId);
    const proof = job?.releaseReceipt;
    requireRelease(job?.state === 'failed' && job.id === step.queueRequestId && job.key === step.requestId
        && job.dispatchId === step.dispatchId && proof?.operationId === step.dispatchId && proof.state === 'failed'
        && proof.authority === 'operator-attestation' && proof.confirmation === 'EXECUTOR_TERMINATED_AND_RUNTIME_RELEASED'
        && digest(proof.receiptSha256));
    if (titlePrefix) {
        requireRelease(job.kind === 'diagnostic' && job.executor?.mode === 'operator'
            && present(proof.receiptRef) && job.executor.receiptRef === proof.receiptRef
            && singleHost(job.hosts, host) && typeof job.title === 'string'
            && job.title.startsWith(titlePrefix + step.intentHash)
            && (!step.settlement || step.settlement.receiptSha256 === proof.receiptSha256));
    }
    return proof.receiptSha256;
}

module.exports = { workloadProof, failedDispatch };
