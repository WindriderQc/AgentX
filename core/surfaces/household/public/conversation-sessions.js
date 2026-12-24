/* Opening the microphone only needs the local selection. A retained session
   belongs to a real turn, except when an enabled native warm-up needs it. */
(function (root) {
  'use strict';
  function create({ family, runtime, api, sessionBase, selected, reset, onReady, onPrivacyChange }) {
    const drafts = new WeakMap();
    const scope = family ? { packId: 'kidx_nestor', scopeId: 'family', modeId: 'family' }
      : { packId: 'personal_operator', scopeId: 'personal' };

    async function persist(prefs, signal) {
      signal.throwIfAborted();
      const { session } = await api(sessionBase, { method: 'POST', signal, body: JSON.stringify(prefs) });
      signal.throwIfAborted();
      if (!session?.sessionId) throw new Error('Conversation unavailable.');
      await onReady(session, prefs, signal);
      return session;
    }

    async function start(prefs, signal) {
      reset();
      const input = { ...prefs, ...scope, label: prefs.label || selected().name };
      if (!family && input.backend === 'openclaw' && !input.ephemeral && runtime?.openClawVoiceWarmup) {
        return persist(input, signal);
      }
      const draft = { ...input, defaultLanguage: runtime?.defaultLanguage };
      drafts.set(draft, { input });
      return draft;
    }

    async function allocate(session, policy, signal) {
      const draft = drafts.get(session);
      if (!draft) return session;
      // Spoken and typed input can reach this point concurrently. Share the
      // original allocation, then apply any privacy transition to that identity.
      if (!draft.pending) {
        const input = family ? draft.input : { ...draft.input, ...policy };
        draft.pending = persist(input, signal).catch(error => { draft.pending = null; throw error; });
      }
      const saved = await draft.pending;
      signal.throwIfAborted();
      return saved;
    }
    async function prepare(current, choice, signal) {
      const session = await allocate(current, choice, signal);
      if (family) return session;
      const target = choice.ephemeral ? choice.backend || session.backend : session.backend;
      if (Boolean(session.ephemeral) === choice.ephemeral && session.ephemeralExplicit === choice.ephemeralExplicit && target === session.backend) return session;
      const { backend: _backend, ...policy } = choice;
      const data = await api(sessionBase + '/' + encodeURIComponent(session.sessionId) + '/privacy', {
        method: 'POST', signal, body: JSON.stringify({ ...policy, ...(target !== session.backend ? { backend: target } : {}) }) });
      signal.throwIfAborted();
      onPrivacyChange(data);
      return data.session;
    }
    return { start, prepare };
  }
  root.HouseholdSessions = { create };
  if (typeof module !== 'undefined') module.exports = root.HouseholdSessions;
})(typeof window !== 'undefined' ? window : globalThis);
