'use strict';

(() => {
  const el = id => document.getElementById(id);
  const box = el('messages');
  let available = false, busy = false, selected, thread, pending;
  const uuid = () => {
    // The operator LAN also supports HTTP, where randomUUID can be absent.
    if (crypto.randomUUID) return crypto.randomUUID();
    const b = crypto.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    return Array.from(b, (x, i) => ([4,6,8,10].includes(i) ? '-' : '') + x.toString(16).padStart(2, '0')).join('');
  };
  function node(tag, text, css) {
    const n = document.createElement(tag);
    n.textContent = text;
    if (css) n.className = css;
    box.append(n);
    return n;
  }
  function controls() {
    el('question').disabled = !available || busy || !!pending;
    el('send').disabled = el('question').disabled || !el('question').value.trim();
    el('new').disabled = busy;
    el('context').disabled = busy;
    for (const b of box.querySelectorAll('button')) b.disabled = busy;
  }
  function begin(device = null) {
    if (busy) return;
    selected = device;
    thread = uuid();
    pending = null;
    el('context').hidden = !device;
    el('context').textContent = device ? device.name + '   ×' : '';
    el('context').title = 'Retirer cet appareil et commencer un nouveau fil';
    el('question').value = '';
    box.replaceChildren();
    node('h3', device ? 'À propos de ' + device.name : 'Que voulez-vous vérifier ?');
    if (available) {
      node('p', device ? 'La question inclura uniquement la référence de cette fiche.' :
        'Explorez les changements du réseau ou sélectionnez un appareil pour poser une question.');
      const choices = device ? [
        'Quand a-t-il été vu pour la dernière fois ?', 'Son adresse IP a-t-elle changé ?', 'Quelle est la fiabilité de son identification ?'
      ] : ['Qu’est-ce qui a changé depuis hier ?', 'Quels appareils sont à identifier ?', 'Mes collectors fonctionnent-ils ?'];
      choices.forEach((choice, i) => {
        const btn = node('button', choice);
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-' + ['clock-rotate-left','fingerprint','tower-broadcast'][i];
        btn.prepend(icon);
        btn.onclick = () => { el('question').value = choice; controls(); el('question').focus(); };
      });
    } else {
      node('p', 'Le spécialiste est indisponible. L’inventaire et les historiques restent accessibles.');
      node('button', 'Vérifier la connexion').onclick = setup;
    }
    el('chat-state').textContent = available ? 'Lecture seule · Entrée pour envoyer' : 'Aucune question envoyée';
    controls();
  }
  async function setup() {
    try {
      const r = await fetch('/api/network-genius/reader', { cache: 'no-store', signal: AbortSignal.timeout(8000) });
      const reader = r.ok && await r.json();
      available = reader?.available === true;
      if (available) el('reader').textContent = reader.name;
    } catch { available = false; }
    el('access').textContent = available ? 'Spécialiste réseau · Lecture seule' : 'Route non disponible';
    begin(selected);
  }
  function reset(device) {
    if ((pending || box.querySelector('.bubble') || el('question').value) &&
        !confirm('Ouvrir un nouveau fil ? La discussion en cours ne sera plus affichée.')) return;
    begin(device);
    el('chat').scrollIntoView({ block: 'nearest' });
    el('question').focus();
  }
  el('new').onclick = el('context').onclick = () => reset(null);
  document.addEventListener('ng-device', e => {
    if (busy) { el('chat').scrollIntoView(); return; }
    reset(e.detail);
  });
  el('question').oninput = controls;
  el('question').onkeydown = e => {
    if (!e.isComposing && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      el('ask').requestSubmit();
    }
  };
  async function answer(text) {
    if (busy || !pending) return;
    busy = true;
    box.querySelector('.recheck')?.remove();
    controls();
    el('chat-state').textContent = 'Consultation en cours…';
    const until = Date.now() + 180000;
    let action = text ? 'request' : 'status';
    try {
      while (Date.now() < until) {
        const r = await fetch('/api/network-genius/chat', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, threadId: thread, requestId: pending, deviceId: selected?.id,
            ...(action === 'request' ? { text } : {}) }),
          signal: AbortSignal.timeout(30000)
        });
        if (!r.ok) throw Error('Unconfirmed');
        const result = await r.json();
        if (result.state === 'completed' && result.answer) {
          node('div', result.answer, 'bubble');
          pending = null;
          el('chat-state').textContent = 'Réponse du spécialiste · Lecture seule';
          return;
        }
        if (result.state !== 'pending') throw Error('Unconfirmed');
        action = 'status';
        await new Promise(resolve => setTimeout(resolve, 1500));
      }
    } catch { /* Lost replies are reconciled using the same id, never resent. */ }
    finally {
      if (pending) {
        el('chat-state').textContent = 'Réponse non confirmée · ' + pending;
        node('button', 'Vérifier la réponse sans renvoyer', 'recheck').onclick = () => answer();
      }
      busy = false;
      controls();
      box.scrollTop = box.scrollHeight;
    }
  }
  el('ask').onsubmit = e => {
    e.preventDefault();
    const text = el('question').value.trim();
    if (busy || pending || !available || !text) return;
    if (!box.querySelector('.bubble')) box.replaceChildren();
    node('div', text, 'bubble me');
    box.scrollTop = box.scrollHeight;
    el('question').value = '';
    pending = uuid();
    answer(text);
  };
  setup();
})();
