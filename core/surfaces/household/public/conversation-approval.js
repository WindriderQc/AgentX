/* A native agent needs permission during the live turn. The card shows the exact
   request; only a tap on it answers. Speaking stops the turn, which withdraws the
   request. Silence is a refusal, decided by the agent runtime at its deadline. */
(function (root) {
  'use strict';
  // A card can appear under a finger already on its way down.
  const ARM_MS = 700;
  const COPY = {
    fr: { title: 'Nestor demande ton accord', reason: 'Pourquoi', command: 'Commande exacte', where: 'Machine',
      deny: 'Refuser', once: 'Autoriser une fois', always: 'Toujours autoriser',
      scope: type => `« Toujours autoriser » couvre ensuite toutes les commandes de ce type, sans redemander : ${type}. Ce choix est enregistré dans le profil de Nestor.`,
      left: time => `Sans réponse d’ici ${time}, la commande est refusée.`, silent: 'Sans réponse, la commande est refusée.',
      truncated: 'Cette commande est trop longue pour être affichée en entier. Tu peux seulement la refuser ici.',
      sending: 'Envoi de ta réponse…', accepted: 'Réponse reçue.', closed: 'Cette demande n’attend plus de réponse.',
      unknown: 'Réponse non confirmée. Elle ne sera pas renvoyée; vérifie le résultat avec Nestor.' },
    en: { title: 'Nestor needs your permission', reason: 'Why', command: 'Exact command', where: 'Machine',
      deny: 'Refuse', once: 'Allow once', always: 'Always allow',
      scope: type => `“Always allow” then covers every command of this type without asking again: ${type}. The choice is saved in Nestor’s profile.`,
      left: time => `With no answer within ${time}, the command is refused.`, silent: 'With no answer, the command is refused.',
      truncated: 'This command is too long to show in full. You can only refuse it here.',
      sending: 'Sending your answer…', accepted: 'Answer received.', closed: 'This request is no longer waiting for an answer.',
      unknown: 'Answer unconfirmed. It will not be sent again; check the result with Nestor.' }
  };
  const clock = ms => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;

  function create({ api, sessionBase, document = root.document, now = () => Date.now(), setTimer = setInterval, clearTimer = clearInterval }) {
    const cards = new Map();
    let host = null, timer = null;

    function layer() {
      if (host) return host;
      host = document.createElement('div'); host.className = 'conversation-approvals';
      document.body.append(host);
      // The top layer keeps the card above full-screen avatar, photo and video views.
      if (host.showPopover) {
        host.setAttribute('popover', 'manual');
        try { host.showPopover(); } catch { host.removeAttribute('popover'); }
      }
      timer = setTimer(tick, 1000);
      return host;
    }
    function remove(id) {
      cards.get(id)?.element.remove(); cards.delete(id);
      if (cards.size || !host) return;
      clearTimer(timer); host.remove(); host = null; timer = null;
    }
    function tick() {
      for (const card of cards.values()) {
        const armed = now() - card.openedAt >= ARM_MS;
        for (const [choice, button] of card.buttons) button.disabled = card.answered || (choice !== 'deny' && !armed);
        if (card.answered) continue;
        const left = card.endsAt === null ? null : card.endsAt - now();
        if (left !== null && left <= 0) { close(card, card.copy.closed); continue; }
        card.notice.textContent = left === null ? card.copy.silent : card.copy.left(clock(left));
      }
    }
    function close(card, message) {
      card.answered = true;
      for (const button of card.buttons.values()) button.disabled = true;
      card.status.textContent = message; card.notice.textContent = '';
    }
    async function answer(card, choice) {
      if (card.answered || card.buttons.get(choice)?.disabled) return;
      close(card, card.copy.sending);
      try {
        const saved = await api(`${sessionBase}/${encodeURIComponent(card.sessionId)}/approval`, { method: 'POST',
          body: JSON.stringify({ turnId: card.turnId, approvalId: card.id, token: card.token, choice }) });
        card.status.textContent = saved?.state === 'accepted' ? card.copy.accepted : card.copy.closed;
      } catch (error) {
        card.status.textContent = error?.status >= 400 && error.status < 500 ? card.copy.closed : card.copy.unknown;
      }
    }
    function show(approval, { sessionId, turnId, language }) {
      if (cards.has(approval.id)) return;
      const copy = COPY[language === 'en' ? 'en' : 'fr'];
      const node = (tag, className, text) => { const el = document.createElement(tag);
        if (className) el.className = className; if (text) el.textContent = text; return el; };
      const element = node('section', 'conversation-approval'); element.setAttribute('role', 'group');
      const title = node('h2', '', copy.title); title.id = `approval-title-${approval.sequence}`;
      element.setAttribute('aria-labelledby', title.id); element.append(title);
      const detail = (label, value, tag = 'p') => { if (value) element.append(node('h3', '', label), node(tag, '', value)); };
      detail(copy.reason, approval.description || approval.why);
      detail(copy.command, approval.command, 'pre');
      detail(copy.where, approval.runsOn);
      if (approval.truncated) element.append(node('p', 'conversation-approval-warning', copy.truncated));
      const actions = node('div', 'conversation-approval-actions'), buttons = new Map();
      const card = { id: approval.id, token: approval.token, sessionId, turnId, copy, element, buttons, answered: false, openedAt: now(),
        endsAt: Number.isFinite(approval.remainingMs) ? now() + approval.remainingMs : null };
      for (const choice of ['deny', 'once', 'always']) {
        if (!approval.choices.includes(choice)) continue;
        const button = node('button', 'button', copy[choice]); button.type = 'button'; button.dataset.choice = choice;
        button.onclick = () => void answer(card, choice);
        buttons.set(choice, button); actions.append(button);
      }
      element.append(actions);
      if (buttons.has('always')) element.append(node('p', 'conversation-approval-scope', copy.scope(approval.description || approval.command)));
      card.status = node('p', 'conversation-approval-status'); card.status.setAttribute('role', 'status');
      card.notice = node('p', 'conversation-approval-notice'); card.notice.setAttribute('aria-live', 'off');
      element.append(card.status, card.notice);
      // The same card, for a view that draws this page elsewhere (station-voice.js). It answers by
      // pressing the buttons above; the request's one-use token stays here.
      element._approval = () => ({ id: card.id, title: copy.title, reason: approval.description || approval.why || '',
        command: approval.command || '', where: approval.runsOn || '', truncated: approval.truncated === true,
        warning: approval.truncated ? copy.truncated : '', answered: card.answered, status: card.status.textContent, notice: card.notice.textContent,
        choices: ['deny', 'once'].filter(choice => buttons.has(choice)).map(choice => ({ choice, label: copy[choice], ready: !buttons.get(choice).disabled })) });
      cards.set(approval.id, card); layer().append(element); tick();
      root.setTimeout?.(tick, ARM_MS);
    }
    return {
      receive(activity, context) {
        if (activity?.kind === 'approval' && activity.approval?.token) show(activity.approval, context);
        if (activity?.kind === 'approval_settled') remove(activity.approvalId);
      },
      clear(turnId) { for (const card of [...cards.values()]) if (card.turnId === turnId) remove(card.id); }
    };
  }
  root.ConversationApproval = { create };
  if (typeof module === 'object' && module.exports) module.exports = { create, ARM_MS };
})(typeof window === 'undefined' ? globalThis : window);
