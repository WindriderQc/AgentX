'use strict';
const { randomUUID } = require('node:crypto');
const Cards = require('../../../models/PhotoProcessingCard');
const Results = require('../../../models/PhotoMediaAnalysis');
const { loadProcessingConfig } = require('./photoProcessingConfig');
const { createPhotoFolderVisibility } = require('./photoFolderVisibility');
const { createPhotoMediaPreview, validRelative, MAX_BYTES } = require('./photoMediaPreview');
const { readMediaPage } = require('./photoMediaBrowse');
const { resultId } = require('./photoMediaResults');
const { validate, scope, keyFor, resolveMediaTarget, assertWindow, checkVision, checkReadiness, refuse } = require('./photoMediaAdmission');
const { hosts, digest } = require('../heavyWorkQueueContract');
const { TrustedRuntimeServiceError } = require('../routing/trustedRuntimeError');
const engine = require('./photoAnalysis');
const WC = { w:1, j:true };

// Core wraps these refusals before the Ollama call. A provider error, timeout,
// lost admission, arbitrary retry hint or copied error code is not proof.
const preDispatch = new Set(['INFERENCE_CONTEXT_POLICY_UNAVAILABLE',
  'RUNTIME_INFERENCE_ADMISSION_DENIED', 'RUNTIME_INFERENCE_RECOVERY_REQUIRED', 'BENCHMARK_CLAIM_ACTIVE']);
function certifiedRefusal(error) {
  const cause = error?.cause;
  return error instanceof TrustedRuntimeServiceError && error.statusCode === 503 && preDispatch.has(error.code)
    && cause instanceof Error && cause.code === error.code && cause.statusCode === 503
    && cause.retry?.attempts === 1 && cause.failure?.safeToRetry === true
    && !cause.inferenceWaits && !cause.inferenceAdmissionLost && !cause.inferenceQuarantineError;
}

const eligible = row => row.sha && !row.card && (!row.result || row.result.state === 'refused') && validRelative(row.relative)
  && Number.isSafeInteger(row.file.size) && row.file.size > 0 && row.file.size <= MAX_BYTES;

function createMediaAnalysis(deps = {}) {
  const config = deps.config || loadProcessingConfig;
  const cards = deps.cards || Cards;
  const folders = deps.folders || createPhotoFolderVisibility({ cards, config });
  const preview = deps.preview || createPhotoMediaPreview({ config, cards, folders });
  const resolve = deps.target || resolveMediaTarget;
  async function page(fixed, input) {
    const data = await readMediaPage({ config:() => fixed, cards, folders, read:deps.read, excluded:deps.excluded }, input);
    if (data.state !== 'indexed') throw refuse('Media index is unavailable');
    return data;
  }

  async function prepare(fixed, { page:pageNumber = 1, search = '', limit = 1 }) {
    const data = await page(fixed, {page:pageNumber, search});
    const unique = rows => new Set(rows.map(row => row.sha).filter(Boolean));
    const available = [...unique(data.rows.filter(eligible))];
    const items = available.slice(0, limit);
    const target = await resolve(fixed);
    const plan = { operationId:randomUUID(), scope:scope(fixed), route:target?.route || null,
      page:pageNumber, search, items };
    return { plan, queue:target && items.length ? { kind:'other', key:keyFor(plan),
      hosts:hosts([fixed.nasHost,target.host]), estimatedMinutes:items.length * 5 } : null,
    pageSummary:{ visiblePaths:data.rows.length, eligible:available.length,
      alreadyAnalyzed:unique(data.rows.filter(row => row.analyzed)).size,
      unidentifiedPaths:data.rows.filter(row => !row.sha).length,
      held:unique(data.rows.filter(row => row.result && !row.analyzed && row.result.state !== 'refused')).size,
      morePages:pageNumber * data.limit < data.total } };
  }

  async function observe(fixed, plan) {
    const ids = plan.items.map(sha => resultId(fixed.libraryId, sha));
    const rows = await Results.find({ _id:{ $in:ids }, libraryId:fixed.libraryId },
      { state:1, analysisId:1, operationId:1, queueId:1, dispatchId:1, refusals:{ $slice:-1 } }).maxTimeMS(4000).lean();
    const byId = new Map(rows.map(row => [row._id,row]));
    const items = ids.map((_id,i) => {
      const current = byId.get(_id);
      if (!current) return { sha256:plan.items[i], state:'pending' };
      const { state, analysisId, operationId, queueId, dispatchId } = current;
      return { sha256:plan.items[i], state, analysisId, operationId, queueId, dispatchId,
        ...(state === 'refused' ? { refusal:current.refusals?.[0]?.code } : {}) };
    });
    return { operationId:plan.operationId, items, completed:items.filter(row => row.state === 'completed').length };
  }

  async function one(fixed, input, item) {
    const { sha256 } = item;
    const { plan, queueId, dispatchId } = input;
    const target = await resolve(fixed);
    await assertWindow(input, fixed, target, deps);
    const data = await page(fixed, plan);
    const candidate = data.rows.find(row => row.sha === sha256 && eligible(row));
    if (!candidate || candidate.result?.analysisId !== item.analysisId) throw refuse('The selected identity is no longer eligible on this Media page');
    await (deps.vision || checkVision)(target);
    const libraryId = fixed.libraryId;
    const bytes = await preview.verified({ libraryId, root:data.root, relative:candidate.relative, sha256 });
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8 * 1024 * 1024)
      throw refuse('Media original changed or its bounded preview is unavailable');
    // Recheck the route and reservation after reading the mounted original.
    const fresh = config();
    await assertWindow(input, fresh, await resolve(fresh), deps);
    if (target.readinessPath) {
      await checkReadiness(target);
      // A short probe can still cross the admission deadline or a route change.
      const checked = config();
      await assertWindow(input, checked, await resolve(checked), deps);
    }
    if (await cards.exists({ _id:sha256, libraryId })) throw refuse('The USB owner now holds this content');
    const _id = resultId(libraryId, sha256), analysisId = randomUUID();
    const proof = { _id, analysisId, state:'running' };
    // Insert before crossing the provider boundary. A crash or lost insert
    // acknowledgement leaves this SHA closed, even to a newly prepared plan.
    const attempt = { analysisId, operationId:plan.operationId, queueId, dispatchId };
    const record = { ...attempt, libraryId, sha256, state:'running', planHash:digest(plan) };
    try {
      if (item.state === 'refused') {
        const claimed = await Results.updateOne({ _id, analysisId:item.analysisId, state:'refused' },
          { $set:record }, { writeConcern:WC });
        if (claimed.modifiedCount !== 1) throw refuse('Another process owns this attempt');
      } else await Results.create([{ ...record, _id }], {writeConcern:WC});
    } catch { throw refuse('Observe the original Media dispatch before continuing'); }
    let output;
    try {
      const inference = deps.inference || require('../../extensions/trustedRuntimeServices').createTrustedRuntimeServices(
        deps.recordInference ? { recordInference:deps.recordInference } : {}
      ).inference;
      output = await engine.analyze({ inference, bytes, contentType:'image/jpeg', sha256, analysisId,
        queueId, target, media:true });
    } catch (error) {
      if (certifiedRefusal(error)) {
        const saved = await Results.updateOne(proof, { $set:{ state:'refused' },
          $push:{ refusals:{ ...attempt, code:error.code, at:new Date() } } }, { writeConcern:WC });
        if (saved.modifiedCount !== 1) throw refuse('Observe the original Media attempt');
        throw refuse('Core refused before dispatch. Verify status and admission before an explicit retry.');
      }
      const state = engine.completedAnalysisFailure(error) ? 'invalid' : 'uncertain';
      await Results.updateOne(proof, { $set:{state} }, {writeConcern:WC});
      throw refuse('Observe the original Media result before continuing');
    }
    const saved = await Results.updateOne(proof, { $set:{state:'completed',analysis:output} }, {writeConcern:WC});
    if (saved.modifiedCount !== 1) throw refuse('Media result acknowledgement required');
  }

  return async function execute(input) {
    validate(input);
    const fixed = config(), currentScope = scope(fixed);
    if (input.op === 'plan') return prepare(fixed, input);
    const plan = input.plan;
    if (plan.scope !== currentScope) throw refuse('The reviewed Media scope changed');
    const status = await observe(fixed, plan);
    if (input.op === 'status' || status.completed === plan.items.length) return status;
    if (status.items.some(item => !['completed', 'pending', 'refused'].includes(item.state)))
      throw refuse('Observe the original Media attempt; an unresolved image cannot replay');
    for (const item of status.items) {
      if (item.state !== 'completed') await one(fixed, input, item);
    }
    return observe(fixed, plan);
  };
}
module.exports = { createMediaAnalysis };
