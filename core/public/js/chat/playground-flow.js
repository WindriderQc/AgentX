/* Playground turn pipeline: Capture → Transcription → Reply → Voice, the same
   four steps as the voice workshop, shown beside the composer. A typed turn
   lights the Reply step alone; the voice loop lights each step as it runs.
   The Reply step names the model and host serving the turn as soon as Core
   has routed it. The strip reports observed activity; it starts and decides nothing. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentXPlaygroundFlow = api;
})(typeof window === 'undefined' ? globalThis : window, function (root) {
  'use strict';
  const STEPS = ['capture', 'recognition', 'response', 'voice'];
  const RESTING = ['idle', 'paused', 'error', 'reviewing'];
  const AFTER_CAPTURE = ['transcribing', 'thinking', 'waiting', 'preparing', 'speaking'];
  const AFTER_RECOGNITION = ['thinking', 'waiting', 'preparing', 'speaking'];
  const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
  const seconds = ms => (ms / 1000).toFixed(ms < 9950 ? 1 : 0) + ' s';

  function replySummary(turn = {}) {
    const performance = turn.stats?.performance || {};
    const duration = finite(performance.totalDuration) && performance.totalDuration > 0 ? performance.totalDuration / 1e6 : turn.elapsedMs;
    return [finite(duration) ? seconds(duration) : '', performance.tokensPerSecond ? performance.tokensPerSecond + ' t/s' : ''].filter(Boolean).join(' · ') || 'Done';
  }

  // phase: the voice loop's phase. turn: { state: 'idle'|'running'|'done'|'failed', elapsedMs, stats, route: { model, host } }.
  function describe({ phase = 'idle', turn = {}, measurements = {} } = {}) {
    const voiceOn = !RESTING.includes(phase), failed = phase === 'error';
    const step = (tone, text) => ({ tone, text });
    const capture = failed ? step('caution', 'Unavailable')
      : !voiceOn ? step('off', 'Mic off')
      : phase === 'hearing' ? step('active', 'Hearing you')
      : phase === 'starting' ? step('active', 'Opening mic…')
      : AFTER_CAPTURE.includes(phase) ? step('complete', 'Captured') : step('active', 'Listening');
    const recognition = !voiceOn ? step('off', 'Typed text')
      : phase === 'transcribing' ? step('active', 'Transcribing…')
      : AFTER_RECOGNITION.includes(phase) ? step('complete', finite(measurements.sttServer) ? measurements.sttServer + ' ms' : 'Received')
      : step('idle', 'Waiting');
    const reply = turn.state === 'running' || ['thinking', 'waiting'].includes(phase) ? step('active', 'Generating…')
      : turn.state === 'failed' ? step('caution', 'No reply')
      : turn.state === 'done' ? step('complete', replySummary(turn)) : step('idle', 'Ready');
    // The host leads the status line; the model sits beside the step's name.
    const response = { tone: reply.tone, text: [turn.route?.host, reply.text].filter(Boolean).join(' · '), model: turn.route?.model || '' };
    const voice = !voiceOn ? step('off', 'Muted')
      : phase === 'preparing' ? step('active', 'Preparing…')
      : phase === 'speaking' ? step('active', 'Speaking') : step('idle', 'Waiting');
    return { capture, recognition, response, voice, voiceOn };
  }

  function mount(doc = root.document, now = () => root.performance?.now?.() ?? Date.now()) {
    const strip = doc.getElementById('chatFlow');
    if (!strip) return null;
    const nodes = Object.fromEntries(STEPS.map(id => [id, strip.querySelector(`[data-flow-step="${id}"]`)]));
    if (STEPS.some(id => !nodes[id])) return null;
    let phase = 'idle', measurements = {}, turn = { state: 'idle' }, startedAt = 0;

    function render() {
      const view = describe({ phase, turn, measurements });
      for (const id of STEPS) {
        const node = nodes[id], status = node.querySelector('small');
        node.dataset.state = view[id].tone;
        if (status && status.textContent !== view[id].text) status.textContent = view[id].text;
      }
      const model = nodes.response.querySelector('[data-flow-model]'), served = view.response.model;
      if (model && model.textContent !== served) model.textContent = served;
      nodes.response.title = served ? 'Served by ' + [served, turn.route?.host].filter(Boolean).join(' on ') : '';
      strip.dataset.voice = String(view.voiceOn);
    }
    doc.addEventListener('agentx:playground-turn', (event) => {
      const detail = event.detail || {};
      if (detail.phase === 'start') { startedAt = now(); turn = { state: 'running' }; }
      else if (detail.phase === 'route' && turn.state === 'running') turn = { ...turn, route: detail.route || null };
      else if (detail.phase === 'end' && turn.state === 'running') turn = { state: detail.ok ? 'done' : 'failed', elapsedMs: now() - startedAt, stats: detail.stats || null, route: detail.route || turn.route || null };
      render();
    });
    doc.addEventListener('agentx:playground-voice', (event) => {
      phase = event.detail?.phase || 'idle';
      measurements = event.detail?.measurements || {};
      render();
    });
    render();
    return { render };
  }

  if (root.document) {
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => mount(), { once: true });
    else mount();
  }
  return { describe, mount, replySummary, STEPS };
});
