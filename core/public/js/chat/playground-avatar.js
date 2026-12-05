// Presentation only. Voice owns the microphone, playback and the conversation.
(function (root) {
  'use strict';

  function mount(voiceButton, sample) {
    const doc = voiceButton.ownerDocument;
    const transcript = doc.getElementById('chatWindow');
    if (!transcript || doc.getElementById('voiceAvatarToggle')) return;

    const label = doc.createElement('label');
    label.style.cssText = 'display:inline-flex;align-items:center;gap:.35rem;cursor:pointer;font-size:.85rem';
    const checkbox = doc.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.id = 'voiceAvatarToggle';
    checkbox.style.cssText = 'width:1rem;height:1rem;margin:0';
    label.append(checkbox, 'Avatar');
    voiceButton.after(label);

    const dock = doc.createElement('aside');
    dock.id = 'voiceAvatarDock';
    dock.setAttribute('aria-label','Nestor');
    dock.style.cssText = 'flex:0 0 clamp(4rem,16vw,10rem);height:clamp(5rem,18dvh,11rem);align-self:center';
    dock.hidden = true;
    const row = doc.createElement('div');
    row.style.display = 'contents';
    transcript.before(row);
    row.append(dock,transcript);
    const style = doc.createElement('style');
    style.textContent = '.chat-layout .voice-avatar-row { display:flex; width:min(100%,64rem); margin-inline:auto; flex:1 1 0; min-height:5rem } .chat-layout .voice-avatar-row .chat-window { flex:1 1 0; align-self:stretch; width:auto; min-width:0 }';
    doc.head.append(style);
    const key = 'agentx.playground.voiceAvatar';
    try { checkbox.checked = root.localStorage.getItem(key) === 'true'; } catch { /* session only */ }

    let face, loading, frame, phase = 'idle';
    function paint() {
      if (dock.hidden || !face) return;
      const signal = phase === 'speaking' ? sample?.() : null;
      face.presence = {
        phase: phase === 'speaking' ? 'speaking' :
          ['listening','hearing','resuming'].includes(phase) ? 'listening' :
          ['waiting','transcribing','preparing','thinking'].includes(phase) ? 'waiting' : 'idle',
        level: signal?.amplitude || 0, brightness: signal?.brightness || 0
      };
      if (phase === 'speaking') frame = root.requestAnimationFrame(paint);
    }
    function unavailable() {
      face = null;
      dock.textContent = 'Avatar unavailable';
    }
    function render() {
      root.cancelAnimationFrame(frame);
      const visible = checkbox.checked && voiceButton.getAttribute('aria-pressed') === 'true';
      dock.hidden = !visible;
      row.classList.toggle('voice-avatar-row',visible);
      row.style.display = visible ? '' : 'contents';
      if (!visible) {
        dock.replaceChildren();
        face = null;
        return;
      }
      if (face) { paint(); return; }
      if (loading) return;
      loading = import('/api/household/avatar/llmx-face.js').then(() => {
        if (dock.hidden) return;
        face = doc.createElement('llmx-face');
        face.style.cssText = 'display:block;width:100%;height:100%';
        face.addEventListener('llmx-face-error', unavailable, { once:true });
        dock.replaceChildren(face);
        paint();
      }).catch(unavailable).finally(() => { loading = null; });
    }
    checkbox.addEventListener('change', () => {
      try { root.localStorage.setItem(key,String(checkbox.checked)); } catch { /* session only */ }
      render();
    });
    doc.addEventListener('agentx:playground-voice', event => { phase = event.detail.phase; render(); });
    root.addEventListener('pagehide', () => { root.cancelAnimationFrame(frame); });
  }
  root.AgentXPlaygroundAvatar = { mount };
})(window);
