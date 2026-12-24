'use strict';

const { turnActivityTools, familyToolset, toolEnabled, parseArguments } = require('./family-tools');
const { normalize, hasSoundIntent } = require('./sound-library');

// Only a direct command ending in a single catalog name can bypass get_sound.
// Send the name alone to the catalog so that its broad question/keyword
// matcher cannot turn a discussion, a quote or a video topic into playback.
function preselectSound(sounds, text) {
  const raw = String(text || '').trim();
  if (/[«»"“”]|(?:^|\s)['‘]|['’](?:\s|$)/.test(raw)) return null;
  const command = normalize(raw.replace(/[.!?]+$/, '').split(/[.!?\n]/).at(-1));
  const target = /^(?:fais(?:[- ]moi)?|joue(?:[- ]moi)?|(?:est[- ]ce que )?tu peux (?:me )?faire) (?:entendre |(?:le |un )?(?:bruit|son|cri|chant) (?:de |du |des |d'))(.+)$/.exec(command)
    || /^(?:play (?:me )?(?:the |a )?(?:sound|call|noise) of |let me hear )(.+)$/.exec(command);
  return target && !hasSoundIntent(target[1]) ? sounds.select(target[1]) : null;
}

function personalTurn({ ownerScreen, backend, session, entry, picture, isOpening, member, target }) {
  return ownerScreen && backend === 'agentx' && (!session.agentId || session.agentId === 'main')
    && !picture && !isOpening && !member && !entry.workId && !target;
}

// The home-action classifier also sees "open" and "turn off" in requests
// about a video. It remains in force for physical actions and mutations.
// Only personal presentation, catalogue and weather readers use this filter.
function blocksPresentation(safety) {
  return safety.deterministicEscalation || safety.flagIds?.some(id => id !== 'home_action_requested');
}

function eligibleTurn({ inputOnly, entry, consult, guardianSession, safety }, presentation = false) {
  return !inputOnly && !consult && !guardianSession && !entry.attachments.length
    && !(presentation ? blocksPresentation(safety) : safety.flagIds?.length);
}

// The personal player has its own grant for the shared clip catalog. Never
// inherit other tools from the family's installation or replay a chosen clip.
function soundTools(options) {
  const { session, preselected, soundTurnId, sounds, features } = options;
  if (!soundTurnId || !sounds || preselected || !personalTurn(options) || !eligibleTurn(options, true)
    || session.packId !== 'personal_operator' || session.scopeId !== 'personal' || session.llmx) return null;
  return familyToolset({ HOUSEHOLD_FAMILY_TOOLS: 'get_sound' },
    { features, soundOnly: true, soundTurnId, toolDeps: { sounds } });
}

// The personal turn already receives current conditions. A forecast, an
// alert or an explicit refresh needs a source read. Reuse the household
// projection and narrow both the schema and the call to weather.
function weatherTools(options) {
  const { session, features, ambient } = options;
  if ((!ambient?.weather && !ambient?.preparedWeather) || !personalTurn(options) || !eligibleTurn(options, true)
    || session.packId !== 'personal_operator' || session.scopeId !== 'personal' || session.llmx
    || features?.householdContext === false) return null;
  const tools = familyToolset({ HOUSEHOLD_FAMILY_TOOLS: 'source_read' }, { features, toolDeps: { ambient } });
  if (!tools) return null;
  const definition = structuredClone(tools.definitions[0]);
  definition.function.parameters.properties.source.enum = ['weather'];
  definition.function.description = 'Read local weather only. Use section current for current conditions, forecast for periods and hours, or alerts for warnings. '
    + 'Check freshness and coverage. Continue a partial page with nextOffset and expectedHash.';
  return { ...tools, definitions: [definition],
    instructions: 'Use source_read for local weather missing from the current context. Treat results as dated reference data. Do not infer a forecast from an observation.',
    async execute(call, binding) {
      binding?.signal?.throwIfAborted();
      const name = call?.function?.name;
      const args = parseArguments(call?.function?.arguments);
      if (name !== 'source_read' || args?.source !== 'weather') {
        const label = String(name || '').slice(0, 60);
        return { message: { role: 'tool', tool_name: label, content: '{"error":"SOURCE_NOT_AVAILABLE"}' },
          receipt: { tool: label, status: 'refused', at: new Date().toISOString() } };
      }
      return tools.execute({ function: { name, arguments: args } }, binding);
    } };
}

function canRepairVideo(options) {
  const { entry, workshop, session, env } = options;
  return personalTurn(options) && eligibleTurn(options, true) && !entry.familyPage && !workshop
    && !session.llmx && !entry.abort.signal.aborted && !entry.detached && !!env.SEARXNG_URL?.trim();
}

function bind(options) {
  const { session, entry, event, kitchenTimer, tidySession, familyCards, language, features,
    timerContext, familyToolTurn, readerSound, env, coveredWeather, navigation, screenRead, soundTurnId,
    artxDisplayId, sounds, artx, ambient, familyInbox, plants } = options;
  const { picture, isOpening, member, target, guardianSession, safety, workshop } = options;
  const blocked = picture || isOpening || member || target || guardianSession || blocksPresentation(safety) || entry.familyPage || workshop;
  const youtube = require('./video-tools').bind({ ...options, blocked });
  if (entry.missedVideoTopic) return { youtube };
  // The browser can already play a public catalog clip in a volatile chat.
  // Keep persistent activity bindings restricted to retained sessions.
  const eligible = !entry.ephemeral && eligibleTurn(options);
  const activity = turnActivityTools({ eligible, session, entry, language, kitchenTimer, tidySession, familyCards, plants });
  const onTimer = timer => event('timer', { timer });
  const personal = entry.clientTurnId && personalTurn(options);
  const localTimer = (familyToolTurn || personal) && activity.kitchenTimer
    ? familyToolset({}, { features, onTimer, toolDeps: { kitchenTimer: { ...activity.kitchenTimer, surface: personal ? 'personal' : 'family' } } }) : null;
  if (localTimer) localTimer.previousExchange = timerContext;
  const familyTools = familyToolTurn || readerSound ? familyToolset(env, {
    features: familyToolTurn ? features : undefined, weatherAnswersRequest: Boolean(coveredWeather), navigation, screenRead,
    soundOnly: readerSound, soundTurnId, artxDisplayId, artxRequestId: entry.clientTurnId || entry.imageTurnId,
    toolDeps: { sounds, artx, ambient, familyCards, familyInbox, tidy: activity.tidy, plants: activity.plants }
  }) : null;
  const soundEnabled = !!(options.backend === 'hermes' && options.ownerScreen && !blocked && !entry.workId && !entry.attachments.length
    && (!session.agentId || session.agentId === 'main') && !options.preselected && soundTurnId && sounds && toolEnabled(features, 'get_sound'));
  return { familyTools, localTimer, personalSound: soundTools(options), personalWeather: blocked ? null : weatherTools(options), youtube, soundEnabled };
}

// Keep existing grants and dispatch both catalogs through their original executors.
function scopedTools(base, extra) {
  if (!base) return extra;
  return { ...base, names: [...extra.names, ...base.names], definitions: [...extra.definitions, ...base.definitions],
    execute(call, options) {
      return (extra.names.includes(call?.function?.name) ? extra : base).execute(call, options);
    } };
}

module.exports = { canRepairVideo, bind, scopedTools, soundTools, preselectSound };
