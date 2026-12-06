'use strict';
function createConversationCapabilities() {
  return {
    hermesProfiles: Object.freeze({
      createSource: require('./hermesProfileSource').createHermesProfileSource,
      installPlayground: require('../../../routes/playground-hermes').installPlayground
    }),
    conversationWorks: require('../conversationWorks/capability'),
    conversationRecaps: require('../conversationRecapService').createConversationRecapService(),
    conversationPreferences: require('../conversationPreferences/service').createConversationPreferences()
  };
}
module.exports = { createConversationCapabilities };
