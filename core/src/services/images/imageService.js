'use strict';
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const ImageOperation = require('../../../models/ImageOperation');
const { defaultArchive } = require('../imageArchive');
const { decode } = require('./codec');
const { TRANSFORM, validateParent, prepareReferences } = require('./parentReference');
const { retainReferences, loadReferences } = require('./referenceStorage');
const { loadConfig } = require('./config');
const { workerFor } = require('./workers');
const { chooseWorker } = require('./workerSelection');
const { createComfyClient } = require('./comfyClient');
const { reserve } = require('./gpuReservation');
const { requestedRecipe, assertRecipe, buildExecution } = require('./recipeExecution');
const { qualified, MAX_OUTPUT_PIXELS } = require('./sizes');
const logger = require('../../../config/logger');
const expertProvenance = require('./expertProvenance');
const { selectors: referenceSelectors } = require('./expertReferences');
const constraints = require('../../../public/js/image-brief-constraints');
const textPolicy = require('../../../public/js/image-text-policy');
const { assertSupportedRequest } = require('./labIntent');
const workQueue = require('./workQueue');
const resourceReceipt = require('./resourceReceipt');
const illustrations = require('./illustrationStorage');
const livePreviews = require('./livePreviews');
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const ACTIVE = ['accepted', 'reserving', 'generating', 'archiving', 'restoring'];
let initialized;

// Restart never replays an uncertain external effect. Its GPU journal remains fenced.
async function initialize() {
  if (!initialized) initialized = (async () => {
    await ImageOperation.createCollection();
    await ImageOperation.createIndexes();
    await ImageOperation.updateMany({ state: { $in: ACTIVE } }, { $set: {
      state: 'unknown', error: 'Service restarted during an operation. Recovery required; no automatic new generation.'
    } }, { writeConcern: { w: 1, j: true } });
    const queued = await ImageOperation.find({ state: 'queued' }).select('queueRequestId').lean();
    for (const op of queued) {
      let job;
      try { job = await require('../heavyWorkQueueService').get(op.queueRequestId); } catch { /* Missing queue evidence stays unknown. */ }
      if (!job || ['dispatching', 'running', 'uncertain'].includes(job.state)) {
        await save(op._id, { state: 'unknown', error: 'Previous dispatch without a completion receipt. No automatic retry.' });
      }
    }
  })();
  return initialized;
}
function publicOperation(op) {
  const studioPath = `/images?operation=${op._id}`;
  const { width, height } = op.request || {};
  let studioUrl;
  try {
    const url = new URL(process.env.CORE_PUBLIC_URL);
    if (['http:', 'https:'].includes(url.protocol)) studioUrl = url.origin + studioPath;
  } catch { /* A local deployment may only have relative browser routes. */ }
  return { id: op._id, state: op.state, profile: op.profile.id, label: op.profile.label,
    ...(livePreviews.eligible(op) && Number.isInteger(width) && width > 0
      && Number.isInteger(height) && height > 0 && { dimensions: { width, height } }),
    ...(op.admissionPolicy && { admissionPolicy: op.admissionPolicy }),
    ...(op.illustration && { retention: { epoch: op.illustration.epoch,
      temporary: op.illustration.keep?.state !== 'completed', expiresAt: op.illustration.expiresAt,
      expired: op.illustration.keep?.state !== 'completed' && (Boolean(op.illustration.contentRemovedAt) || op.illustration.expiresAt <= new Date().toISOString()),
      kept: op.illustration.keep?.state === 'completed',
      keep: op.illustration.keep ? { requestId: op.illustration.keep.requestId, state: op.illustration.keep.state } : null } }),
    ...(op.queueRequestId && { queueRequestId: op.queueRequestId }),
    studioPath, ...(studioUrl && { studioUrl }), ...(op.workerId && { worker: op.workerId }),
    createdAt: op.createdAt, updatedAt: op.updatedAt, runtimeRestored: op.runtimeRestored,
    cancelRequested: op.cancelRequested, error: op.error || null, timings: op.timings || null, resources: op.resources || null,
    ...(op.expert && { expert: op.expert }),
    ...(op.artifact && (!op.illustration || op.illustration.keep?.state === 'completed'
      || op.illustration.contentRetained === true && op.illustration.expiresAt > new Date().toISOString()) && { artifact: { sha256: op.artifact.sha256, mimeType: op.artifact.mimeType,
      width: op.artifact.width, height: op.artifact.height, url: `/api/images/operations/${op._id}/image` } }) };
}
async function save(id, changes, unset = {}) {
  const updated = ImageOperation.findByIdAndUpdate(id, { $set: changes, ...(Object.keys(unset).length && { $unset: unset }) },
    { new: true, writeConcern: { w: 1, j: true } });
  if (changes.execution) updated.select('+execution');
  return updated.lean();
}
function validate(body, config) {
  if (!body || typeof body !== 'object' || typeof body.actionKey !== 'string' || !/^[a-zA-Z0-9:_.-]{8,160}$/.test(body.actionKey)) throw fail('A request identity is required.');
  if (typeof body.prompt !== 'string' || !body.prompt.trim() || body.prompt.length > 8000) throw fail('Describe the image in at most 8,000 characters.');
  const width = Number(body.width || 1024), height = Number(body.height || 1024);
  const editing = Boolean(body.parent || body.references?.length || body.referenceSelection?.length);
  const creation = config.creationProfile && config.profiles[config.creationProfile];
  const id = body.profile || (!editing && creation && qualified(creation, width, height)
    ? config.creationProfile : config.defaultProfile);
  if (typeof id !== 'string' || !Object.hasOwn(config.profiles, id)) throw fail('Profil image inconnu.');
  const profile = config.profiles[id];
  if (editing && profile.creationOnly) throw fail('Ce profil de création ne prend pas de référence. Choisissez un profil de retouche.');
  if (!qualified(profile, width, height)) throw fail('Resolution not qualified for this profile.');
  const seed = body.seed === undefined ? crypto.randomInt(0, 2 ** 48 - 1) : Number(body.seed);
  if (!Number.isSafeInteger(seed) || seed < 0) throw fail('Graine invalide.');
  const recipe = requestedRecipe(body);
  const expert = expertProvenance.validate(body.expert);
  const parent = validateParent(body.parent);
  const referenceSelection = body.referenceSelection === undefined ? undefined : referenceSelectors(body.referenceSelection);
  if (body.references !== undefined && !Array.isArray(body.references)) throw fail('Invalid image references.');
  if ((body.references || []).length + (parent ? 1 : 0) > 2) throw fail('Two references at most, including the parent.');
  const originals = (body.references || []).map(item => {
    if (typeof item !== 'string' || item.length > 3 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(item)) throw fail('Invalid or oversized image reference.');
    const bytes = Buffer.from(item, 'base64');
    try {
      const image = decode(bytes, 4194304);
      if (Math.max(image.width, image.height) / Math.min(image.width, image.height) > 8) throw new Error('Extreme aspect ratio');
    } catch { throw fail('The reference must be a complete PNG/JPEG image of at most 4 MP, with a maximum aspect ratio of 8:1.'); }
    return bytes;
  });
  const protectedItems = constraints.validate(body.constraints);
  const policy = textPolicy.validate(body.textPolicy);
  const visualPrompt = textPolicy.visual(body.prompt, protectedItems, policy);
  const request = { prompt: textPolicy.compose(visualPrompt, protectedItems, policy), width, height, seed,
    ...((protectedItems || policy) && { visualPrompt }),
    ...(protectedItems && { constraints: protectedItems }), ...(policy && { textPolicy: policy }) };
  // Omitted seed remains omitted in the identity: a replay returns the original random seed.
  const requestHash = hash(JSON.stringify({ ...request, prompt: textPolicy.identityPrompt(visualPrompt, protectedItems, policy), seed: body.seed ?? null, profile: id, references: originals.map(hash),
    ...(parent && { parent: { ...parent, transform: TRANSFORM } }), ...(recipe && { recipe }), ...(expert && { expert }), ...(referenceSelection && { referenceSelection }) }));
  return { profile: { ...profile, id }, request, requestHash, originals, parent, recipe, expert, referenceSelection };
}
async function prepareImage(body, { conversation, signal, opportunisticWorkerId = null, illustration = null } = {}) {
  assertSupportedRequest(body);
  await initialize();
  const config = loadConfig();
  if (!config || !defaultArchive().enabled) throw fail('The local image service is not configured.', 503);
  const input = validate(body, config);
  const receipt = operation => publicOperation({ ...operation, request: input.request });
  if (illustration !== null) {
    if (opportunisticWorkerId === null) throw fail('Illustrations require immediate admission.');
    illustration = illustrations.validate(conversation, illustration, body);
    input.requestHash = hash(JSON.stringify([input.requestHash, illustration.epoch]));
  }
  if (opportunisticWorkerId !== null) {
    if (typeof opportunisticWorkerId !== 'string' || !/^[a-z0-9-]{1,40}$/.test(opportunisticWorkerId)
      || body.queueRequestId || body.queueDispatchId) throw fail('An opportunistic image needs one configured worker and a fresh immediate request.');
    input.requestHash = hash(JSON.stringify([input.requestHash, 'opportunistic', opportunisticWorkerId]));
  }
  if (conversation) {
    if (input.expert) throw fail('A Workshop proposal cannot be attached to another surface.', 403);
    conversation = normalizeConversation(conversation);
    input.requestHash = hash(JSON.stringify([input.requestHash, conversation.surface, conversation.sessionId, conversation.packId, conversation.scopeId]));
  }
  const prior = await ImageOperation.findOne({ actionKey: body.actionKey }).lean();
  if (prior) {
    if (prior.requestHash !== input.requestHash) throw fail('This identity already belongs to another request.', 409);
    return { prior: receipt(prior) };
  }
  assertRecipe(input.recipe, input.profile);
  const expert = await expertProvenance.resolve(input.expert, input.request, input.profile.id, { selection: input.referenceSelection, originals: input.originals, parent: input.parent });
  signal?.throwIfAborted();
  const prepared = await prepareReferences(input.originals, input.parent, conversation, image);
  const referenceStorage = await retainReferences(prepared);
  signal?.throwIfAborted();
  // A request the queue already reserved keeps the hosts it reserved.
  let reservedHosts = null;
  if (body.queueRequestId) {
    try { reservedHosts = (await require('../heavyWorkQueueService').get(body.queueRequestId))?.hosts || null; } catch { /* enroll refuses it below */ }
  }
  const choice = await chooseWorker(config, input.profile, { queueHosts: reservedHosts, opportunisticWorkerId, requireOutputRemoval: Boolean(illustration) });
  if (!choice.worker) {
    const noInventory = choice.tried.some(worker => worker.reason === 'ollama-unavailable');
    const error = fail(noInventory ? 'No eligible image worker could be selected. Ollama resident inventory is unavailable.'
      : 'The image PC is unavailable or the required model is missing.', 503);
    await workQueue.refuseBeforeAccept(body, config, input.requestHash, error.message);
    throw Object.assign(error, { code: 'IMAGE_WORKER_INELIGIBLE' });
  }
  const worker = choice.worker;
  const client = createComfyClient(worker.workerUrl);
  signal?.throwIfAborted();
  return { worker, client, input, prepared, referenceStorage, expert, conversation, illustration, opportunisticWorkerId, receipt };
}
async function accept(body, options) {
  // A refusal is definitive only before the operation write starts. Once a write
  // was attempted even an error response may hide a durable operation.
  const submission = await prepareImage(body, options).catch(error => {
    if (error.statusCode) error.beforeAcceptance = true;
    throw error;
  });
  if (submission.prior) return submission.prior;
  const { worker, client, input, prepared, referenceStorage, expert, conversation, illustration, opportunisticWorkerId, receipt } = submission;
  const id = crypto.randomUUID();
  let op;
  try {
    const record = { _id: id, actionKey: body.actionKey, requestHash: input.requestHash,
      ...(opportunisticWorkerId !== null && { admissionPolicy: 'opportunistic' }),
      ...(illustration && { illustration }),
      ...(conversation && { conversation }), workerUrl: worker.workerUrl, workerId: worker.worker.id, state: 'queued', profile: input.profile, request: input.request,
      ...(expert && { expert }),
      ...(referenceStorage && { referenceStorage }), ...(prepared.lineage && { lineage: prepared.lineage }), jobId: id };
    op = illustration ? await illustrations.createOperation(record)
      : (await ImageOperation.create([record], { writeConcern: { w: 1, j: true } }))[0];
    op = op.toObject();
    if (referenceStorage) op.referenceStorage = referenceStorage;
    if (prepared.lineage) op.lineage = prepared.lineage;
  } catch (error) {
    if (error.code !== 11000) throw error;
    const raced = await ImageOperation.findOne({ actionKey: body.actionKey }).lean();
    if (raced && raced.requestHash === input.requestHash) return receipt(raced);
    throw fail('An image is already in progress or must be recovered. Make a new request once it finishes.', 409);
  }
  try {
    const job = await workQueue.enroll(op, worker, body);
    op.queueRequestId = job.id;
    if (body.queueDispatchId) op.queueDispatchId = body.queueDispatchId;
    await workQueue.dispatch(op, accepted => setImmediate(() => execute(accepted, worker, client)
      .catch(error => logger.error('Local image operation failed', { id, error: error.message }))),
      { immediateAttempt: opportunisticWorkerId !== null });
  } catch (error) {
    await save(id, { state: 'unknown', error: 'Queue registration uncertain. Check the same receipt before any retry.' });
    throw error;
  }
  return receipt(await ImageOperation.findById(id).lean());
}
// Server-side callers select the already configured dedicated worker. This is
// admission policy, not a new client authority, retention mode or warm cache.
async function acceptOpportunistic(body, { workerId, conversation, signal, temporary = false } = {}) {
  if (typeof workerId !== 'string' || !workerId) throw fail('An opportunistic image requires a configured worker.');
  // Re-observing an existing action keeps its original retention incarnation,
  // including after end/expiry. It never starts a replacement scene.
  const prior = temporary ? await ImageOperation.findOne({ actionKey: body.actionKey }).select('illustration').lean() : null;
  const illustration = temporary ? prior?.illustration || await illustrations.capture(conversation) : null;
  return accept(body, { conversation, signal, opportunisticWorkerId: workerId, illustration });
}
async function dispatchQueued() {
  await illustrations.expireDue();
  await illustrations.resumeKeeps();
  const config = loadConfig();
  if (!config) return;
  await initialize();
  const removals = await ImageOperation.find({ illustration: { $exists: true }, 'illustration.workerRemoval.removed': { $ne: true },
    output: { $exists: true }, state: { $in: ['completed', 'failed', 'cancelled', 'archive_failed'] } })
    .select('+workerUrl +output').sort({ 'illustration.workerRemovalAttemptAt': 1 }).limit(20).lean();
  for (const op of removals) {
    if (workerFor(config, op.workerUrl)) await illustrations.discardWorkerOutput(op, createComfyClient(op.workerUrl));
  }
  const pending = await ImageOperation.find({ state: 'queued' }).sort({ createdAt: 1 }).select('+workerUrl').limit(20).lean();
  for (const op of pending) {
    if (op.admissionPolicy === 'opportunistic') {
      await workQueue.dispatch(op, () => {});
      continue;
    }
    const worker = workerFor(config, op.workerUrl);
    if (!worker) continue;
    try {
      await workQueue.dispatch(op, accepted => setImmediate(() => execute(accepted, worker, createComfyClient(worker.workerUrl))
        .catch(error => logger.error('Queued image operation failed', { id: op._id, error: error.message }))));
    } catch (error) { logger.warn('Image queue awaits admission', { id: op._id, code: error.code || 'QUEUE_UNAVAILABLE' }); }
  }
}
async function archive(id, client, output, temporary = false) {
  const bytes = await client.read(output);
  if (temporary) return illustrations.retain(id, bytes);
  const decoded = decode(bytes, MAX_OUTPUT_PIXELS);
  const receipt = await defaultArchive().store({ bytes, name: `${id}.png`, origin: 'generated', context: {} });
  if (!receipt) throw new Error('Image archive is disabled');
  return { ...receipt, width: decoded.width, height: decoded.height };
}
async function execute(op, config, client) {
  const controller = new AbortController();
  try { await runOperation(op, config, client, controller.signal); }
  finally {
    controller.abort();
    livePreviews.finish(op._id);
  }
}
async function runOperation(op, config, client, previewSignal) {
  const start = Date.now();
  const waitMs = start - op.createdAt?.getTime?.();
  let reservation, terminal = true, output, artifact, generationError, resources;
  const phases = [], enter = name => phases.push([name, Date.now()]);
  const cancelled = async () => (await ImageOperation.findById(op._id).select('cancelRequested').lean())?.cancelRequested === true;
  const persist = changes => save(op._id, changes);
  try {
    const stored = await ImageOperation.findById(op._id).select('+referenceStorage +references').lean();
    if (!stored || !isDeepStrictEqual(stored.referenceStorage, op.referenceStorage)
      || !isDeepStrictEqual(stored.lineage, op.lineage)) {
      throw fail('The archived references do not match the accepted request.', 503);
    }
    const references = await loadReferences(stored);
    enter('reserving'); await persist({ state: 'reserving' });
    reservation = await reserve(config, op, persist, cancelled);
    if (op.admissionPolicy === 'opportunistic') await client.ready(op.profile, { requireQueueProof: true, ...(op.illustration && { requireOutputRemoval: true }) });
    else await client.ready(op.profile);
    const stats = await client.json('/system_stats');
    if (stats.devices?.[0]?.vram_free < stats.devices?.[0]?.vram_total * (config.minFreeVramRatio ?? 0.75)) throw new Error('GPU used by another application. New request required.');
    const refs = [];
    for (let i = 0; i < references.length; i++) {
      await reservation.assertOwned(); refs.push(await client.upload(references[i], `agentx-${op._id}-${i}.png`));
    }
    if (await cancelled()) throw Object.assign(new Error('Image request cancelled'), { cancelled: true });
    const execution = buildExecution(op.profile, op.request, refs, op._id);
    enter('generating'); const changes = { state: 'generating', execution, dispatchStarted: true };
    const recorded = op.illustration ? await illustrations.persistExecution(op, changes) : await persist(changes);
    if (!recorded?.execution?.graph || recorded.execution.graphSha256 !== execution.graphSha256
      || hash(JSON.stringify(recorded.execution.graph)) !== execution.graphSha256) {
      throw new Error('Image execution snapshot could not be retained');
    }
    op.dispatchStarted = true;
    const submit = async () => {
      await reservation.assertOwned();
      terminal = false;
      const previews = livePreviews.eligible(op) && stats.previews?.contract === livePreviews.CONTRACT;
      const response = await client.submit(op.jobId, execution.graph, { previews });
      if (previews && response?.agentxPreview === true) {
        livePreviews.relay(op._id, previewSignal, options => client.readPreviews(op.jobId, options),
          () => logger.debug('Image preview stream interrupted', { id: op._id }));
      }
    };
    if (op.illustration) await illustrations.submit({ ...op, executionSha256: execution.graphSha256 }, submit); else await submit();
    output = await client.observe(op.jobId, { timeoutMs: config.timeoutMs, cancelled,
      assertOwned: reservation.assertOwned, onTerminal: async () => { terminal = true; } });
    enter('archiving'); await persist({ state: 'archiving', output });
    artifact = await archive(op._id, client, output, Boolean(op.illustration));
    await persist({ artifact });
  } catch (error) { if (error.notSubmitted) terminal = true; else if (error.runtimeUnknown) terminal = false; generationError = error; }
  if (reservation && terminal) {
    try {
      enter('restoring'); await persist({ state: 'restoring' });
      await reservation.verified({ jobTerminal: true, dispatched: op.dispatchStarted, hasOutput: Boolean(output) });
      await client.free(reservation.assertOwned, true, config.releasedVramRatio ?? 0.85,
        released => { resources = resourceReceipt.normalize(released, op.jobId); });
      await reservation.restore();
      await persist({ runtimeRestored: true });
    } catch (error) { terminal = false; generationError = error; await reservation.quarantine(error.message); }
  } else if (reservation) await reservation.quarantine(generationError?.message || 'Unknown image outcome');
  const state = !terminal || generationError?.runtimeUnknown ? 'unknown' : artifact ? 'completed'
    : output ? 'archive_failed' : generationError?.cancelled ? 'cancelled' : 'failed';
  const end = Date.now();
  await save(op._id, { state, error: generationError?.message || null,
    timings: { ...(Number.isSafeInteger(waitMs) && waitMs >= 0 && { waitMs }),
      totalMs: end - start, phasesMs: resourceReceipt.phaseDurations(phases, end) }, ...(resources && { resources }) },
    state === 'unknown' ? {} : { workerSlot: 1, references: 1, admission: 1 });
  try {
    await require('../heavyWorkQueueEvidence').reconcile(op.queueRequestId, 'core-images');
    await require('../heavyWorkQueueNotifications').publishJobs([await require('../heavyWorkQueueService').get(op.queueRequestId)]);
  } catch (error) { logger.warn('Image queue awaits terminal receipt', { id: op._id, code: error.code || 'EVIDENCE_UNAVAILABLE' }); }
  if (op.illustration) {
    await illustrations.discardWorkerOutput({ ...op, state, output, artifact }, client);
    await illustrations.expireDue();
  }
}
async function get(id) {
  await initialize();
  const op = await ImageOperation.findById(id).lean();
  if (!op) throw fail('Unknown image operation.', 404);
  return publicOperation(op);
}
// The native conversation adapter observes only the already accepted action.
// Reading this receipt does not initialize/recover a worker or dispatch work.
async function getForAction(id, actionKey) {
  const op = await ImageOperation.findOne({ _id: id, actionKey }).lean();
  if (!op) throw fail('Unknown image operation for this request.', 404);
  return publicOperation(op);
}
// A lost Workshop reply leaves the tab with its action key only. Match the
// same scope as the Workshop library, without starting recovery or a worker.
async function studioAction(actionKey) {
  if (typeof actionKey !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(actionKey)) {
    throw fail('A Workshop action ID is required.');
  }
  const op = await ImageOperation.findOne({ actionKey, conversation: { $exists: false } }).select('_id').lean();
  if (!op) throw fail('No Workshop receipt found for this action yet.', 404);
  return op._id;
}
function normalizeConversation(conversation) {
  const keys = ['surface', 'sessionId', 'packId', 'scopeId'];
  if (!conversation || !keys.every(key => typeof conversation[key] === 'string'
    && (key === 'sessionId' ? /^[a-zA-Z0-9_.:-]{1,120}$/ : /^[a-zA-Z0-9_-]{1,80}$/).test(conversation[key]))) throw fail('Conversation image invalide.');
  return Object.fromEntries(keys.map(key => [key, conversation[key]]));
}
function conversationQuery(conversation) {
  return Object.fromEntries(Object.entries(normalizeConversation(conversation)).map(([key, value]) => [`conversation.${key}`, value]));
}
async function getForConversation(id, conversation) {
  await initialize();
  const op = await ImageOperation.findOne({ _id: id, ...conversationQuery(conversation) }).select('+request').lean();
  if (!op) throw fail('Unknown image in this conversation.', 404);
  return publicOperation(op);
}
async function listForConversation(conversation) {
  await initialize();
  return (await ImageOperation.find({ ...conversationQuery(conversation), $or: [
    { illustration: { $exists: false } }, { 'illustration.keep.state': 'completed' }
  ] }).select('+request').sort({ createdAt: -1 }).limit(30).lean()).map(publicOperation);
}
async function draft(id) {
  const op = await ImageOperation.findById(id).select('+request').lean();
  if (!op) throw fail('Unknown image operation.', 404);
  return { ...op.request, ...(op.request.constraints && { constraints: constraints.validate(op.request.constraints) }), profile: op.profile.id };
}
// The Atelier's own renders. Renders made inside a Nestor or Family
// conversation belong to that conversation and are listed there only.
async function list() {
  await initialize();
  return (await ImageOperation.find({ conversation: { $exists: false } }).sort({ createdAt: -1 }).limit(30).lean()).map(publicOperation);
}
// Finished pictures made from words alone (no reference, parent or retouch), newest first,
// for surfaces that show creations: each with its conversation scope, size and a short head of
// its words so a surface can skip repeats, and whether exact text was requested in the picture.
// The stored request itself never leaves Core.
async function listFinished({ limit = 200 } = {}) {
  const rows = await ImageOperation.find({ state: 'completed', runtimeRestored: true, 'artifact.sha256': { $exists: true },
    $or: [{ illustration: { $exists: false } }, { 'illustration.keep.state': 'completed' }],
    referenceStorage: { $exists: false }, lineage: { $exists: false }, references: { $exists: false } })
    .select('conversation artifact createdAt request.prompt request.visualPrompt request.constraints request.textPolicy.enabled').sort({ createdAt: -1 }).limit(limit).lean();
  return rows.map(op => ({ id: op._id, createdAt: op.createdAt, conversation: op.conversation || null,
    width: op.artifact?.width, height: op.artifact?.height,
    text: !!(op.request?.constraints || op.request?.textPolicy?.enabled),
    words: String(op.request?.visualPrompt || op.request?.prompt || '').replace(/\s+/g, ' ').trim().slice(0, 240) }));
}
async function cancel(id) {
  await initialize();
  const op = await ImageOperation.findById(id).lean();
  if (!op) throw fail('Unknown image operation.', 404);
  if (op.state === 'queued') {
    const job = await require('../heavyWorkQueueService').get(op.queueRequestId);
    await require('../heavyWorkQueueService').cancel(job.id, { expectedRevision: job.revision }, 'core-images');
    return publicOperation(await save(id, { state: 'cancelled', cancelRequested: true }, { workerSlot: 1 }));
  }
  if (ACTIVE.includes(op.state)) return publicOperation(await save(id, { cancelRequested: true }));
  return publicOperation(op);
}
async function image(id) {
  const op = await ImageOperation.findById(id).lean();
  if (!op?.artifact) throw fail('Image non disponible.', 404);
  if (op.illustration) return illustrations.read(op);
  return defaultArchive().read(op.artifact);
}
async function retryArchive(id) {
  const op = await ImageOperation.findById(id).select('+output +workerUrl').lean();
  if (op?.state !== 'archive_failed' || !op.runtimeRestored) throw fail('This operation does not allow an archive retry.', 409);
  const worker = workerFor(loadConfig(), op.workerUrl);
  if (!worker) throw fail('The original worker must be configured to recover this image.', 409);
  const artifact = await archive(id, createComfyClient(worker.workerUrl), op.output, Boolean(op.illustration));
  const result = await save(id, { artifact, state: 'completed', error: null });
  await illustrations.discardWorkerOutput({ ...result, output: op.output }, createComfyClient(worker.workerUrl));
  await illustrations.expireDue();
  return publicOperation(result);
}
async function recover(id) {
  await initialize();
  const op = await ImageOperation.findById(id).select('+admission +snapshot +output +workerUrl').lean();
  if (!op) throw fail('Unknown image operation.', 404);
  const config = loadConfig();
  if (!config) throw fail('Image worker configuration is required', 503);
  const worker = workerFor(config, op.workerUrl);
  if (!worker) throw fail('The original worker must be configured to recover this image.', 409);
  const client = createComfyClient(worker.workerUrl);
  const result = await require('./imageRecovery').recoverOperation(op, client,
    (changes, unset) => save(id, changes, unset), output => archive(id, client, output, Boolean(op.illustration)));
  const recovered = await ImageOperation.findById(id).select('+output').lean();
  await illustrations.discardWorkerOutput(recovered, client); await illustrations.expireDue();
  return publicOperation(result);
}
function illustrationOptions(space) {
  const config = loadConfig(), plan = config?.illustrated;
  if (!plan?.spaces.includes(space) || !defaultArchive().enabled) return null;
  const sizes = new Map();
  for (const [width, height] of [[512, 512], [768, 768], [1024, 1024], [plan.width, plan.height]]) {
    if (qualified(config.profiles[plan.profile], width, height))
      sizes.set(width + 'x' + height, { width, height });
  }
  return { ...plan, sizes, defaultSize: plan.width + 'x' + plan.height };
}

function status() {
  const config = loadConfig();
  const quick = ([config?.conversationProfile, ...Object.keys(config?.profiles || {})]).find(id => {
    const p = config?.profiles[id]; return p?.family === 'klein' && p.steps <= 8;
  });
  const p = config?.profiles[quick];
  return { configured: Boolean(config && defaultArchive().enabled), defaultProfile: config?.defaultProfile || null,
    ...(config?.creationProfile && { creationProfile: config.creationProfile }),
    ...(config?.familyCreationProfile && { familyCreationProfile: { id: config.familyCreationProfile, width: 1024, height: 1024 } }),
    conversationProfile: p ? { id: quick, width: Math.min(1024, Math.floor(Math.sqrt(p.maxPixels) / 32) * 32), height: Math.min(1024, Math.floor(Math.sqrt(p.maxPixels) / 32) * 32) } : null,
    illustrated: config?.illustrated || null,
    profiles: Object.entries(config?.profiles || {}).map(([id, p]) => ({ id, label: p.label || id, maxPixels: p.maxPixels, license: p.license || null,
      ...(p.creationOnly && { creationOnly: true, qualifiedSizes: p.qualifiedSizes }) })) };
}
module.exports = { accept, acceptOpportunistic, dispatchQueued, get, getForAction, studioAction, getForConversation, listForConversation, draft, list, listFinished, cancel, image, retryArchive, recover, status, illustrationOptions, validate, publicOperation };
