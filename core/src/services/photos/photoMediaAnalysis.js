'use strict';
const { randomUUID } = require('node:crypto');
const Cards = require('../../../models/PhotoProcessingCard');
const Results = require('../../../models/PhotoMediaAnalysis');
const { loadProcessingConfig } = require('./photoProcessingConfig');
const { createPhotoFolderVisibility } = require('./photoFolderVisibility');
const { createPhotoMediaPreview, validRelative, MAX_BYTES } = require('./photoMediaPreview');
const { readMediaPage } = require('./photoMediaBrowse');
const { resultId } = require('./photoMediaResults');
const { validate, scope, keyFor, resolveMediaTarget, assertWindow, checkVision, refuse } = require('./photoMediaAdmission');
const { hosts, digest } = require('../heavyWorkQueueContract');
const engine = require('./photoAnalysis');
const WC = { w:1, j:true };

const eligible = row => row.sha && !row.card && !row.result && validRelative(row.relative)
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
      held:unique(data.rows.filter(row => row.result && !row.analyzed)).size,
      morePages:pageNumber * data.limit < data.total } };
  }

  async function observe(fixed, plan) {
    const ids = plan.items.map(sha => resultId(fixed.libraryId, sha));
    const rows = await Results.find({ _id:{ $in:ids }, libraryId:fixed.libraryId },
      { state:1, analysisId:1, operationId:1, queueId:1, dispatchId:1 }).maxTimeMS(4000).lean();
    const byId = new Map(rows.map(row => [row._id,row]));
    const items = ids.map((_id,i) => {
      const current = byId.get(_id);
      if (!current) return { sha256:plan.items[i], state:'pending' };
      const { state, analysisId, operationId, queueId, dispatchId } = current;
      return { sha256:plan.items[i], state, analysisId, operationId, queueId, dispatchId };
    });
    return { operationId:plan.operationId, items, completed:items.filter(row => row.state === 'completed').length };
  }

  async function one(fixed, input, sha256) {
    const { plan, queueId, dispatchId } = input;
    const target = await resolve(fixed);
    await assertWindow(input, fixed, target, deps);
    const data = await page(fixed, plan);
    const candidate = data.rows.find(row => row.sha === sha256 && eligible(row));
    if (!candidate) throw refuse('The selected identity is no longer eligible on this Media page');
    await (deps.vision || checkVision)(target);
    const libraryId = fixed.libraryId;
    const bytes = await preview.verified({ libraryId, root:data.root, relative:candidate.relative, sha256 });
    if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > 8 * 1024 * 1024)
      throw refuse('Media original changed or its bounded preview is unavailable');
    // Recheck the route and reservation after reading the mounted original.
    const fresh = config();
    await assertWindow(input, fresh, await resolve(fresh), deps);
    if (await cards.exists({ _id:sha256, libraryId })) throw refuse('The USB owner now holds this content');
    const _id = resultId(libraryId, sha256), analysisId = randomUUID();
    const proof = { _id, analysisId, state:'running' };
    // Insert before crossing the provider boundary. A crash or lost insert
    // acknowledgement leaves this SHA closed, even to a newly prepared plan.
    try {
      await Results.create([{ ...proof, libraryId, sha256, operationId:plan.operationId, planHash:digest(plan),
        queueId, dispatchId }], {writeConcern:WC});
    } catch { throw refuse('Observe the original Media dispatch before continuing'); }
    let output;
    try {
      const inference = deps.inference || require('../../extensions/trustedRuntimeServices').createTrustedRuntimeServices().inference;
      output = await engine.analyze({ inference, bytes, contentType:'image/jpeg', sha256, analysisId,
        queueId, target, media:true });
    } catch (error) {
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
    if (status.items.some(item => !['completed', 'pending'].includes(item.state)))
      throw refuse('Observe the original Media attempt; an unresolved image cannot replay');
    for (const item of status.items) {
      if (item.state === 'pending') await one(fixed, input, item.sha256);
    }
    return observe(fixed, plan);
  };
}
module.exports = { createMediaAnalysis };
