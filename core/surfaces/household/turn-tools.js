'use strict';

const { turnActivityTools, familyToolset } = require('./family-tools');

function bind({ session, ownerScreen, entry, event, kitchenTimer, tidySession, familyCards, language, features,
  inputOnly, consult, guardianSession, safety, backend, picture, isOpening, member, target, timerContext, familyToolTurn, readerSound,
  env, coveredWeather, navigation, screenRead, soundTurnId, artxDisplayId, sounds, artx, ambient, familyInbox, plants }) {
  const eligible = !inputOnly && !entry.ephemeral && !consult && !guardianSession && !entry.attachments.length && !safety.flagIds?.length;
  const activity = turnActivityTools({ eligible, session, entry, language, kitchenTimer, tidySession, familyCards, plants });
  const onTimer = timer => event('timer', { timer });
  const personal = ownerScreen && backend === 'agentx' && entry.clientTurnId && (!session.agentId || session.agentId === 'main')
    && !picture && !isOpening && !member && !entry.workId && !target;
  const localTimer = (familyToolTurn || personal) && activity.kitchenTimer
    ? familyToolset({}, { features, onTimer, toolDeps: { kitchenTimer: { ...activity.kitchenTimer, surface: personal ? 'personal' : 'family' } } }) : null;
  if (localTimer) localTimer.previousExchange = timerContext;
  const familyTools = familyToolTurn || readerSound ? familyToolset(env, {
    features: familyToolTurn ? features : undefined, weatherAnswersRequest: Boolean(coveredWeather), navigation, screenRead,
    soundOnly: readerSound, soundTurnId, artxDisplayId, artxRequestId: entry.clientTurnId || entry.imageTurnId,
    toolDeps: { sounds, artx, ambient, familyCards, familyInbox, tidy: activity.tidy, plants: activity.plants }
  }) : null;
  return { familyTools, localTimer };
}

// Keep existing grants and dispatch both catalogs through their original executors.
function scopedTools(base, extra) {
  if (!base) return extra;
  return { ...base, names: [...extra.names, ...base.names], definitions: [...extra.definitions, ...base.definitions],
    execute(call, options) {
      return (extra.names.includes(call?.function?.name) ? extra : base).execute(call, options);
    } };
}

module.exports = { bind, scopedTools };
