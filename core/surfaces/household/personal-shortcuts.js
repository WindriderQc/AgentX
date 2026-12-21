'use strict';

// This is a dependency of the turn handler, never a browser preference.
// A miss must leave the full request and the authorized model offer intact.
// Keep access checks, safety, confirmations and tool execution out of here.
module.exports = Object.freeze({
  automaticPage: (pages, text) => pages.automaticPage?.(text),
  deviceHint: (pages, text) => pages.homeAssistantDeviceForText?.(text),
  video: (...args) => require('./personal-video').prepareVideoReply(...args),
  picture: (...args) => require('./family-picture-lookup').preparePersonalPublicPicture(...args),
  kidsTasks: (...args) => require('./family-pages').kidsTasksView(...args),
  navigation: (...args) => require('./family-pages').forTurn(...args),
  page: (...args) => require('./direct-screen-view').directScreenView(...args),
  timer: (...args) => require('./personal-kitchen-timer').prepareTimerReply(...args),
  sound: (...args) => require('./turn-tools').preselectSound(...args),
  pipeline: (...args) => require('./pipeline-turn-facts').statusReply(...args),
  model: (...args) => require('./model-turn-facts').modelReply(...args)
});
