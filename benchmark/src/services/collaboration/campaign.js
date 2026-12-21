'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { withRepoAdmission, buildAdmittedCallModel } = require('../qualification/repoLiveAdmission');
const snapshots = require('../benchmark/inferenceContractSnapshot');
const { getModelDigest } = require('../benchmark/modelDigestService');
const Run = require('../../../models/CollaborationRun');
const { verifyReferences, GRADE_TIMEOUT_MS } = require('./tasks');
const { prepareEvaluation, V4, V3, LEGACY } = require('./plan');
const { runEvaluation } = require('./evaluation');

const MODEL_TIMEOUT_MS = 600_000;
const REQUEST_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{7,79}$/;

function targetOrigin(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/') throw new Error('Expected an HTTP(S) service origin');
  return url.origin;
}

// Freeze all phase caps on the same qualified artifact, runtime and context.
async function freezeCalls(plan, { host, model }, session, deps) {
  const calls = new Map();
  const contracts = [];
  for (const cap of new Set(Object.values(plan.caps))) {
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
        getModelDigest: (origin, tag) => getModelDigest(origin, tag, { refresh: true, signal: session.signal })
      }) });
    calls.set(cap, async ({ messages, seed }) => {
      const reply = await send({ model, messages, seed });
      if (reply.metrics.promptEvalCount != null && reply.metrics.promptEvalCount + cap > config.num_ctx) {
        throw new Error('Input did not leave the full planned output budget');
      }
      return reply;
    });
  }
  return {
    contract: { ...contracts[0].identity, limits: contracts.map(({ identity, ...rest }) => rest) },
    callModel: request => calls.get(request.cap)(request)
  };
}

// The CLI owns the database connection across admission, restoration and the
// final receipt. Routes only read these records and never call this function.
async function runCampaign(input, deps = {}) {
  const { plan, tasks } = prepareEvaluation(input);
  const { model, requestId } = input;
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) throw new Error('A stable request ID is required');
  if (typeof model !== 'string' || !model.trim() || model.length > 200 || /\s/.test(model)) {
    throw new Error('A single candidate from the approved Benchmark plan is required');
  }
  const core = targetOrigin(input.core);
  const host = targetOrigin(input.host);
  const claimId = 'collaboration-' + requestId;
  const requestFingerprint = fingerprint({ plan, model, host, core });
  const runs = deps.runs || Run;
  function replay(existing) {
    // A retry of an old command must still read its original receipt. Never
    // interpret it as permission to run a new protocol under an existing ID.
    const old = existing.plan;
    // v4 used the current repair prompts. Earlier repairs have distinct
    // fixture fingerprints. Always check the stored request in its own protocol.
    const previousRepair = plan.suite === 'repo' && [V3, V4].includes(old?.protocol);
    const legacyMatch = (previousRepair || LEGACY.includes(old?.protocol))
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
  const existing = await runs.findById(requestId).lean();
  if (existing) return replay(existing);
  verifyReferences(tasks);
  // A competing insert loses the unique _id race before obtaining any claim.
  try {
    await runs.create({ _id: requestId, model, host, plan, requestFingerprint, status: 'preparing' });
  } catch (error) {
    if (error.code !== 11000) throw error;
    const winner = await runs.findById(requestId).lean();
    if (!winner) throw error;
    return replay(winner);
  }
  const filter = { _id: requestId, requestFingerprint, status: { $in: ['preparing', 'running'] } };
  const save = async (update, expected = {}) => {
    const result = await runs.updateOne({ ...filter, ...expected }, update);
    if (result.matchedCount !== 1) throw new Error('Collaboration journal is no longer active');
  };
  try {
    const result = await withRepoAdmission({
      core, host, claimId, source: 'collaboration-evaluation',
      modelTimeoutMs: MODEL_TIMEOUT_MS, gradeTimeoutMs: GRADE_TIMEOUT_MS
    }, async session => {
      const { contract, callModel } = await freezeCalls(plan, { host, model }, session, deps);
      await save({ $set: { status: 'running', contract } });
      return runEvaluation({ plan, tasks, callModel,
        onDispatch: (pendingCall, pendingArm) => save({ $set: { pendingCall, pendingArm }, $inc: { callsStarted: 1 } }),
        onArm: row => save({ $push: { rows: row }, $unset: { pendingCall: 1, pendingArm: 1 } })
      });
    }, {
      ...deps.admission,
      connectDB: async () => {}, disconnectDB: async () => {},
      async onReleased(release) {
        await save({ $set: { release } });
      }
    });
    await save({ $set: { report: result.report, status: 'completed', completedAt: new Date() } },
      { callsStarted: result.report.execution.calls, pendingCall: { $exists: false } });
    return { id: requestId, status: 'completed', protocol: plan.protocol, report: result.report };
  } catch (error) {
    const release = error.releaseReceipts || error.releaseError?.releaseReceipts;
    await runs.updateOne(filter, { $set: {
      status: error.retainAdmission ? 'reconcile' : 'failed', ...(release ? { release } : {})
    } });
    throw error;
  }
}

module.exports = { runCampaign, REQUEST_ID };
