/* The bench opens each profile's existing workshop and conversation with that profile's authority. */
(function (root) {
  'use strict';
  const descriptions = {
    playground: 'Spoken and typed turns use the model, persona and sources selected in this chat.',
    family: 'Opens a new Family conversation. When you send a message, Family keeps it in its journal and can use its usual tools.',
    personal: 'Opens a new Personal conversation. Its own privacy, engine and tool settings apply when you send a message.',
    reading: 'Opens Reading with its learning tools and the voice settings shared with Kids.'
  };
  function mount() {
    const doc = root.document, dialog = doc.getElementById('benchVoiceProfiles');
    if (!dialog) return;
    const at = id => doc.getElementById(id), scope = at('benchVoiceScope'), setup = at('benchVoiceSetup'), status = at('benchProfileStatus');
    const workshop = at('benchProfileWorkshop'), context = at('benchProfileContext'), launch = at('benchProfileLaunch'), chat = at('benchProfileChat');
    const listeners = new Set();
    let personas = [], sttModel, editor, activeWorkshop, loading, opening = false;
    async function api(path, options = {}) {
      const response = await root.fetch(path, { ...options, credentials: 'same-origin', headers: { 'Content-Type': 'application/json' } });
      const payload = await response.json();
      if (!response.ok || payload.ok === false) throw Error(payload.message || 'Settings unavailable.');
      return payload.data || payload;
    }
    function render() {
      const current = scope.value, local = current === 'playground';
      const settings = root.AgentXVoiceSettings?.read(current, personas);
      if (!settings) { status.textContent = 'Voice settings are unavailable.'; return; }
      const rows = [
        ['Microphone language', { en: 'English', fr: 'French', auto: 'Automatic' }[settings.language]],
        ['Preferred voice', settings.voice || 'Profile default'],
        ['Service transcription model', sttModel || 'Unavailable'],
        ['Wait for silence', settings.capture.endSilenceMs + ' ms']
      ];
      setup.replaceChildren(...rows.flatMap(([label, value]) => {
        const term = doc.createElement('dt'), data = doc.createElement('dd');
        term.textContent = label; data.textContent = value; return [term, data];
      }));
      at('benchProfileNotice').textContent = descriptions[current];
      chat.hidden = !local; launch.hidden = local; context.hidden = current === 'reading';
      launch.href = root.AgentXVoiceWorkshopView.paths[current];
      if (!local) launch.textContent = 'Open ' + scope.selectedOptions[0].textContent + ' in a new tab';
    }
    function select() {
      editor?.destroy(); editor = null; status.textContent = '';
      if (['personal','family'].includes(scope.value)) editor = root.ConversationPreferences?.mount({
        button: context, api, endpoint: '/api/voice-personas/preferences?space=' + (scope.value === 'family' ? 'family' : 'nestor'),
        title: scope.selectedOptions[0].textContent + ' · context and performance'
      });
      if (scope.value === 'playground') context.onclick = () => at('conversationPerformance')?.click();
      render();
    }
    const handoff = () => doc.dispatchEvent(new root.CustomEvent('agentx:playground-audio-handoff'));
    at('benchProfiles').addEventListener('click', () => {
      select(); dialog.showModal();
      if (!loading) loading = Promise.allSettled([api('/api/voice-personas/catalog'), api('/api/voix/settings')]).then(([catalog, service]) => {
        personas = catalog.status === 'fulfilled' ? catalog.value.personas || [] : [];
        sttModel = service.status === 'fulfilled' ? service.value.model : null;
        if (dialog.open) render();
      }).finally(() => { loading = null; });
    });
    scope.addEventListener('change', select);
    workshop.addEventListener('click', async () => {
      if (opening || activeWorkshop?.dialog?.open) return;
      if (!root.AgentXVoiceWorkshop) { status.textContent = 'Voice workshop unavailable.'; return; }
      handoff(); opening = true; workshop.disabled = true;
      try {
        activeWorkshop = await root.AgentXVoiceWorkshop.open({ scope: scope.value, tab: 'settings', onSaved: render });
      } catch (error) { status.textContent = error.message; }
      finally { opening = false; workshop.disabled = false; }
    });
    chat.addEventListener('click', () => { dialog.close(); (at('voiceBtn')?.hidden ? at('messageInput') : at('voiceBtn'))?.focus(); });
    launch.addEventListener('click', event => {
      if (event.defaultPrevented) return;
      handoff();
      const current = scope.value, token = root.crypto?.randomUUID?.();
      if (!token) { status.textContent = 'This browser cannot return measurements. Open the profile on a secure connection to compare turns.'; return; }
      const channel = root.AgentXPlaygroundProfileChannel.listen(root, token, current, receipt => {
        doc.dispatchEvent(new root.CustomEvent('agentx:playground-receipt', { detail: receipt }));
        status.textContent = 'Voice measurements received. Use Compare turns to inspect them.';
      });
      if (channel) {
        if (listeners.size >= 32) { const first = listeners.values().next().value; first.close(); listeners.delete(first); }
        listeners.add(channel);
      }
      launch.href = root.AgentXVoiceWorkshopView.paths[current] + '#voice-test=' + token;
      status.textContent = channel ? 'The test opens in a new tab. Voice measurements return here.' : 'The conversation opens in a new tab. This browser cannot share measurements between tabs.';
    });
    root.addEventListener('storage', () => { if (dialog.open) render(); });
    root.addEventListener('pagehide', event => { if (!event.persisted) { for (const channel of listeners) channel.close(); listeners.clear(); } });
  }
  if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', mount, { once:true });
  else mount();
})(window);
