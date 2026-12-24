'use strict';

const { localUrl } = require('../images/config');
const { getPinnedEntries, isEmbeddingModelName } = require('../hostPinPrimitives');
const { hostUrlKey } = require('../../../../shared/ollamaHostConfig');
const { resolvePrincipalAlias, PRINCIPAL_MODEL_ALIAS } = require('./principalAlias');
const { reducedRequest, decorate, statusResult } = require('./conversationContinuityContext');
const { reasonOf, primaryHosts, describe, readQueue, boundedRead } = require('./conversationContinuityStatus');
const { safeOccupation } = require('./conversationRelayContinuation');
const familyActivity = require('./familyActivity');
const familyPreference = require('./familyPrimaryPreference');
const familyHandoff = require('../conversations/familyHandoff');
const { remoteModel } = require('./localToolOffer');
const { activeRun, sameActiveRun, interactiveRequest, nativeRelayLimit } = require('./conversationIntent');

const ENV = 'AGENTX_CONVERSATION_CONTINUITY_JSON';
const SAFE_REFUSALS = new Set(['PRINCIPAL_MODEL_UNAVAILABLE', 'BENCHMARK_CLAIM_ACTIVE',
  'HOST_SESSION_HOLD_BUSY', 'RUNTIME_INFERENCE_ADMISSION_DENIED', 'RUNTIME_INFERENCE_RECOVERY_REQUIRED',
  'INFERENCE_CONTEXT_POLICY_UNAVAILABLE']);

function parse(raw) {
  if (!raw?.trim()) return null;
  const value = JSON.parse(raw);
  if (!value || Array.isArray(value) || typeof value !== 'object'
    || Object.keys(value).some(key => !['hosts', 'models', 'maxOutputTokens', 'maxInputChars'].includes(key))) throw new Error('Invalid continuity policy');
  if (!Array.isArray(value.hosts) || !value.hosts.length || value.hosts.length > 4
    || value.hosts.some(host => !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(host))) throw new Error('Continuity needs registered host keys');
  const models = value.models || [PRINCIPAL_MODEL_ALIAS];
  if (!Array.isArray(models) || !models.length || models.length > 8 || models.some(model => typeof model !== 'string'
    || !model.trim() || model.length > 200 || remoteModel(model))) throw new Error('Invalid local conversation models');
  const maxOutputTokens = value.maxOutputTokens ?? 384;
  const maxInputChars = value.maxInputChars ?? 12000;
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 128 || maxOutputTokens > 1024
    || !Number.isInteger(maxInputChars) || maxInputChars < 2048 || maxInputChars > 24000) throw new Error('Invalid continuity context limits');
  return { hosts: [...new Set(value.hosts)], models, maxOutputTokens, maxInputChars };
}

function safeRefusal(error) {
  if (error?.failure?.safeToRetry === false) return false;
  return SAFE_REFUSALS.has(error?.code) || error?.ollamaRequestNotSent === true || error?.cause?.ollamaRequestNotSent === true;
}

function imageReservation(error) {
  const failure = error.failure;
  return error.code === 'RUNTIME_INFERENCE_ADMISSION_DENIED' && failure?.cause === 'workload_reserved'
    && familyHandoff.categoryFor({ occupied: safeOccupation(failure), cause: failure.cause, holder: failure.holder }) === 'image_reserved';
}

function requireResult(result) {
  if (!result || typeof result.ok !== 'boolean') throw Object.assign(new Error('Native inference result is unverified'),
    { code: 'INFERENCE_UPSTREAM_UNAVAILABLE', statusCode: 502 });
  return result;
}

function createConversationContinuity({ execute, readSnapshot, deps, validate, readWork = readQueue, readActivity = familyActivity.readActivity,
  readPolicy = () => process.env[ENV], observeFamilyOccupation, readPrimaryRelease = familyPreference.readRelease, log = require('../../../config/logger') }) {
  return async (request, options = {}) => {
    let policy;
    try { policy = parse(readPolicy()); } catch {
      log.warn('Conversation continuity policy is invalid; strict routing retained'); return null;
    }
    // A trusted surface can supply the human dialogue separately from a
    // structured decision made only by its primary. HTTP clients cannot
    // set this option. Both paths still need an interactive final message.
    const dialogue = options.relayRequest || request;
    if (!policy || (!options.taskRoute && !policy.models.includes(request.model))
      || !interactiveRequest(dialogue) || (dialogue !== request && (dialogue.mode !== request.mode
        || !interactiveRequest({ ...request, format: dialogue.format })))
      || options.benchmarkClaims || options.codingCapacity || options.reportAuthority || options.reportEscalation
      || options.contentRetention === 'ephemeral' || request.exclusiveHost || options.exclusiveHost) return null;
    const signal = options.signal;
    const family = Boolean(options.requireOccupied && options.familyInstructions && !options.observeOccupation);
    // Household shows attribution separately. External gateways still need the fallback notice.
    const directReply = family || options.directRelay === true;
    const textGuardian = family && options.familyDialogue && options.dialogueChannel === 'text'
      && options.taskRoute && options.allowUnavailable && !options.requiresFamilyPrimary;
    function unavailable(detail, reason, refusal, category) {
      return statusResult(request, detail, reason, refusal,
        family ? familyHandoff.limitation(reason, category, options.speechLanguage) : null, category);
    }
    signal?.throwIfAborted();
    validate?.(request);
    let snapshot;
    // The gateway already resolved and authorized this exact routing snapshot.
    try { snapshot = options.routingSnapshot || await boundedRead(() => readSnapshot({ includeCatalog: false,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(3000)]) : AbortSignal.timeout(3000) }), 3000, signal);
      if (!snapshot) throw new Error('routing read unavailable'); }
    catch (error) {
      if (signal?.aborted) throw error;
      return unavailable('Core ne peut pas vérifier l’état du routage pour le moment.', 'routing_unavailable');
    }
    let target = options.primaryTarget || null;
    const currentActivity = async () => {
      const observed = await boundedRead(() => readActivity(target), 500, signal).catch(() => null);
      signal?.throwIfAborted();
      return familyHandoff.categoryOf(observed);
    };
    let failure, executePrimary;
    let occupation = null;
    if (typeof options.observeOccupation === 'function') {
      occupation = { ...await options.observeOccupation() };
      if (!activeRun(occupation, options.occupationAuthority, options.followUpTurnId)
          || (options.origin && !sameActiveRun(occupation, options.origin))) {
        return statusResult(request, 'Le travail natif attend une réconciliation; son occupation n’est pas prouvée.', 'occupation_unknown');
      }
    }
    try {
      target = options.taskRoute ? snapshot.tasks?.[request.taskType] : resolvePrincipalAlias(snapshot, request.model) || target;
      if (options.taskRoute) {
        // The selected surface task owns its own pin and context. In particular,
        // Family does not depend on the personal daily_operator route.
        if (!target?.model || !target.pinAligned || !(target.contextSize > 0) || !target.hostUrl
            || (!policy.models.includes(target.model) && !policy.models.includes(PRINCIPAL_MODEL_ALIAS))) return null;
        target = { ...target, numCtx: target.contextSize };
      }
      if (!target) {
        const entry = Object.values(snapshot.tasks || {}).find(row => row.model === request.model && row.hostUrl && row.pinAligned);
        if (!entry) return null; // explicit models keep the existing effective-model gate
        target = { ...entry, numCtx: entry.contextSize, exclusiveHost: false };
      }
      try { localUrl(target.hostUrl); } catch {
        throw Object.assign(new Error('Conversation continuity requires local/LAN inference'), { code: 'INFERENCE_HOST_INVALID', statusCode: 409 });
      }
      if (remoteModel(target.model)) throw Object.assign(new Error('Conversation continuity requires a local principal'), {
        code: 'INFERENCE_HOST_INVALID', statusCode: 409 });
      if (family && !options.requiresFamilyPrimary && familyActivity.asksActivity(dialogue.messages?.at(-1)?.content)) {
        const category = await currentActivity();
        return statusResult(request, '', 'family_activity', null, familyHandoff.description(category, options.speechLanguage), category);
      }
      if (typeof options.observeOccupation === 'function') {
        failure = { code: 'NATIVE_WORK_ACTIVE' };
      } else {
        // Reserve an idle primary atomically. Its other resident models can
        // stay loaded between turns, including the document search model.
        executePrimary = (extraRetry = {}) => execute({ ...request, model: target.model, exclusiveHost: false,
          options: { ...request.options, ...(target.numCtx && { num_ctx: target.numCtx }) } }, {
          signal, consumerContract: options.consumerContract, hostUrl: target.hostUrl,
          ...(options.observePromptPrefix && { observePromptPrefix: true }),
          ...(options.localToolOffer && { localToolOffer: options.localToolOffer }),
          ...(options.dialogueHistory && { dialogueHistory: { ...options.dialogueHistory, laneContext: target.topology?.laneContext } }),
          requireIdleHost: Boolean(options.requireOccupied && !options.observeOccupation),
          ...(target.topology && { topology: target.topology }),
          // Voice has a scoped guardian. Family text only skips the yield wait
          // for a verified image reservation on this turn's principal.
          retry: { enabled: false, ...(options.requireOccupied && options.relayHostKey && { skipInteractiveWait: true }),
            ...(textGuardian && { skipWorkloadWait: imageReservation }), ...extraRetry },
          conversationContinuity: { state: 'primary', reason: null, limited: false, contextReduced: false }
        });
        return requireResult(await executePrimary());
      }
    } catch (error) {
      if (signal?.aborted || !safeRefusal(error)) throw error;
      failure = error;
    }
    const unavailableRelay = options.allowUnavailable === true && !options.observeOccupation
      && (options.taskRoute === true || request.model === PRINCIPAL_MODEL_ALIAS);
    if (executePrimary && target?.hostUrl && options.requireOccupied && unavailableRelay && options.familyPrimaryPreference?.enabled) {
      const preferred = await familyPreference.preferReleasedPrimary({
        scope: options.familyPrimaryPreference, firstError: failure, identity: familyPreference.fromRefusal(failure),
        signal, isSafeRefusal: error => safeRefusal(error) && (error?.failure?.safeToRetry === true
          || error?.ollamaRequestNotSent === true || error?.cause?.ollamaRequestNotSent === true),
        readRelease: readPrimaryRelease,
        executePrimary: () => executePrimary({ skipInteractiveWait: true }),
        notify: options.onPrimaryWait, windowMs: options.familyPrimaryPreference.windowMs
      });
      if (preferred.action === 'primary') return requireResult(preferred.result);
      failure = preferred.error;
    }
    const occupied = Boolean(occupation || safeOccupation(failure?.failure));
    const primaryRefusal = occupation ? null : { code: failure.code,
      ...(failure.failure?.cause && { cause: failure.failure.cause }) };
    // The refusal proves this turn was not dispatched. Other owners retain
    // their original in-flight work, including an uncertain outcome.
    if (options.requireOccupied && !occupied && !unavailableRelay) {
      return unavailable('Le cerveau principal est indisponible; aucune occupation active n’est prouvée.', 'occupation_unknown', primaryRefusal);
    }
    if (occupied && primaryRefusal?.code === 'RUNTIME_INFERENCE_ADMISSION_DENIED' && primaryRefusal.cause === 'inference_active'
        && options.familyInstructions && options.busyWeatherReply) {
      signal?.throwIfAborted();
      return statusResult(request, '', 'family_weather', primaryRefusal, options.busyWeatherReply);
    }
    if (occupation && options.directRelay === true) {
      const limit = nativeRelayLimit(dialogue.messages);
      if (limit) return statusResult(request, limit.text, limit.reason, null, limit.text);
    }
    const reason = occupation ? (occupation.authority === 'hermes' ? 'hermes_active' : 'native_active') : reasonOf(failure);
    let familyCategory = family
      ? familyHandoff.categoryFor({ occupied, cause: primaryRefusal?.cause, holder: failure?.failure?.holder, reason }) : null;
    // A pre-dispatch claim can precede the native holder observation. This
    // read informs the wording only. It cannot authorize a retry or a tool.
    if (familyCategory === 'unknown' && (failure.code === 'BENCHMARK_CLAIM_ACTIVE'
        || primaryRefusal?.cause === 'admission_conflict_unclassified')) familyCategory = await currentActivity();
    if (options.requiresFamilyPrimary === true && options.taskRoute === true && options.requireOccupied === true
        && options.allowUnavailable === true && !options.observeOccupation) {
      return unavailable('Le dessin n’a pas été lancé.', 'family_primary_required', primaryRefusal, familyCategory);
    }
    const work = options.requireOccupied ? null : await boundedRead(readWork, 1500, signal).catch(() => null);
    signal?.throwIfAborted();
    const principalEndpoints = primaryHosts(snapshot, target);
    const status = occupation ? 'Le travail demandé continue dans son exécution d’origine. Sa durée restante est inconnue.'
      : familyCategory ? familyHandoff.description(familyCategory, options.speechLanguage)
        : describe(failure, principalEndpoints, work);
    const visited = new Set(principalEndpoints.map(hostUrlKey));
    let contextUnavailable = false;
    for (const hostKey of policy.hosts) {
      if (options.relayHostKey && options.relayHostKey !== hostKey) continue;
      signal?.throwIfAborted();
      const url = snapshot.hosts?.[hostKey];
      let hostUrl;
      try { hostUrl = localUrl(url); if (new URL(hostUrl).pathname !== '/') continue; } catch { continue; }
      const key = hostUrlKey(hostUrl);
      if (visited.has(key)) continue;
      visited.add(key);
      // The pin, current residency, native admission and context all have to
      // agree. Never load a new model or borrow an unregistered/cloud endpoint.
      let pref, pin;
      try {
        pref = await boundedRead(() => deps.hostPreferenceService.getByHost(hostUrl), 1500, signal);
        // Embedding pins can precede the conversation pin on a shared host.
        // Preserve pin order and require residency of that exact first chat pin.
        pin = getPinnedEntries(pref).find(entry => !isEmbeddingModelName(entry.model));
        if (!pin?.model || remoteModel(pin.model) || !(pin.contextSize > 0)) continue;
        await deps.assertHostAvailableForConsumer(hostUrl, { model: pin.model,
          callerDetail: 'conversation-continuity', path: 'conversation-continuity' });
        const probe = await deps.fetch(`${hostUrl}/api/ps`, { signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500) });
        if (!probe.ok) continue;
        const resident = (await probe.json()).models?.find(row => deps.modelsMatch(row.name || row.model, pin.model));
        if (!resident || resident.remote_model || resident.remote_host || remoteModel(resident.name || resident.model)
            || Number(resident.context_length) !== Number(pin.contextSize)) continue;
      } catch { if (signal?.aborted) signal.throwIfAborted(); continue; }
      const notice = directReply ? ''
        : `Message automatique d’AgentX — Petit contretemps : Nestor passe en mode de secours local avec son gardien, avec un contexte récent réduit et sans outils d’action. ${status}`;
      const reduced = reducedRequest(dialogue, { ...policy, model: pin.model, directReply,
        contextSize: Number(pin.contextSize), status: familyCategory === 'unknown' ? '' : status, presentation: options.relayPresentation, familyInstructions: options.familyInstructions,
        familyDialogue: options.familyDialogue, relayTools: options.relayTools });
      // A later resident pin can have a larger window. No call has been sent.
      if (!reduced) { contextUnavailable = true; continue; }
      const continuity = { state: 'backup', reason, limited: true, contextReduced: true,
        model: pin.model, hostKey, ...(familyCategory && { handoffCategory: familyCategory }), ...(primaryRefusal && { primaryRefusal }),
        ...(occupation && { relayFor: { authority: occupation.authority, runId: occupation.runId, sessionKey: occupation.sessionKey, turnId: occupation.turnId } }) };
      const routing = { degraded: true, reason, fallbackFrom: { model: target?.model || null, host: target?.hostKey || null },
        fallbackTo: { model: pin.model, host: hostKey } };
      try {
        if (occupation) {
          const current = await options.observeOccupation();
          if (!sameActiveRun(current, occupation)) {
            return statusResult(request, 'Le travail natif a changé; reprends avec Nestor au prochain tour.', 'occupation_changed');
          }
        }
        const result = await execute(reduced, { signal, consumerContract: options.consumerContract, hostUrl,
          degraded: routing, conversationContinuity: { ...continuity,
            lane: { role: 'conversation', mode: 'continuity', group: null, laneContext: Number(pin.contextSize) } },
          retry: { enabled: false } });
        const received = decorate(requireResult(result), { notice, continuity });
        if (options.relayTools && reduced.messages && options.requireOccupied) received.relayContinuation = require('./conversationRelayContinuation').createRelayContinuation({
          reduced, target, execute, options, hostUrl, routing, continuity, maxInputChars: policy.maxInputChars, observeFamilyOccupation, occupation, signal,
          requireOccupation: occupied });
        return received;
      } catch (error) {
        const contextRefusal = error?.code === 'LANE_CONTEXT_EXCEEDED' && error.failure?.safeToRetry !== false;
        if (signal?.aborted || (!safeRefusal(error) && !contextRefusal)) throw error;
      }
    }
    const language = options.familyMaintenanceLanguage;
    if (!contextUnavailable && familyCategory === 'maintenance_active' && (language === 'fr' || language === 'en')) {
      const message = familyHandoff.maintenanceMessages[language];
      const result = statusResult(request, message, reason, primaryRefusal, message, familyCategory);
      result.metadata.conversationContinuity.speechLanguage = language;
      return result;
    }
    return unavailable(status, contextUnavailable ? 'backup_context_unavailable' : reason, primaryRefusal, familyCategory);
  };
}

module.exports = { ENV, parse, safeRefusal, createConversationContinuity };
