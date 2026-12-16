'use strict';
const { hosts, digest } = require('../heavyWorkQueueContract');
const { fail } = require('./importFiles');
const { UUID } = require('./photoProcessingConfig');
const { SHA, validRoot } = require('../../../../shared/photoMediaIndex');
const refuse = message => fail('PHOTO_MEDIA_REFUSED', message);
const id = value => typeof value === 'string' && UUID.test(value);
const hash = value => typeof value === 'string' && SHA.test(value);
const allowed = (row, keys) => row && typeof row === 'object' && !Array.isArray(row)
  && Object.keys(row).every(key => keys.includes(key));
const keyFor = plan => 'photo-media:' + digest(plan);
const validPage = ({page, search}) => Number.isSafeInteger(page) && page >= 1 && page <= 10000
  && typeof search === 'string' && search.length <= 120 && !/[\x00-\x1f]/.test(search);
function validate(input) {
  if (input?.op === 'plan') {
    const { page = 1, search = '', limit = 1 } = input;
    if (!allowed(input, ['op','page','search','limit']) || !validPage({page, search}) || ![1,2].includes(limit))
      throw refuse('Choose one Media page and at most two images');
    return;
  }
  const plan = input?.plan;
  if (!allowed(plan, ['operationId','scope','route','page','search','items']) || !id(plan.operationId)
    || !hash(plan.scope) || !validPage(plan) || !Array.isArray(plan.items) || !plan.items.length
    || plan.items.length > 2 || !plan.items.every(hash) || new Set(plan.items).size !== plan.items.length)
    throw refuse('Supply the exact nonempty Media plan');
  if (input.op === 'status' && allowed(input, ['op','plan'])) return;
  if (input.op !== 'run' || !allowed(input, ['op','plan','queueId','dispatchId','receiptRef','confirmation'])
    || !hash(plan.route) || !id(input.queueId) || !id(input.dispatchId)
    || typeof input.receiptRef !== 'string' || !input.receiptRef.trim() || input.receiptRef.length > 500
    || input.confirmation !== 'ANALYZE_ONLY_SELECTED_MEDIA')
    throw refuse('Supply a configured Media plan and an explicit operator dispatch');
}

function scope(config) {
  if (!config?.libraryId || !validRoot(config.imageIndexRoot)) throw refuse('Configure the Media library');
  return digest([config.libraryId, config.imageIndexRoot, config.nasHost]);
}

// Dedicated, optional lane. A missing alias, unknown host or absent primary pin
// never resolves via the shared "analysis" route or a default chat host.
async function resolveMediaTarget(config, deps = {}) {
  const alias = config.mediaAnalysisHostId;
  if (!alias || typeof alias !== 'string') return null;
  await (deps.registry || require('../inferenceHostRegistry')).load();
  const target = (deps.hosts || require('../../helpers/ollamaHostConfig')).getConfiguredHosts()
    .find(entry => entry.id === alias);
  if (!target) return null;
  hosts([target.url]);
  const prefs = deps.prefs || require('../hostPreferenceService');
  const preference = await prefs.getByHost(target.url);
  // Legacy defaults are accepted for chat continuity, not an operator grant.
  if (!preference?.pinnedModels?.length) return null;
  const [pin] = prefs.getPinnedEntries(preference);
  if (typeof pin?.model !== 'string' || !pin.model.trim()) return null;
  return { host:target.url, model:pin.model, route:digest([alias, target.url, pin]) };
}

async function assertWindow(input, config, target, deps) {
  const job = await (deps.queue || require('../heavyWorkQueueService')).get(input.queueId);
  const now = (deps.now || Date.now)();
  if (!target || input.plan.route !== target.route || scope(config) !== input.plan.scope ||
      job?.id !== input.queueId || job.state !== 'dispatching' || job.dispatchId !== input.dispatchId ||
      job.kind !== 'other' || job.key !== keyFor(input.plan) || job.executor?.mode !== 'operator' ||
      job.executor.receiptRef !== input.receiptRef || hosts(job.hosts).join() !== hosts([config.nasHost,target.host]).join() ||
      !Number.isFinite(Date.parse(job.reservation?.start)) || !Number.isFinite(Date.parse(job.reservation?.end)) ||
      now < Date.parse(job.reservation.start) || now + 240000 >= Date.parse(job.reservation.end))
    throw refuse('The exact Media plan, pinned route and active operator window are required');
}

async function checkVision(target) {
  await require('../inferenceImageSupport').requireImageSupport({
    messages:[{images:['capability-check']}], model:target.model, hostUrl:target.host, fetch:require('node-fetch'),
  });
}
module.exports = { validate, scope, keyFor, resolveMediaTarget, assertWindow, checkVision, refuse };
