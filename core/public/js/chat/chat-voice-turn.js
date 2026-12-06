/**
 * One spoken Playground turn through the ordinary send path: same model, host,
 * persona, history and persistence as a typed message, with optional chat sources. Only spoken deltas are forwarded to the voice loop so speech
 * starts before the reply ends.
 */
export function createVoiceTurn({ elements, state, helpers, usesAgent = () => false, useChatSources = () => false }) {
  function stop() {
    const controller = state.streamAbortController;
    if (!controller) return;
    state.streamStopRequestedController = controller;
    controller.abort();
  }

  async function send(text, { signal, onDelta, onSayEnd, turnId, requestedVoice } = {}) {
    const message = String(text || '').trim();
    if (!message) return { text: '' };
    if (state.sending || state.streamAbortController) throw new Error('A reply is already running in the Playground.');
    const allowSources = useChatSources();
    if (usesAgent() && !allowSources) {
      throw new Error('Choose a model, or enable chat sources for voice to use the selected agent.');
    }
    signal?.throwIfAborted();
    const turn = { id: turnId, useChatSources: allowSources, requestedVoice, onDelta, onSayEnd, done: false, text: '' };
    const draft = elements.messageInput.value;
    state.voiceTurn = turn;
    signal?.addEventListener('abort', stop, { once: true });
    elements.messageInput.value = message;
    try {
      await helpers.sendMessage();
    } finally {
      signal?.removeEventListener('abort', stop);
      if (state.voiceTurn === turn) state.voiceTurn = null;
      // A typed draft survives a spoken turn, sent or refused; new typing wins.
      if ([message, ''].includes(elements.messageInput.value)) elements.messageInput.value = draft;
    }
    if (!turn.done) throw new Error(elements.feedback?.textContent?.trim() || 'The Playground did not send this turn.');
    return { text: turn.text };
  }

  return { send, stop };
}

/** Called by the send path: forward a streamed token to an active spoken turn. */
export function voiceTurnDelta(state, content) {
  if (content) state.voiceTurn?.onDelta?.(content);
}

/** Called by the send path once the assistant reply is complete. */
export function voiceTurnDone(state, content) {
  if (!state.voiceTurn) return;
  state.voiceTurn.done = true;
  state.voiceTurn.text = content || '';
}
