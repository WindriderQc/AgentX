'use strict';
const crypto = require('node:crypto');
const HostProfile = require('../../../models/HostProfile');
const hostProfileService = require('./hostProfileService');
const { getWorkloadRecoveryIdentity } = require('../../clients/coreApiClient');
const { withMutationJournal } = require('./profilerMutationObservation');
const { createProfileCancellation } = require('./profileCancellation');
const journals = new WeakMap();

function journalError(message, code = 'PROFILER_RUN_JOURNAL_LOST') {
  return Object.assign(new Error(message), { code, retainAdmission: true });
}
async function createRunJournal(lease, { hostId, hostUrl, modelName }) {
  lease.assertActive();
  const identity = getWorkloadRecoveryIdentity(lease.operationId);
  if (!identity?.recoveryId || !identity?.recoveryRequestId) throw journalError('Profiler run requires durable Core recovery identity');
  const proof = lease.authorityProof();
  const ownerId = `profiler-run:${process.pid}:${crypto.randomUUID()}`;
  const ownerEpoch = crypto.randomUUID();
  const reconciliation = { state: 'prepared', operation: 'profile_run', operationId: lease.operationId,
    workloadId: lease.operationId, admissionId: proof.admissionId, admissionGeneration: proof.generation,
    admissionPrincipal: proof.principal, recoveryId: identity.recoveryId, recoveryRequestId: identity.recoveryRequestId,
    ownerId, ownerEpoch, ownerClaimedAt: new Date(), model: modelName, startedAt: new Date(),
    pendingRequests: 0, serverTerminalObserved: true, serverTerminalAt: new Date(),
    reason: 'No profile runtime request dispatched yet' };
  await hostProfileService.upsertAuthority({ hostId, hostUrl, reconciliation }, {
    authorityService: 'profiler-profile', authorityProof: proof, signal: lease.signal,
    assertAuthorityActive: lease.assertActive,
    authorityFilter: { $or: [
      { 'reconciliation.state': 'resolved' },
      { 'reconciliation.state': { $exists: false } }
    ] } });
  const filter = { hostId, 'reconciliation.operationId': lease.operationId,
    'reconciliation.admissionGeneration': proof.generation,
    'reconciliation.ownerId': ownerId, 'reconciliation.ownerEpoch': ownerEpoch,
    'reconciliation.state': { $ne: 'resolved' } };
  let uncertain = false;
  let sequence = 0;
  const tickets = new Map();
  let tail = Promise.resolve();
  let cancellation = null;
  let deadlineUnproven = null;
  // The first UNKNOWN outcome stops the run: every later request would be
  // refused anyway, and the host stays quarantined until restart attestation.
  function stopRun(cause) {
    cancellation?.stop(Object.assign(journalError(
      'A profiler request has no terminal receipt; the profile stopped at the first unknown outcome',
      'PROFILER_MUTATION_OUTCOME_UNKNOWN'), { cause }));
  }
  async function update(fields, requireLease = true) {
    if (requireLease) lease.assertActive();
    const result = await HostProfile.updateOne(filter, { $set: Object.fromEntries(
      Object.entries(fields).map(([key, value]) => [`reconciliation.${key}`, value])) },
    requireLease ? { signal: lease.signal } : {});
    if (result.matchedCount !== 1) throw journalError('Profiler journal writer epoch was replaced');
    if (requireLease) lease.assertActive();
  }
  function ordered(operation) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  }
  async function settleTicket(ticket, fields = {}, requireLease = true) {
    const remaining = tickets.size - 1;
    const terminal = remaining === 0 && !uncertain;
    await update({ pendingRequests: remaining, serverTerminalObserved: terminal,
      serverTerminalAt: terminal ? new Date() : null, ownerClaimedAt: new Date(),
      ...(!uncertain && { reason: terminal ? null : 'Runtime request dispatched; terminal receipt pending' }),
      ...fields }, requireLease);
    tickets.delete(ticket);
    cancellation?.settle(ticket);
  }
  // An operator cancel aborted the pending request: it becomes terminal only
  // with the runtime's stop proof, otherwise it stays UNKNOWN as before.
  async function settleCancelAbort(ticket, error) {
    const result = await cancellation.resolveAbort(ticket);
    if (result.proven) {
      await settleTicket(ticket, { cancelAbort: { proven: true, receipt: result.receipt } }, false);
      error.cancelAbortReceipt = result.receipt;
      return;
    }
    uncertain = true;
    error.cancelStopUnproven = true;
    error.message = `${error.message}; ${result.reason}. The request stays UNKNOWN until a runtime restart attestation`;
    await update({ cancelAbort: { proven: false, reason: result.reason, evidence: result.evidence } }, false);
  }
  // A request deadline expired and the tracker aborted it: it is terminal (a
  // measured timeout) only with the same stop proof, otherwise UNKNOWN.
  async function settleDeadlineAbort(ticket, error) {
    await update({ reason: 'Request deadline expired; aborted, awaiting runtime stop proof' }, false);
    const result = await cancellation.resolveAbort(ticket);
    if (result.proven) {
      await settleTicket(ticket, { deadlineAbort: { proven: true, receipt: result.receipt } }, false);
      error.stopProof = result.receipt;
      error.message = `${error.message}; Ollama confirmed the request stopped (${result.receipt.outcome})`;
      return;
    }
    uncertain = true;
    deadlineUnproven = result.reason;
    error.deadlineStopUnproven = true;
    error.retainAdmission = true;
    error.message = `${error.message}; ${result.reason}. The request stays UNKNOWN until a runtime restart attestation`;
    stopRun(error);
    await update({ state: 'unknown', serverTerminalObserved: false, reason: 'PROFILE_DEADLINE_STOP_UNPROVEN',
      deadlineAbort: { proven: false, reason: result.reason, evidence: result.evidence } }, false);
  }
  const journal = {
    stageAuthority: {
      ownerEpoch, workloadId: lease.operationId,
      async assertSettled() {
        lease.assertActive();
        cancellation?.assertNotCancelled();
        if (uncertain || tickets.size) throw journalError('A Full stage still has an outstanding request');
        const current = await HostProfile.exists({ ...filter, 'reconciliation.pendingRequests': 0,
          'reconciliation.serverTerminalObserved': true }).setOptions({ signal: lease.signal });
        if (!current) throw journalError('Full stage writer or terminal receipt changed');
        lease.assertActive();
      }
    },
    hostId,
    heartbeat: () => update({ ownerClaimedAt: new Date() }),
    async beforeMutation(request = null) {
      await lease.assertDispatchActive();
      return ordered(async () => {
        cancellation?.assertNotCancelled();
        const peer = tickets.values().next().value;
        const explicitPair = tickets.size === 1 && request?.pair && request.pair === peer?.pair
          && (request.hostUrl !== peer.hostUrl || request.model !== peer.model);
        if (uncertain || (tickets.size && !explicitPair)) {
          throw journalError('Prior profiler request has no terminal receipt', 'PROFILER_MUTATION_OUTCOME_UNKNOWN');
        }
        const ticket = ++sequence;
        await update({ state: 'mutating', pendingRequests: tickets.size + 1, serverTerminalObserved: false,
          serverTerminalAt: null, ownerClaimedAt: new Date(), reason: 'Runtime request dispatched; terminal receipt pending' });
        tickets.set(ticket, request);
        cancellation?.track(ticket, request);
        return ticket;
      });
    },
    requestControl: ticket => cancellation?.requestControl(ticket) ?? null,
    completeMutation(ticket) {
      return ordered(async () => {
        if (!tickets.has(ticket)) throw journalError('Profiler terminal receipt does not match the pending request');
        await settleTicket(ticket);
      });
    },
    unknownMutation(ticket, error) {
      return ordered(async () => {
        cancellation?.disarm(ticket);
        if (!uncertain && error?.deadlineAbort === true && tickets.has(ticket) && cancellation?.isExpiredTicket(ticket)) {
          await settleDeadlineAbort(ticket, error);
          return;
        }
        if (!uncertain && error?.code === 'PROFILE_CANCELLED' && cancellation?.isAbortedTicket(ticket)) {
          await update({ reason: 'Profile cancel aborted the request; awaiting runtime stop proof' }, false);
          await settleCancelAbort(ticket, error);
          return;
        }
        uncertain = true;
        stopRun(error);
        await update({ state: 'unknown', serverTerminalObserved: false,
          reason: error?.code || 'Profiler request terminality unknown' }, false);
      });
    },
    async run(operation, modelName, { cancellation: runCancellation = null } = {}) {
      // Without an operator cancel the run still owns its request deadlines.
      cancellation = runCancellation || createProfileCancellation({ hostUrl });
      try {
        await update({ model: modelName, ownerClaimedAt: new Date() });
        // The operation may combine this signal with its own to stop at the first UNKNOWN.
        const result = await withMutationJournal(journal, () => operation(cancellation.signal));
        if (tickets.size || uncertain) throw journalError('Profiler request terminality remains unknown', 'PROFILER_MUTATION_OUTCOME_UNKNOWN');
        await update({ state: 'pending_reconciliation', reason: 'Profile requests settled; exact host restoration pending' });
        return result;
      } catch (cause) {
        // A fail-fast probe may surface its original deadline error directly.
        // The journal already stopped the run with the authoritative UNKNOWN.
        const stopped = cancellation.signal.reason;
        const error = deadlineUnproven && stopped?.cause === cause ? stopped : cause;
        if (deadlineUnproven && !error.deadlineStopUnproven) {
          error.deadlineStopUnproven = true;
          error.message = `${error.message}: a request deadline expired and Ollama did not confirm the aborted request stopped (${deadlineUnproven}). It stays UNKNOWN until a runtime restart attestation`;
        }
        if (tickets.size || uncertain || error.retainAdmission || lease.signal.aborted) {
          uncertain = true;
          await update({ state: 'unknown', serverTerminalObserved: false,
            reason: error.cancelStopUnproven ? 'PROFILE_CANCEL_STOP_UNPROVEN'
              : error.deadlineStopUnproven ? 'PROFILE_DEADLINE_STOP_UNPROVEN' : error.code || 'Profiler interrupted' }, false);
          error.retainAdmission = true;
          await lease.abandon(error);
        } else await update({ state: 'pending_reconciliation', reason: 'Profile ended; acknowledged runtime requests require restoration' });
        throw error;
      } finally {
        cancellation = null;
      }
    },
    async beforeWorkloadRelease(result) {
      if (tickets.size || uncertain || result.failed) throw journalError('Profiler cannot release before exact restoration');
      await update({ state: 'verified', reason: null, releaseReceipt: result, lastObservedAt: new Date() });
    },
    afterWorkloadRelease: releaseReceipt => update({ state: 'resolved', reason: null, resolvedAt: new Date(),
      releaseReceipt, ownerId: null, ownerEpoch: null, ownerClaimedAt: null }, false),
  };
  lease.attachReconciliation(journal);
  return journal;
}
async function journalFor(lease, host) {
  let byHost = journals.get(lease);
  if (!byHost) { byHost = new Map(); journals.set(lease, byHost); }
  if (!byHost.has(host.hostId)) byHost.set(host.hostId, await createRunJournal(lease, host));
  return byHost.get(host.hostId);
}
async function prepareProfilerRunJournals(lease, hosts, modelName) {
  for (const host of hosts) await journalFor(lease, { ...host, modelName });
}
async function runJournaledProfile(lease, host, operation, options = {}) {
  return (await journalFor(lease, host)).run(operation, host.modelName, options);
}
module.exports = { runJournaledProfile, createRunJournal, prepareProfilerRunJournals };
