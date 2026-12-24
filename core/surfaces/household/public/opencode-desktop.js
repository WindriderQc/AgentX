// Render Desktop messages as inert transcript rows. They must never enter
// the voice queue, trigger tools or become new Household requests.
window.OpenCodeDesktop = {
  link(id) {
    if (typeof id !== 'string' || !/^ses_[A-Za-z0-9_-]{1,252}$/.test(id)) return null;
    const link = document.createElement('a');
    link.className = 'button';
    link.textContent = 'Ouvrir dans OpenCode Desktop';
    link.href = 'opencode://session/' + id;
    return link;
  },

  // Display the local transcript outside the live conversation. Never attach
  // reply actions, speech, native polling or a composer to this session.
  showArchive(data, sessionBase) {
    const dialog = document.createElement('dialog');
    dialog.className = 'oc-reader';
    dialog.setAttribute('aria-label', 'OpenCode · Lecture seule');
    const header = document.createElement('header'), close = document.createElement('button');
    header.textContent = 'OpenCode · Lecture seule';
    close.type = 'button'; close.className = 'button'; close.textContent = 'Fermer';
    close.onclick = () => dialog.close();
    header.append(ConversationSettings.exportLink(sessionBase, data.session), close);
    const body = document.createElement('div');
    ConversationSettings.historyLimit(body, data);
    for (const turn of data.turns || []) {
      const reply = ConversationWritten.text(turn) || turn.replyText;
      for (const [role, text] of [['user', turn.inputText], ['assistant', reply]]) {
        if (!text) continue;
        const row = document.createElement('p');
        row.className = 'conversation-message ' + role;
        row.textContent = text;
        body.append(row);
      }
    }
    if (!body.children.length) body.textContent = 'Aucun message enregistré.';
    dialog.append(header, body);
    dialog.onclose = () => dialog.remove();
    document.body.append(dialog);
    dialog.showModal();
  },

  mount({ api, sessionBase, transcript, avatar, signal }) {
    const host = document.createElement('div');
    host.id = 'ocDesktop';
    host.hidden = true;
    const status = document.createElement('span');
    status.className = 'muted';
    status.setAttribute('role', 'status');
    document.getElementById('conversationHistoryToggle').after(host);
    const scene = document.createElement('div');
    scene.className = 'oc-scene-links';
    scene.hidden = true;
    avatar?.sceneBar?.querySelector('.avatar-scene-actions')?.before(scene);
    const show = document.createElement('button');
    show.type = 'button';
    show.className = 'button';
    show.textContent = 'Afficher le fil';
    show.onclick = () => {
      avatar.showTranscript();
      transcript.scrollIntoView({ block: 'center' });
    };
    let current, revision, timer, pending, nativeId;

    function place(turns) {
      const nearBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 48;
      const anchors = new Map([...transcript.querySelectorAll('.user[data-turn]')].map(row => [row.dataset.turn, row]));
      const existing = new Map([...transcript.querySelectorAll('[data-desktop]')].map(row => [row.dataset.desktop, row]));
      for (const turn of turns) {
        const anchor = anchors.get(turn.beforeTurnId) || null;
        for (const [role, text] of [['user', turn.inputText], ['assistant', turn.replyText]]) {
          if (!text) continue;
          const key = turn.id + '-' + role;
          let row = existing.get(key);
          existing.delete(key);
          if (!row) {
            row = document.createElement('div');
            row.className = 'conversation-message ' + role;
            row.dataset.desktop = key;
            row.dataset.speaker = 'OpenCode Desktop';
            row.dataset.turn = turn.id;
            transcript.insertBefore(row, anchor);
          }
          if (row.textContent !== text) row.textContent = text;
        }
      }
      for (const row of existing.values()) row.remove();
      if (turns.length) transcript.querySelector('.empty')?.remove();
      if (nearBottom) transcript.scrollTop = transcript.scrollHeight;
    }

    function connect(id) {
      const link = window.OpenCodeDesktop.link(id);
      host.replaceChildren(...(link ? [link] : []), status);
      host.hidden = !link && !status.textContent;
      scene.hidden = host.hidden;
      scene.replaceChildren(show);
      if (link) scene.append(link.cloneNode(true));
      if (status.textContent) scene.append(status.cloneNode(true));
      nativeId = id;
    }

    async function refresh() {
      if (!current || pending || signal.aborted || document.hidden) return;
      clearTimeout(timer);
      const request = pending = new AbortController();
      try {
        const url = sessionBase + '/' + encodeURIComponent(current.sessionId) + '/history?desktop=1';
        const data = await api(url + (revision ? '&revision=' + revision : ''), { signal: request.signal });
        if (request !== pending) return;
        if (!data.unchanged) {
          status.textContent = data.truncated ? 'Historique récent affiché. Consultez le fil complet dans Desktop.' : '';
          connect(data.sessionId);
          place(data.turns);
          revision = data.revision;
        }
      } catch {
        if (request !== pending) return;
        revision = null;
        status.textContent = 'Synchronisation OpenCode interrompue. Nouvelle tentative automatique.';
        connect(nativeId);
      } finally {
        if (request === pending) {
          pending = null;
          timer = setTimeout(refresh, 5000);
        }
      }
    }

    function reset() {
      clearTimeout(timer);
      pending?.abort();
      pending = current = revision = null;
      status.textContent = '';
      connect(null);
    }
    signal.addEventListener('abort', () => {
      reset();
      scene.remove();
      host.remove();
    }, { once: true });
    document.addEventListener('visibilitychange', refresh, { signal });
    window.addEventListener('focus', refresh, { signal });
    return session => {
      if (current === session || signal.aborted) return;
      reset();
      if (session?.backend !== 'opencode' || session.ephemeral) return;
      current = session;
      connect(session.openCodeSessionId);
      void refresh();
    };
  },
};
