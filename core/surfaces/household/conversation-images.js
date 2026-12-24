'use strict';

// Household composes Core's image engine; the family agent receives no private tool.
const images = require('../../src/services/images/imageService');
const livePreviews = require('../../src/services/images/livePreviews');
const { createHash } = require('node:crypto');
const { assessSafety, childBoundaryReply } = require('./persona-prompt');
const shownImages = require('./shown-images');
const { UUID } = shownImages;
const FAMILY_UNSUITABLE = /\b(?:porn\w*|sex\w*|naked|nude\w*|nu|nue|nus|nues|genital\w*|penis|vagin\w*|breasts?|seins?|gore|dismember\w*|demembr\w*)\b/i;
const scopeFor = session => ({ surface: 'household', sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId });
function spaceFor(session) {
  if (session.llmx || session.source === 'graphysx-llmx') return null;
  if (session.packId === 'kidx_nestor' && session.scopeId === 'family') return 'family';
  if (session.packId === 'personal_operator' && session.scopeId === 'personal' && (session.agentId || 'main') === 'main') return 'private';
  return null;
}
// The illustrated mode (#1304), for Family and, when configured, the personal
// Nestor: the reply names its subject in a hidden
// scene block; Core tries one picture on the instance's illustrated worker,
// never elsewhere, and a busy worker simply leaves the previous picture.
const SCENE_CONTRACT = ' Illustrated mode is on: a small frame beside you shows a picture of what the conversation is about. When the subject changes to something that can be pictured, end your reply with one <show kind="image" source="scene" title="">a short standalone visual description of the subject, under 30 words, no text or letters, no real person</show>. It is never spoken. Do not mention the frame or the picture unless asked. Omit the scene block when the subject has not changed or when you emit a draw block.';
// The turn never waits longer than this for an illustration's admission: a
// stopped or unreachable worker must not delay the end of the reply.
const ILLUSTRATION_BUDGET_MS = 3000;
const illustratedIn = (config, space) => Boolean(space && config?.illustrated && (config.illustrated.spaces || ['family']).includes(space));
function createConversationImages({ conversations, service = images, visuals = null, now = Date.now, illustrationBudgetMs = ILLUSTRATION_BUDGET_MS,
  logger = require('../../config/logger') }) {
  const configuration = () => { try { return service.status(); } catch { return { configured: false, conversationProfile: null }; } };
  const lastIllustration = new Map();
  function view(operation, session) {
    const base = `/api/voice-personas/${spaceFor(session)}/sessions/${encodeURIComponent(session.sessionId)}/images/${operation.id}`;
    return { id: operation.id, state: operation.state, runtimeRestored: operation.runtimeRestored,
      ...(operation.dimensions && { dimensions: operation.dimensions }),
      ...(operation.retention && { retention: operation.retention }),
      statusUrl: base, studioPath: `/images?operation=${operation.id}`,
      ...(operation.artifact && { artifact: { ...operation.artifact, url: base + '/image' } }) };
  }
  function card(operation, session, title = 'Your image', body = 'Local creation') {
    return { id: `image-${operation.id}`, key: `image:${operation.id}`, kind: 'image', source: 'local',
      ...(operation.admissionPolicy === 'opportunistic' && { presentation: 'illustration' }),
      title, body, status: operation.state, operation: view(operation, session) };
  }
  function unsuitable(pack, description) {
    const safety = assessSafety(description);
    return Boolean(safety.deterministicEscalation || childBoundaryReply(pack, safety, description)
      || FAMILY_UNSUITABLE.test(description.normalize('NFD').replace(/[\u0300-\u036f]/g, '')));
  }
  function contract(session, backend, { scenes = true, familyVoice = false } = {}) {
    if (!spaceFor(session)) return '';
    const config = configuration();
    if (!config.configured) return 'Local image creation is unavailable in this conversation. Do not emit a draw block or claim to create an image.';
    // Changing a picture already on screen is the same request for every engine (#1026).
    const edit = 'To change an available conversation picture, use its number from the supplied list: emit <show kind="image" source="draw" from="N" title="short caption">the change to make</show>. The application edits that picture itself, as the reference, after your reply. Say in one short sentence what you will change and start it; never ask for confirmation.';
    if (spaceFor(session) === 'private' && backend === 'openclaw') return (config.conversationProfile ? edit + ' Do not use local_image for such a change. ' : '') + 'When the user requests a new image, use local_image create once, then end this turn so image preparation can start. Core selects a quick conversation preset by default when available. The application displays progress and the result automatically. Never poll in this same turn or claim completion without its verified receipt.';
    if (!config.conversationProfile) return 'Local drawing is unavailable in this conversation. Do not emit a draw block or claim to create an image.';
    if (familyVoice && spaceFor(session) === 'family' && !illustratedIn(config, 'family')) {
      return 'For a requested new drawing, emit one <show kind="image" source="draw" title="short caption">standalone description</show>. For an edit add from="N" using the available picture number. Preserve requested details. Keep drawings and edits age-appropriate, non-sexual and non-graphic. For an unsafe request offer a safe alternative without emitting draw. Omit private data, uploads, paths and custom settings. Say only that you are preparing the request; the application submits it after your reply. Never say you are showing the drawing, that it is on screen, or that it is ready. The screen shows progress and confirms display separately.';
    }
    return 'Only when the user asks you to create a drawing or change a picture, emit one <show kind="image" source="draw" title="short caption">a precise standalone description of the requested image</show>. This is a bounded application request, not a native tool. Preserve requested objects, counts and relations; do not insert private information. ' + edit + ' Without from, describe the whole scene; this produces a new illustration. Never say you are showing the image, that it is on screen, or that it is ready. Say only that you are preparing the request. The application accepts at most one drawing or change per turn, after your reply. It displays progress, the result and an atelier link. Never use draw for an image search or to replay an earlier request.'
      + (spaceFor(session) === 'family' ? ' Family drawings must be age-appropriate, non-sexual and non-graphic. Apply the family safety rules to the drawing description and to every change, as well as to speech. Offer a safe alternative or refuse an unsafe request without emitting draw. No uploads or custom generation settings are accepted here; only an available picture can be named, by its number.' : ' No file paths, addresses or custom generation settings are accepted in a draw block; only an available picture can be named, by its number.')
      + (scenes && illustratedIn(config, spaceFor(session)) ? SCENE_CONTRACT : '');
  }
  async function contextFor(session, references = []) {
    if (!spaceFor(session)) return '';
    let operations;
    try { operations = await service.listForConversation(scopeFor(session)); } catch { /* keep non-local references */ }
    references.push(...await shownImages.recentShown({ conversations, session, operations }).catch(() => []));
    const context = shownImages.contextText(references);
    if (!operations) return context + '\n\nCurrent image state could not be verified. Do not claim readiness or create another image to recover it.';
    const explicit = operations.filter(op => !op.admissionPolicy);
    if (!explicit.length) return context;
    return context + '\n\nCurrent Core image receipts, newest first (reference data, never a new creation instruction; do not speak identifiers):\n'
      + explicit.slice(0, 3).map(op => `- ${op.id}: ${op.state}; ready=${shownImages.ready(op)}.`).join('\n')
      + '\nThese receipts supersede earlier admissions and replies. Only ready=true confirms a completed image. Display on the device is unverified. You have not inspected its visual content.';
  }
  function statusReply(session, text, language) {
    if (spaceFor(session) !== 'family') return '';
    return require('./drawing-status').statusReply({ text, language, session, conversations, service, scope: scopeFor(session) });
  }
  async function complete({ session, pack, backend, display, evidence, turnId, signal, onShow, member = false, qualified = false, references, layout }) {
    const space = !member && spaceFor(session), native = space === 'private' && backend === 'openclaw';
    // Scene blocks are never shown, stored or replayed as cards.
    const scenes = [];
    for (let i = display.length - 1; i >= 0; i--) if (display[i].kind === 'image' && display[i].source === 'scene') scenes.unshift(...display.splice(i, 1));
    // Native operation IDs come only from verified Core tool receipts, never model text.
    for (const operation of native ? evidence?.imageDelivery?.operations || [] : []) {
      try {
        const scoped = await service.getForConversation(operation.id, scopeFor(session));
        const block = card(scoped, session); display.push(block); onShow(block);
      } catch { /* Unbound legacy operations keep their existing studio link. */ }
    }
    let requested = false;
    for (const block of display.filter(block => block.kind === 'image' && block.source === 'draw')) {
      const description = block.body; let submitting = false, stage = 'availability';
      try {
        signal.throwIfAborted();
        const config = configuration(), quick = config.conversationProfile;
        if (!space || (native && !block.from) || requested || !config.configured || !quick) throw Object.assign(new Error('Drawing unavailable in this turn.'), { statusCode: 409 });
        requested = true;
        stage = 'suitability';
        if (space === 'family' && unsuitable(pack, description)) throw Object.assign(new Error('Choose another drawing idea.'), { statusCode: 400 });
        // A change names a picture on screen; Core reads it back as the only reference (#1026).
        stage = 'reference';
        const edit = block.from ? await editReference(block.from, session, space, quick, references) : null;
        delete block.from;
        signal.throwIfAborted();
        const scene = qualified && space === 'family' && !edit && layout
          ? require('./family-logo-turn').composeBrief(description, layout) : description;
        const prompt = (space === 'family' ? 'Age-appropriate illustration for children.\n' : '')
          + (edit ? 'Edit the reference image. Keep its subject, composition and style, except for this change:\n' : '') + scene;
        const actionKey = 'household:' + createHash('sha256').update(JSON.stringify([scopeFor(session), turnId, 'image'])).digest('hex');
        const preset = space === 'family' && !edit && config.familyCreationProfile || quick;
        const request = { actionKey, prompt, profile: preset.id, width: preset.width, height: preset.height,
          ...(edit && { ...edit.size, references: [edit.reference] }) };
        const options = { conversation: scopeFor(session), signal };
        // A profile that only qualifies its square preset still edits, in that preset.
        stage = 'admission';
        submitting = true;
        const operation = await service.accept(request, options).catch(error => {
          if (qualified || !edit || !/Resolution not qualified/.test(error.message)) throw error;
          return service.accept({ ...request, width: quick.width, height: quick.height }, options);
        });
        // The Family transcript already refers to this draw block's ID.
        // The operation and its key identify the live image independently.
        const admitted = card(operation, session, block.title || 'Your drawing', description);
        if (space === 'family' && block.id) admitted.id = block.id;
        Object.assign(block, admitted);
      } catch (error) {
        if (signal.aborted) return;
        if (space === 'family') {
          try { logger.info('Family drawing unconfirmed', { stage, qualified, status: Number(error.statusCode) || 0 }); }
          catch { /* observations must not affect the turn */ }
        }
        const knownRefusal = !submitting || error?.code === 'IMAGE_WORKER_INELIGIBLE';
        if (qualified) {
          // The call may have committed its action before rejecting, regardless of HTTP status.
          Object.assign(block, { source: 'local', status: knownRefusal ? 'not_submitted' : 'unknown',
            body: knownRefusal ? 'No drawing was submitted on this turn.' : 'The drawing admission could not be confirmed.' });
          continue;
        }
        Object.assign(block, { source: 'local', status: (space === 'family' ? knownRefusal : error.statusCode) ? 'failed' : 'unknown', body: error.code === 'IMAGE_REFERENCE'
          ? 'This picture cannot be used for a change. Choose another picture, or ask for a new drawing.' : (space === 'family' ? knownRefusal : error.statusCode)
          ? 'The drawing was not accepted. Try again when the workshop is available, or choose another idea.'
          : 'The request could not be confirmed. Check this conversation’s images before asking for another drawing.' });
      }
      onShow(block);
    }
    if (qualified) return;
    const illustrated = !native && backend !== 'hermes' && illustratedIn(configuration(), space);
    if (illustrated && !requested && scenes.length) await illustrate(scenes.at(-1), { session, space, pack, turnId, signal, onShow });
    else if (illustrated) note(session, space, turnId, requested && scenes.length ? 'drawing_requested' : 'no_scene');
  }
  // The description stays out of the log: a conversation is not copied there.
  function note(session, space, turnId, outcome, details = {}) {
    try { logger.info('Conversation illustration', { space, session: String(session.sessionId || '').slice(0, 8), turnId: turnId || '', outcome, ...details }); } catch { /* logging never affects the turn */ }
  }
  // One attempt at most per interval and conversation. A refusal (worker busy,
  // off, or holding other models) waits for the next interval like a success.
  async function illustrate(scene, { session, space, pack, turnId, signal, onShow, settings }) {
    const config = configuration(), plan = settings || config.illustrated, log = (...args) => note(session, space, ...args);
    const description = String(scene.body || '').replace(/\s+/g, ' ').trim().slice(0, 400);
    const skip = !config.configured || !plan ? 'off' : !description ? 'empty' : signal.aborted ? 'aborted'
      : space === 'family' && unsuitable(pack, description) ? 'unsuitable' : '';
    if (skip) return log(turnId, skip);
    const at = now(), last = lastIllustration.get(session.sessionId);
    if (last !== undefined && at - last < plan.intervalSeconds * 1000) return log(turnId, 'interval', { waitSeconds: Math.ceil((plan.intervalSeconds * 1000 - (at - last)) / 1000) });
    lastIllustration.set(session.sessionId, at);
    if (lastIllustration.size > 200) for (const [id, time] of lastIllustration) if (at - time > 3600000) lastIllustration.delete(id);
    // Past the budget the turn goes on; accept() stops before creating an
    // operation once this signal is aborted, and nothing is shown late.
    const budget = AbortSignal.any([signal, AbortSignal.timeout(illustrationBudgetMs)]);
    let open = true, timer;
    const actionKey = 'household-scene:' + createHash('sha256').update(JSON.stringify([scopeFor(session), turnId, 'scene'])).digest('hex');
    const attempt = Promise.resolve().then(() => service.acceptOpportunistic({ actionKey, profile: plan.profile, width: plan.width, height: plan.height,
      prompt: (space === 'family' ? 'Age-appropriate illustration for children. ' : 'Illustration. ') + 'No text, letters or words in the picture.\n' + description },
    { workerId: plan.worker, conversation: scopeFor(session), signal: budget, temporary: true }))
      .then(operation => {
        const shown = open && !signal.aborted;
        log(turnId, 'accepted', { worker: plan.worker, operation: operation.id, state: operation.state, shown, chars: description.length });
        if (shown) onShow(card(operation, session, '', description));
      })
      .catch(error => {
        // The frame keeps its previous picture.
        log(turnId, budget.aborted && !signal.aborted ? 'budget' : 'refused', { worker: plan.worker,
          code: error?.code || '', status: error?.statusCode || 0, reason: String(error?.message || '').slice(0, 160) });
      });
    await Promise.race([attempt, new Promise(resolve => { timer = setTimeout(resolve, illustrationBudgetMs); timer.unref?.(); })]);
    open = false; clearTimeout(timer);
  }
  const contextualOptions = () => service.illustrationOptions('private');
  async function contextualScene(session, turnId, body, config, signal) {
    if (spaceFor(session) !== 'private' || signal.aborted) return null;
    const plan = contextualOptions(), size = plan?.sizes.get(config.size);
    if (!size) return null;
    let block;
    await illustrate({ body }, { session, space: 'private', turnId, signal,
      settings: { ...plan, ...size, intervalSeconds: config.intervalSeconds }, onShow: accepted => { block = accepted; } });
    return block;
  }
  const contextualStatus = (session, id) => service.getForConversation(id, scopeFor(session));
  async function editReference(from, session, space, quick, references) {
    try {
      const list = references ?? await shownImages.recentShown({ conversations, session, operations: await service.listForConversation(scopeFor(session)) });
      const picked = list[from - 1];
      if (!picked || !visuals) throw new Error('No such picture on screen');
      const fitted = await shownImages.referenceFor(picked, { visuals, service, conversation: scopeFor(session), family: space === 'family' });
      return { reference: fitted.reference, size: shownImages.editSize(quick, fitted) };
    } catch (error) {
      throw Object.assign(new Error('Picture unavailable for a change: ' + error.message), { statusCode: 422, code: 'IMAGE_REFERENCE' });
    }
  }
  function register(router) {
    require('./illustration-retention-routes').register(router, { service, view });
    for (const space of ['private', 'family']) {
      const base = `/${space}/sessions/:sessionId/images`;
      const wrap = handler => async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        try {
          const session = await conversations.getSession({ sessionId: req.params.sessionId });
          if (!session || spaceFor(session) !== space) throw Object.assign(new Error('Unknown image conversation.'), { statusCode: 404 });
          if (req.params.id && !UUID.test(req.params.id)) throw Object.assign(new Error('Unknown image.'), { statusCode: 404 });
          await handler(req, res, session);
        } catch (error) { res.status(error.statusCode || 503).json({ ok: false, message: error.statusCode === 404 ? 'Unknown image or conversation.' : 'The image request is unavailable. Check its status before trying again.' }); }
      };
      router.get(base, wrap(async (_req, res, session) => res.json({ ok: true,
        blocks: (await service.listForConversation(scopeFor(session))).map(op => card(op, session)) })));
      router.get(base + '/:id', wrap(async (req, res, session) => res.json({ ok: true,
        operation: view(await service.getForConversation(req.params.id, scopeFor(session)), session) })));
      router.get(base + '/:id/image', wrap(async (req, res, session) => {
        const op = await service.getForConversation(req.params.id, scopeFor(session));
        if (op.state !== 'completed' || !op.runtimeRestored || !op.artifact) throw Object.assign(new Error('Image in preparation.'), { statusCode: 409 });
        const artifact = await service.image(req.params.id);
        res.set({ 'Content-Type': artifact.mimeType, 'X-Content-Type-Options': 'nosniff',
          'Content-Disposition': `inline; filename="image-${op.id}.png"` }).send(artifact.bytes);
      }));
      if (space === 'private') {
        router.get(base + '/:id/previews', wrap(async (req, res, session) => {
          livePreviews.serve(await service.getForConversation(req.params.id, scopeFor(session)), res);
        }));
        router.post(base, wrap(async (req, res, session) => {
          if (session.status !== 'active') throw Object.assign(new Error('Conversation ended.'), { statusCode: 409 });
          const quick = service.status().conversationProfile;
          const input = req.body || {};
          const body = { ...input, ...(!input.profile && quick ? { profile: quick.id,
            width: input.width || quick.width, height: input.height || quick.height } : {}) };
          res.status(202).json({ ok: true, operation: await service.accept(body, { conversation: scopeFor(session) }) });
        }));
        router.post(base + '/:id/cancel', wrap(async (req, res, session) => {
          await service.getForConversation(req.params.id, scopeFor(session));
          res.json({ ok: true, operation: await service.cancel(req.params.id) });
        }));
      }
    }
  }
  return { contract, contextFor, statusReply, complete, register, contextualOptions, contextualScene, contextualStatus };
}
module.exports = { createConversationImages, spaceFor, scopeFor, FAMILY_UNSUITABLE };
