// The same-origin Nerve Center session is the only authority. No credential
// is passed through a conversation, URL, storage event or browser message.
window.mountNestorSuperDad = function ({ conversation, busy, stopPreview, signal }) {
  const badge = document.querySelector('[data-nestor-superdad]');
  if (!badge || window.self !== window.top || !window.nerveSuperDad) return;
  const panel = document.querySelector('#nestor-superdad');
  const status = panel.querySelector('[role=status]');
  const capture = panel.querySelector('[data-capture]');
  const actions = panel.querySelector('[data-actions]');
  const lock = panel.querySelector('[data-lock]');
  const api = '/api/nerve-center/settings';
  let dispose, cycle = 0;

  function clear() {
    cycle++;
    dispose?.();
    dispose = null;
    capture.replaceChildren();
    actions.hidden = true;
  }
  async function check() {
    clear();
    const current = cycle;
    status.textContent = 'Vérification de l’accès…';
    try {
      const response = await fetch(api + '/session', {
        cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(8000)
      });
      if (response.ok && (await response.json()).ok === true) {
        if (current !== cycle || !panel.open) return;
        status.textContent = 'Accès confirmé dans ce navigateur.';
        actions.hidden = false;
        actions.querySelector('a').focus();
        return;
      }
      if (response.status !== 403) throw new Error();
      if (current !== cycle || !panel.open) return;
      if (busy() || !['idle','listening','paused','error'].includes(conversation.state)) {
        status.textContent = 'Termine ton échange avec Nestor avant de déverrouiller les réglages.';
        return;
      }
      // Release the conversation microphone, including its browser fallback.
      // Do not change the user's microphone preference or end the conversation.
      stopPreview();
      conversation.stop(true);
      status.textContent = 'Conversation en pause. Utilise le micro privé ci-dessous.';
      dispose = window.nerveSuperDad(capture, check);
    } catch {
      if (current === cycle) status.textContent = 'Accès indisponible. Ferme cette fenêtre et réessaie.';
    }
  }

  badge.disabled = false;
  badge.addEventListener('click', () => {
    panel.showModal();
    check();
  }, { signal });
  lock.addEventListener('click', async () => {
    const current = cycle;
    lock.disabled = true;
    try {
      const response = await fetch(api + '/lock', { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'X-AgentX-Settings': '1' },
        body: '{}', signal: AbortSignal.timeout(8000) });
      if (!response.ok && response.status !== 403) throw new Error();
      if (current === cycle) await check();
    } catch {
      if (current === cycle) status.textContent = 'Reverrouillage non confirmé. Vérifie ton accès.';
    } finally { lock.disabled = false; }
  }, { signal });
  panel.addEventListener('close', () => { if (!panel.open) clear(); }, { signal });
  panel.querySelector('[data-close]').addEventListener('click', () => panel.close(), { signal });
  window.addEventListener('pagehide', () => panel.close(), { signal });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) panel.close();
  }, { signal });
  signal.addEventListener('abort', () => { clear(); panel.close(); badge.disabled = true; }, { once:true });
};
