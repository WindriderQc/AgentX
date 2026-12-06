'use strict';
document.addEventListener('DOMContentLoaded', () => {
  const button = document.getElementById('conversationPerformance');
  if (!button) return;
  const api = async (path, options = {}) => {
    const response = await fetch(path, { credentials: 'include', ...options, headers: { 'Content-Type': 'application/json' } });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.message || 'Settings are unavailable.');
    return payload.data;
  };
  const editor = ConversationPreferences.mount({ button, api, endpoint: '/api/conversation-preferences',
    integrations: [{ title: 'Host routing and performance', href: '/nerve-center' }]
  });
  const toolsButton = document.getElementById('playgroundFamilyTools');
  const familyTools = toolsButton && ConversationPreferences.mount({
    button: toolsButton, api, endpoint: '/api/voice-personas/preferences?space=family',
    title: 'Outils de la conversation Famille', focusGroup: 'tools'
  });
  window.addEventListener('pagehide', () => { editor.clear(); familyTools?.clear(); });
});
