'use strict';

const { exactModelNamesMatch, canonicalSha256Digest } = require('../../../../shared/artifactIdentity');
const { claimHostForBenchmark, heartbeatBenchmarkClaim, releaseBenchmarkClaim } = require('../../clients/coreBenchmarkClaims');
const { isSha256Hex } = require('../../clients/coreRuntimeReceipts');

const OWNER = { source: 'grade-replay', owner: 'agentx-benchmark' };
const ESTIMATE_MS = 30 * 60_000;
const HEARTBEAT_MS = 30_000;

function failure(code, retainAdmission = false, cause) {
    return Object.assign(new Error(code, { cause }), { code, retainAdmission });
}

// Core authenticates the complete snapshot. Compare both the declared pin and
// the actual resident at the instant of the claim against the approved profile.
function matchesPin(pref, pin) {
    const snapshot = pref?.benchmarkClaim?.preClaimRuntime;
    const configured = pref?.pinnedModels?.[0];
    const resident = snapshot?.residents?.[0];
    if (!pin || !Number.isSafeInteger(pin.contextSize) || pin.contextSize <= 0
        || pref?.pinnedModels?.length !== 1 || !exactModelNamesMatch(configured?.model, pin.model)
        || configured?.contextSize !== pin.contextSize || snapshot?.exact !== true || !isSha256Hex(snapshot.identityDigest)
        || snapshot?.residents?.length !== 1 || !exactModelNamesMatch(resident?.model, pin.model)
        || resident?.contextLength !== pin.contextSize || resident?.keepAlive !== -1) return false;
    try {
        return canonicalSha256Digest(resident.digest) === canonicalSha256Digest(pin.digest);
    } catch {
        return false;
    }
}

// beginManagedWorkload already owns and renews the exclusive parent admission.
// Only the native host claim is renewed here, and it must drain before Core's
// restore finalizer starts. Never retry an ambiguous mutation in this layer.
async function claimReplayJudge(lifecycle, { host, pin }) {
    const { workloadId, signal } = lifecycle;
    let timer, inFlight, lost, releasePromise;
    let stopped = false;

    function assertAuthority() {
        if (lost) throw lost;
        lifecycle.assertActive();
        if (signal.aborted) throw failure('REPLAY_JUDGE_CLAIM_CANCELLED', true, signal.reason);
    }
    assertAuthority();
    let receipt;
    try {
        receipt = await claimHostForBenchmark(host, workloadId, ESTIMATE_MS, OWNER);
    } catch (error) {
        // Core's client already attempted any applicable fenced cleanup. Only
        // a known preflight failure proves the claim was never submitted.
        const unsent = ['OUTBOUND_REQUEST_TOO_LARGE', 'WORKLOAD_ADMISSION_REQUIRED'].includes(error.code);
        throw failure('REPLAY_JUDGE_CLAIM_FAILED', error.retainAdmission === true || !unsent, error);
    }
    if (receipt?.claimed === false) throw failure('REPLAY_JUDGE_CLAIM_REFUSED');
    if (receipt?.claimed !== true) throw failure('REPLAY_JUDGE_CLAIM_UNCONFIRMED', true);
    const snapshotIdentity = receipt.pref?.benchmarkClaim?.preClaimRuntime?.identityDigest;

    function heartbeat() {
        if (stopped || inFlight) return inFlight;
        inFlight = heartbeatBenchmarkClaim(host, workloadId, ESTIMATE_MS, OWNER)
            .then(result => {
                if (result?.heartbeat !== true) throw failure('REPLAY_JUDGE_CLAIM_LOST', true);
            })
            .catch(error => {
                lost = failure('REPLAY_JUDGE_CLAIM_LOST', true, error);
                clearInterval(timer);
                lifecycle.cancel(lost);
            })
            .finally(() => { inFlight = null; });
        return inFlight;
    }

    async function drain() {
        stopped = true;
        clearInterval(timer);
        await inFlight;
    }

    async function restore() {
        await drain();
        try {
            assertAuthority();
            const result = await releaseBenchmarkClaim(host, workloadId);
            if (result?.released !== true) throw failure('REPLAY_JUDGE_RELEASE_UNCONFIRMED', true);
            return { restored: true, snapshotIdentity };
        } catch (error) {
            error.retainAdmission = true;
            throw error;
        }
    }

    function release() {
        if (stopped && !releasePromise) return Promise.reject(failure('REPLAY_JUDGE_CLAIM_STOPPED', true));
        if (!releasePromise) releasePromise = restore();
        return releasePromise;
    }

    if (!matchesPin(receipt.pref, pin)) {
        await release();
        throw failure('REPLAY_JUDGE_PIN_MISMATCH');
    }
    await heartbeat();
    assertAuthority();
    timer = setInterval(heartbeat, HEARTBEAT_MS);
    timer.unref?.();
    return {
        assertActive() {
            assertAuthority();
            if (stopped) throw failure('REPLAY_JUDGE_CLAIM_STOPPED');
        },
        release,
        drain
    };
}

module.exports = { claimReplayJudge };
