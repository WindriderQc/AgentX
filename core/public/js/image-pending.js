'use strict';
(() => {
  const key = 'agentx.image-pending.v1';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const states = ['queued', 'accepted', 'reserving', 'generating', 'archiving', 'restoring', 'completed', 'cancelled', 'failed', 'unknown', 'archive_failed'];
  const storageError = 'Request tracking is unavailable in this tab. Check your image library and allow session storage before creating an image.';
  // Keep only opaque identities in this tab. A fresh action key must not turn
  // the same draft into a second POST after an interrupted submission.
  async function fingerprint(payload) {
    const bytes = new TextEncoder().encode(JSON.stringify({ ...payload, actionKey: undefined }));
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
  }
  function mount({ api, onOperation, onChange, busy }) {
    const panel = document.getElementById('image-pending');
    panel.setAttribute('role', 'status');
    let entries = [], checking = false, missing = false, unavailable = false, displayed;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? '[]');
      if (!Array.isArray(saved) || !saved.every(entry => uuid.test(entry.actionKey)
        && /^[a-f0-9]{64}$/.test(entry.fingerprint) && typeof entry.aside === 'boolean')) throw new Error();
      entries = saved;
    } catch { unavailable = true; }
    const current = () => entries.find(entry => !entry.aside);
    const blocked = () => checking || (!unavailable && !!current());
    function save(next) {
      try {
        if (next.length) sessionStorage.setItem(key, JSON.stringify(next));
        else sessionStorage.removeItem(key);
        entries = next;
        return true;
      } catch {
        unavailable = true;
        return false;
      }
    }
    function refresh() {
      const active = current();
      const state = [entries.length, !!active, checking, missing, unavailable, busy()].join('/');
      if (state === displayed) return;
      displayed = state;
      panel.hidden = !entries.length && !unavailable;
      panel.replaceChildren();
      if (panel.hidden) return;
      function button(label, run) {
        const el = document.createElement('button');
        el.type = 'button'; el.textContent = label;
        el.disabled = checking || busy();
        el.addEventListener('click', () => { if (!checking && !busy()) return run(); });
        panel.append(el);
      }
      const note = document.createElement('p');
      panel.append(note);
      if (unavailable) { note.textContent = storageError; return; }
      if (checking) { note.textContent = 'Waiting for the original request receipt…'; return; }
      if (active) {
        note.textContent = missing
          ? 'No receipt yet. The original request may still arrive. Check again or set it aside to create a different image. The same brief and settings will only check this request.'
          : 'Could not verify the original request. Check again when connected. No new render will start from this check.';
        button('Check again', () => check(active));
        if (missing) button('Work on a different image', () => {
          save(entries.map(entry => entry === active ? { ...entry, aside: true } : entry));
          onChange();
        });
      } else {
        note.textContent = 'Earlier requests remain unconfirmed. Reusing the same brief and settings will only check for a receipt.';
        entries.forEach((entry, i) => button(`Check earlier request ${i + 1}`, () => check(entry)));
      }
    }
    function receive(entry, operation, expectedId) {
      if (!uuid.test(operation?.id) || !states.includes(operation.state) || (expectedId && operation.id !== expectedId)) return false;
      onOperation(operation);
      save(entries.filter(item => item !== entry));
      return true;
    }
    async function lookUp(entry) {
      missing = false;
      try {
        const reply = await fetch('/api/images/studio-action', {
          method: 'GET', headers: { 'X-Image-Action-Key': entry.actionKey }, cache: 'no-store',
          ...(globalThis.AbortSignal?.timeout && { signal: AbortSignal.timeout(15000) })
        });
        const data = await reply.json();
        missing = reply.status === 404 && data.ok === false && data.code === 'LOCAL_IMAGE_ERROR';
        if (!reply.ok || data.ok !== true || !uuid.test(data.operationId)) return;
        const result = await api('/operations/' + data.operationId);
        receive(entry, result.operation, data.operationId);
      } catch { /* A transport failure never proves a request was refused. */ }
    }
    async function check(entry) {
      checking = true;
      try {
        if (entry.aside) {
          const active = { ...entry, aside: false };
          if (!save(entries.map(item => item === entry ? active : item))) return;
          entry = active;
        }
        onChange();
        await lookUp(entry);
      } finally { checking = false; onChange(); }
    }
    async function resume() {
      if (checking) return true;
      const entry = current();
      if (!entry) return false;
      await check(entry);
      return true;
    }
    async function submit(payload) {
      if (blocked()) return;
      if (unavailable) throw new Error(storageError);
      if (!uuid.test(payload.actionKey) || !crypto.subtle) throw new Error('Open the Workshop through its HTTPS entry to track requests.');
      checking = true;
      try {
        const digest = await fingerprint(payload);
        const prior = entries.find(item => item.fingerprint === digest || item.actionKey === payload.actionKey);
        if (prior) return await check(prior);
        const entry = { actionKey: payload.actionKey, fingerprint: digest, aside: false };
        if (!save([...entries, entry])) throw new Error(storageError);
        onChange();
        let response;
        try { response = await api('/operations', payload); }
        catch (error) {
          if (error.code === 'LOCAL_IMAGE_ERROR' && error.beforeAcceptance === true) {
            save(entries.filter(item => item !== entry));
            throw error;
          }
        }
        if (!receive(entry, response?.operation)) await lookUp(entry);
      } finally { checking = false; onChange(); }
    }
    return { blocked, unavailable: () => unavailable, refresh, resume, submit };
  }
  globalThis.AgentXImagePending = { mount };
})();
