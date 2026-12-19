/* Separate from voice and resume. A saved reply is shown only as text. */
window.HouseholdArchive = {
  mount(recent, { sessionBase, api, family }) {
    const panel = document.createElement('details'), summary = document.createElement('summary');
    summary.textContent = 'Archives OpenClaw · Lecture seule';
    const list = document.createElement('div');
    list.className = 'conversation-recent';
    panel.append(summary, list);
    recent.after(panel);
    let version = 0;
    async function page(before, ticket) {
      const data = await api(sessionBase + '/archive' + (before ? '?before=' + encodeURIComponent(before) : ''));
      if (!panel.open || ticket !== version) return;
      if (!before) list.replaceChildren();
      for (const session of data.sessions) {
        const item = document.createElement('details'), heading = document.createElement('summary');
        heading.textContent = [new Date(session.lastTurnAt).toLocaleString(), session.agentId, session.turnCount + ' échanges'].join(' · ');
        const body = document.createElement('div');
        item.append(heading, body);
        list.append(item);
        let generation = 0;
        item.ontoggle = async () => {
          const load = ++generation;
          body.replaceChildren();
          if (!item.open) return;
          body.textContent = 'Lecture…';
          const url = sessionBase + '/' + encodeURIComponent(session.sessionId);
          try {
            const { turns } = await api(url + '/archive');
            if (!item.open || load !== generation || ticket !== version) return;
            body.replaceChildren();
            for (const turn of turns) {
              const row = document.createElement('p');
              row.style.whiteSpace = 'pre-wrap';
              row.style.overflowWrap = 'anywhere';
              row.textContent = [turn.inputText, turn.replyText, ...(turn.answers || []), turn.interrupted ? 'Échange interrompu' : ''].filter(Boolean).join('\n');
              body.append(row);
            }
            if (!family) {
              const link = document.createElement('a');
              link.href = url + '/export'; link.download = 'agentx-conversation.json'; link.textContent = 'Exporter';
              body.append(link);
            }
          } catch { if (load === generation) body.textContent = 'Conversation indisponible.'; }
        };
      }
      if (!list.children.length) list.textContent = 'Aucune conversation archivée.';
      if (data.before) {
        const more = document.createElement('button');
        more.type = 'button'; more.className = 'button'; more.textContent = 'Voir les conversations précédentes';
        more.onclick = async () => {
          more.disabled = true;
          try { await page(data.before, ticket); more.remove(); }
          catch { more.disabled = false; more.textContent = 'Réessayer'; }
        };
        list.append(more);
      }
    }
    panel.ontoggle = () => {
      const ticket = ++version;
      list.replaceChildren();
      if (panel.open) {
        list.textContent = 'Lecture…';
        page(null, ticket).catch(() => { if (ticket === version) list.textContent = 'Archives indisponibles.'; });
      }
    };
  }
};
