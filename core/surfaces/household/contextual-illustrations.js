'use strict';

const { createContextualIllustrator, SCENE_FORMAT } = require('../../src/services/conversations/contextualIllustrator');
const { createContextualIllustrationSettings } = require('../../src/services/conversations/contextualIllustrationSettings');
const { registerPreferenceRoutes } = require('../../src/services/conversationPreferences/routes');

const scopeFor = session => ({ sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId });

function registerContextualIllustrations({ router, conversations, inference, consumerContract, taskType, preferenceStore, images, eligible, logger }) {
  const settings = createContextualIllustrationSettings({ preferenceStore, options: images.contextualOptions });
  const illustrator = createContextualIllustrator({
    settings,
    listTurns: (session, turns) => conversations.listTurns({ ...scopeFor(session), interrupted: { $ne: true },
      outcome: { $in: ['completed', 'not_recorded', null] }, origin: { $in: ['human', '', null] } },
    { sort: { createdAt: -1, _id: -1 }, limit: turns * 3 }),
    choose: async (messages, traceId) => {
      const result = await inference.execute({ mode: 'chat', executionSource: 'local', taskType,
        messages, stream: false, think: false, temperature: 0, max_tokens: 200, format: SCENE_FORMAT,
        callerDetail: 'agentx-household/contextual-illustration', timeoutMs: 30000 },
      { consumerContract, attribution: { runtime: 'agentx', correlationId: 'contextual-illustration:' + traceId } });
      return result?.ok ? result.body?.message?.content || result.body?.response || result.body?.choices?.[0]?.message?.content : null;
    },
    render: async (session, turnId, scene, config, signal) => {
      const current = await conversations.getSession(scopeFor(session));
      return eligible(current) && images.contextualScene(current, turnId, scene, config, signal);
    },
    inspect: images.contextualStatus,
    observe: (outcome, turnId) => logger?.info('Contextual illustration', { outcome, turnId })
  });
  registerPreferenceRoutes(router, { base: '/private/contextual-images/preferences', serviceFor: () => settings,
    onSaved: () => illustrator.reconfigure() });
  return { ...illustrator, settings, onSaved: () => illustrator.reconfigure() };
}

module.exports = { registerContextualIllustrations };
