import { voiceTurnDone, voiceTurnDelta } from './chat-voice-turn.js';
import { trackPlaygroundRequest } from './playground-turn-receipt.js';

async function post(resource, body, signal) {
  const res = await fetch('/api/playground/hermes/' + resource, { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal });
  if (res.status === 409 && (await res.json().catch(() => null))?.terminal === true) {
    throw Object.assign(new Error('This turn ended without a confirmed reply. You can send a new turn.'), { terminal: true });
  }
  if (!res.ok) throw new Error(res.status === 403 ? 'This private profile or conversation is unavailable.' : 'Hermes could not confirm this turn.');
  return res.json();
}

// A native thread has a different identity from a general Playground history row.
// The private source receives one explicit utterance and owns durable replay.
export async function sendHermesTurn({ state, elements, helpers }, selection, text, announceTurn) {
  const profileId = selection.model.slice('hermes:agent:'.length);
  if (!state.hermesProfiles?.some(p => p.agentId === profileId) || state.conversationId ||
      ((state.hermesThread || state.history.length) && state.hermesThread?.profileId !== profileId)) {
    helpers.setFeedback('Start a new thread for this native profile.', 'warning');
    return;
  }
  if (state.screenCapture?.hasDraft?.()) {
    helpers.setFeedback('Remove the attachment to send a text or voice turn to Hermes.', 'warning');
    return;
  }
  const epoch = state.viewEpoch, controller = new AbortController();
  const current = () => state.viewEpoch === epoch && state.streamAbortController === controller;
  state.sending = true;
  state.streamAbortController = controller;
  elements.sendBtn.textContent = 'Stop';
  const voice = state.voiceTurn;
  announceTurn(state, 'start');
  const channel = voice ? 'voice' : 'text';
  const thread = state.hermesThread || { profileId };
  state.hermesThread = thread;
  state.threadSelection = selection;
  try {
    if (!thread.id) {
      const started = await post('sessions', { profileId }, controller.signal);
      if (!current()) return;
      thread.id = started.conversationId;
    }
    const pending = thread.pending;
    if (pending && (text !== pending.text || channel !== pending.channel)) {
      helpers.setFeedback('Retry the unconfirmed turn or start a new thread.', 'warning');
      return;
    }
    const turnId = pending?.turnId || voice?.id || crypto.randomUUID();
    thread.pending = { text, channel, turnId };
    const receipt = trackPlaygroundRequest({ payload: { model: selection.model, clientTurnId: turnId }, voice, streaming: false });
    let result;
    try {
      result = await post('turns', { conversationId: thread.id, profileId, turnId, text, channel }, controller.signal);
    } catch (error) {
      if (error.terminal) thread.pending = null;
      receipt.end(controller.signal.aborted ? 'interrupted' : 'failed');
      throw error;
    }
    if (!current()) return;
    receipt.text(result.text);
    receipt.route({ model: result.observed?.model ?? null, host: null });
    receipt.end('completed', { execution: result.execution });
    thread.pending = null;
    helpers.appendMessage({ role: 'user', content: text, id: turnId });
    helpers.appendMessage({ role: 'assistant', content: result.text, routingInfo: { model: result.observed?.model || null } });
    if (elements.messageInput.value.trim() === text) elements.messageInput.value = '';
    state.turnRoute = { model: result.observed?.model ?? null, host: null };
    state.turnOutcome = { stats: null };
    if (voice && state.voiceTurn === voice) { voiceTurnDelta(state, result.text); voiceTurnDone(state, result.text); }
    else if (!voice) helpers.speakText(result.text);
    helpers.setFeedback('Response received.', 'success');
    void helpers.loadHistoryList();
  } catch (error) {
    if (current()) helpers.setFeedback(error.message, 'error');
  } finally {
    if (current()) {
      announceTurn(state, 'end');
      state.sending = false;
      state.streamAbortController = null;
      elements.sendBtn.textContent = 'Send';
      helpers.applyChatAvailability?.();
    }
  }
}
