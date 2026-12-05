'use strict';
function createConversationCapabilities() {
  return {
    hermesProfiles: Object.freeze({ createSource: require('./hermesProfileSource').createHermesProfileSource }),
    conversationWorks: require('../conversationWorks/capability'),
    conversationRecaps: require('../conversationRecapService').createConversationRecapService(),
    conversationPreferences: require('../conversationPreferences/service').createConversationPreferences()
  };
}
module.exports = { createConversationCapabilities };
