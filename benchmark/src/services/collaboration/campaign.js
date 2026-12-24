'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { withRepoAdmission, buildAdmittedCallModel } = require('../qualification/repoLiveAdmission');
const snapshots = require('../benchmark/inferenceContractSnapshot');
const { getModelDigest } = require('../benchmark/modelDigestService');
const Run = require('../../../models/CollaborationRun');
const { verifyReferences, GRADE_TIMEOUT_MS } = require('./tasks');
const { prepareEvaluation, V5, V4, V3, LEGACY } = require('./plan');
const { runEvaluation } = require('./evaluation');

const MODEL_TIMEOUT_MS = 600_000;
const { REQUEST_ID, ACTIVE, StopRequested, checkId, requestHash, released, resumeCheckpoint, status } = require('./control');

function targetOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw new Error('Expected an HTTP(S) service origin');
  return url.origin;
}

// Freeze all phase caps on the same qualified artifact, runtime and context.
async function freezeCalls(plan, { host, model }, session, deps, journal) {
  const calls = new Map();
  const contracts = [];
  for (const cap of new Set(Object.values(plan.caps))) {
    await journal.checkActive();
    await session.assertActive();
    const campaign = await (deps.resolve || snapshots.resolveStandaloneCampaignInferenceContracts)({
      hostGroups: new Map([[host, [model]]]),
      executionConfig: { ...plan.sampling, seed: plan.seed, repeats: plan.repeats,
        response_max_tokens: cap, response_max_tokens_source: 'caller' }
    });
    const config = snapshots.getFrozenModelExecutionConfig(campaign, model, host);
    const runtime = campaign.candidates[0].contract.artifact.runtimeFingerprint;
    if (!campaign.rankable || config.response_max_tokens !== cap || config.think !== false ||
        config.send_think !== true || !config.artifact_digest || !runtime ||
        ['temperature', 'top_p', 'top_k', 'repeat_penalty'].some(k => config[k] !== plan.sampling[k])) {
      throw new Error('Core could not freeze the exact collaboration settings');
    }
    const identity = { digest: config.artifact_digest, runtime, context: config.num_ctx };
    if (contracts.length && fingerprint(identity) !== fingerprint(contracts[0].identity)) {
      throw new Error('Different candidate, runtime or context across strategies');
    }
    contracts.push({ identity, cap, fingerprint: config.inference_contract_fingerprint,
      requestFingerprint: config.inference_contract_request_fingerprint });
    const send = buildAdmittedCallModel({ host, session, timeoutMs: MODEL_TIMEOUT_MS,
      modelConfigs: new Map([[model, config]]), generateImpl: deps.generate,
      assertArtifact: name => (deps.checkDigest || snapshots.assertFrozenArtifactDigest)(campaign, name, host, {
        getModelDigest: async (origin, tag) => {
          const fresh = () => (deps.lookupDigest || getModelDigest)(origin, tag, { refresh: true, signal: session.signal });
          const digest = await fresh();
          if (digest) return digest;
          // Only repeat the read-only metadata lookup. A mismatched digest
          // still fails immediately and no inference is ever retried.
          await session.assertActive();
          return fresh();
        }
      }) });
    calls.set(cap, async ({ messages, seed }, pendingCall, pendingArm) => {
      const reply = await send({ model, messages, seed,
        beforeGenerate: () => journal.dispatch(pendingCall, pendingArm) });
      // Never abort the HTTP request. Only the admitted adapter can prove
      // terminal completion. Discard a stopped answer before parsing or grading.
      await journal.checkActive();
      if (reply.metrics.promptEvalCount != null && reply.metrics.promptEvalCount + cap > config.num_ctx) {
        throw new Error('Input did not leave the full planned output budget');
      }
      return reply;
    });
  }
  return {
    contract: { ...contracts[0].identity, limits: contracts.map(({ identity, ...rest }) => rest) },
    callModel: (request, ...receipt) => calls.get(request.cap)(request, ...receipt)
  };
}

// The CLI owns the database connection across admission, restoration and the
// final receipt. Routes only read these records and never call this function.
async function runCampaign(input, deps = {}) {
  const { model, requestId, resumeFrom, recoverAttempt } = input;
  checkId(requestId);
  if (resumeFrom !== undefined) {
    checkId(resumeFrom);
    if (resumeFrom === requestId) throw new Error('Resume needs a new approved queue request ID');
  }
  if (recoverAttempt !== undefined) {
    checkId(recoverAttempt);
    if (!resumeFrom || [requestId, resumeFrom].includes(recoverAttempt)) {
      throw new Error('Recovery needs a distinct failed attempt and original checkpoint');
    }
  }
  if (typeof model !== 'string' || !model.trim() || model.length > 200 || /\s/.test(model)) {
    throw new Error('A single candidate from the approved Benchmark plan is required');
  }
  const core = targetOrigin(input.core);
  const host = targetOrigin(input.host);
  const claimId = 'collaboration-' + requestId;
  const runs = deps.runs || Run;
  const existing = await runs.findById(requestId).lean();
  const source = !existing && resumeFrom ? await runs.findById(resumeFrom).select('plan.protocol').lean() : null;
  // Never mix early selection and always-synthesize trials in one journal.
  const priorProtocol = (existing || source)?.plan?.protocol;
  const { plan, tasks } = prepareEvaluation(input, priorProtocol === V5 ? V5 : undefined);
  const request = { plan, model, host, core, resumeFrom, recoverAttempt };
  const requestFingerprint = requestHash(request);
  function replay(existing) {
    // A retry of an old command must still read its original receipt. Never
    // interpret it as permission to run a new protocol under an existing ID.
    const old = existing.plan;
    // v4 used the current repair prompts. Earlier repairs have distinct
    // fixture fingerprints. Always check the stored request in its own protocol.
    const previousRepair = plan.suite === 'repo' && [V3, V4].includes(old?.protocol);
    const legacyMatch = !resumeFrom && (previousRepair || LEGACY.includes(old?.protocol))
      && ['suite', 'tokens', 'seats', 'repeats', 'seed'].every(key => old[key] === plan[key])
      && fingerprint(old.tasks) === fingerprint(tasks.map(task => {
        if (old.protocol === V4) return { id: task.id, fingerprint: task.fingerprint };
        const earlier = old.protocol === V3 ? task.v3Fingerprint : task.legacyFingerprint;
        return { id: task.id, fingerprint: earlier ?? task.fingerprint };
      }))
      && existing.requestFingerprint === fingerprint({ plan: old, model, host, core });
    if (!legacyMatch && existing.requestFingerprint !== requestFingerprint) throw new Error('Request ID belongs to a different plan');
    return { id: requestId, status: existing.status, replayed: true, protocol: old.protocol,
      ...(existing.status === 'completed' ? { report: existing.report } : {}) };
  }
  if (existing) return replay(existing);
  const prior = resumeFrom && await resumeCheckpoint(resumeFrom, request, runs);
  const carriedCalls = prior?.progress.carriedCalls ?? 0;
  verifyReferences(tasks);
  if (prior) await runs.createIndexes();
  // A competing insert loses the unique _id race before obtaining any claim.
  try {
    await runs.create({ _id: requestId, model, host, plan, requestFingerprint, status: 'preparing',
      controlVersion: 1, ...(prior && { resumeFrom, recoverAttempt, carriedCalls, rows: prior.rows, contract: prior.contract }) });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const winner = await runs.findById(requestId).lean();
    if (!winner) throw new Error('Checkpoint already has a successor. Check its request ID.');
    return replay(winner);
  }
  const identity = { _id: requestId, requestFingerprint };
  const filter = { ...identity, status: { $in: [...ACTIVE, 'finishing', 'stopping'] } };
  const checkActive = async () => {
    const run = await runs.findOne(identity).select('status').lean();
    if (run?.status === 'stopping') throw new StopRequested();
    if (!ACTIVE.includes(run?.status)) throw new Error('Collaboration journal is no longer active');
  };
  const save = async (update, expected = {}) => {
    const result = await runs.updateOne({ ...filter, ...expected }, update);
    if (result.matchedCount !== 1) {
      await checkActive();
      throw new Error('Collaboration journal changed unexpectedly');
    }
  };
  const running = { status: 'running' };
  const journal = {
    checkActive,
    dispatch: (pendingCall, pendingArm) => save({
      $set: { pendingCall, pendingArm }, $inc: { callsStarted: 1 }
    }, running)
  };
  let release;
  try {
    const result = await withRepoAdmission({
      core, host, claimId, source: 'collaboration-evaluation',
      modelTimeoutMs: MODEL_TIMEOUT_MS, gradeTimeoutMs: GRADE_TIMEOUT_MS
    }, async session => {
      try {
        const { contract, callModel } = await freezeCalls(plan, { host, model }, session, deps, journal);
        if (prior?.contract && fingerprint(prior.contract) !== fingerprint(contract)) {
          throw new Error('Resume requires the original frozen inference contract');
        }
        await save({ $set: { status: 'running', contract } }, { status: 'preparing' });
        return await runEvaluation({ plan, tasks, callModel, checkActive, initialRows: prior?.rows,
          // The last arm and closing the stop window are a single write.
          onArm: (row, final) => save({
            $push: { rows: row }, $unset: { pendingCall: 1, pendingArm: 1 },
            ...(final && { $set: { status: 'finishing' } })
          }, running)
        });
      } catch (error) {
        if (!(error instanceof StopRequested) || error.retainAdmission) throw error;
        // Normal return keeps the final ownership check and native releases.
        return { stopped: true };
      }
    }, {
      ...deps.admission,
      connectDB: async () => {}, disconnectDB: async () => {},
      async onReleased(receipts) {
        release = receipts;
        await save({ $set: { release } });
      }
    });
    if (result.stopped) {
      if (!released({ _id: requestId, host, release })) {
        throw Object.assign(new Error('Missing exact owner stop releases'), { retainAdmission: true });
      }
      await save({ $set: { status: 'stopped', completedAt: new Date() } }, { status: 'stopping' });
      return status(requestId, runs);
    }
    await save({ $set: { report: result.report, status: 'completed', completedAt: new Date() } },
      { status: 'finishing', callsStarted: result.report.execution.calls - carriedCalls, pendingCall: { $exists: false } });
    return { id: requestId, status: 'completed', protocol: plan.protocol, report: result.report };
  } catch (error) {
    release ||= error.releaseReceipts || error.releaseError?.releaseReceipts;
    await runs.updateOne(filter, { $set: {
      status: error.retainAdmission ? 'reconcile' : 'failed', ...(release ? { release } : {})
    } });
    throw error;
  }
}

module.exports = { runCampaign, REQUEST_ID };
