/**
 * Batch stop: durable stop transition, in-flight request abort and
 * authoritative reconciliation from results.
 */

const logger = require('../../../config/logger');
const BenchmarkBatch = require('../../../models/BenchmarkBatch');
const BenchmarkTimelineEntry = require('../../../models/BenchmarkTimelineEntry');
const { abortActiveBatchRequests } = require('./batchOrchestrator');
const { buildIdleCurrentTest } = require('./batchHelpers');
const { getActiveBatchId } = require('./batchActiveState');

const STOPPABLE = ['pending', 'running', 'judging'];

async function stopBatch(batchId, { caller = null, reason = null, confirmCaller = null } = {}) {
    const stoppedAt = new Date();
    const managedLocally = getActiveBatchId() === String(batchId);
    const request = { caller, reason, scope: 'batch', requested_at: stoppedAt, confirmed_caller: confirmCaller };
    // Scope the transition to the caller in the same write as the stop.
    // Older batches have no caller. Only the winning write records provenance.
    const callers = [null];
    if (caller) callers.push(caller);
    if (caller && reason && confirmCaller) callers.push(confirmCaller);
    let batch = await BenchmarkBatch.findOneAndUpdate(
        {
            _id: batchId,
            status: { $in: STOPPABLE },
            control_caller: { $in: callers }
        },
        {
            $set: {
                status: 'stopped',
                stop_request: request,
                judge_status: 'stopped',
                completed_at: stoppedAt,
                last_activity_at: stoppedAt,
                current_test: buildIdleCurrentTest(),
                active_slot: null,
                execution_pid: null
            }
        },
        { returnDocument: 'after' }
    );

    if (!batch) {
        batch = await BenchmarkBatch.findById(batchId);
        if (!batch) {
            throw new Error('Batch not found');
        }
        if (STOPPABLE.includes(batch.status)) {
            const error = Object.assign(new Error('Another caller controls this batch. Confirm the current caller and provide a reason to stop it.'), {
                code: 'BATCH_STOP_CONFIRMATION_REQUIRED', statusCode: 409, controlCaller: batch.control_caller
            });
            logger.warn('Batch stop withheld pending confirmation', { batchId, caller, controlCaller: batch.control_caller });
            throw error;
        }
        if (batch.status === 'stopped') {
            // Safe to repeat: already-aborted controllers are ignored.
            abortActiveBatchRequests(batchId);
        }
        return { batch, alreadyStopped: true, managedLocally };
    }

    abortActiveBatchRequests(batchId);

    await BenchmarkTimelineEntry.create({
        batchId,
        timestamp: stoppedAt,
        event: 'stop_requested',
        success: false,
        error: null,
        details: { ...request, control_caller: batch.control_caller || null }
    }).catch(err => logger.warn('Failed to record batch stop timeline', { batchId, error: err.message }));

    try {
        batch = await batch.reconcileFromResults({ status: 'stopped' });
    } catch (err) {
        // The stop intent is already committed. Reconciliation is valuable,
        // but its failure must never resurrect the runner or turn a successful
        // stop into an HTTP 500.
        logger.warn('Batch stopped but authoritative reconciliation failed', {
            batchId,
            error: err.message
        });
    } finally {
        // Catch a request registered between the durable transition and the
        // first abort pass.
        abortActiveBatchRequests(batchId);
    }
    logger.info('Batch stop accepted', { batchId, ...request, controlCaller: batch.control_caller || null });

    return { batch, alreadyStopped: false, managedLocally };
}

module.exports = { stopBatch };
