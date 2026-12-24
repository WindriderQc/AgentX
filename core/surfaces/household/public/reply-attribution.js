'use strict';

(function expose(root) {
  const phases = {
    reserving: ['Préparation de l’image', 'Preparing image'],
    generating: ['Image en cours', 'Creating image'],
    archiving: ['Sauvegarde de l’image', 'Saving image'],
    restoring: ['Vérification de l’image', 'Checking image']
  };

  // Only a completed Core handoff identifies the Guardian. A fallback alone
  // can also mean a different model answered on the primary route.
  function receipt(turn) {
    const relay = (turn.tools || turn.toolEvidence)?.conversationRelay;
    const model = turn.execution?.model || turn.model?.model || turn.model;
    if (turn.interrupted || (turn.outcome && turn.outcome !== 'completed')
        || model === 'agentx-status' || turn.execution?.continuity?.state === 'status_only') return null;
    return relay?.authority === 'core.conversation-continuity' && relay.role === 'relay'
      && relay.completed === true ? relay : null;
  }

  function note(row, role, text) {
    const label = row.ownerDocument.createElement('span');
    label.className = 'reply-attribution';
    label.dataset.role = role;
    label.textContent = text;
    row.append(label);
    return label;
  }

  // The transcript follows the new message, but the drawing above it can
  // put the transcript itself below the fold. Check once after layout.
  function reveal(row, label) {
    const win = label.ownerDocument.defaultView;
    win?.requestAnimationFrame(() => {
      if (!label.isConnected || !label.dataset.active) return;
      const { top, bottom } = label.getBoundingClientRect();
      const frame = label.closest('.conversation-transcript')?.getBoundingClientRect();
      const viewport = win.visualViewport;
      const start = viewport?.offsetTop ?? 0;
      const end = start + (viewport?.height ?? win.innerHeight);
      // Focusing the composer can leave only the status in view on a short screen.
      // Reveal the whole reply when it fits. Keep the cue reachable for long replies.
      const reply = row.getBoundingClientRect();
      const options = { block: 'nearest', inline: 'nearest', behavior: 'instant' };
      if (reply.top < start && reply.height <= Math.min(end - start, frame?.height ?? Infinity)) {
        row.scrollIntoView(options);
      } else if (top < Math.max(start, frame?.top ?? start) || bottom > Math.min(end, frame?.bottom ?? end)) {
        label.scrollIntoView(options);
      }
    });
  }

  function create({ family, visual }) {
    let pending, retire;
    function clear() {
      pending = null;
      retire?.();
      retire = null;
    }
    function receive(turnId, result, language, base) {
      clear();
      const relay = family && receipt(result);
      if (relay || result.routing?.fallbackUsed === true) {
        pending = { turnId, relay, english: language === 'en', base };
      }
    }
    function attach(row, turnId) {
      if (!turnId || turnId !== pending?.turnId) return;
      const { relay, english, base } = pending;
      pending = null;
      if (!relay) {
        if (family) note(row, 'fallback', english ? 'Fallback model' : 'Modèle de repli');
        else row.dataset.degraded = 'true';
        return;
      }
      const label = note(row, 'guardian', english ? 'Guardian active' : 'Gardien actif');
      label.dataset.active = 'true';
      reveal(row, label);
      let stop;
      retire = () => {
        stop?.();
        delete label.dataset.active;
        label.textContent = english ? 'Guardian reply' : 'Réponse du Gardien';
      };
      if (relay.handoffCategory !== 'image_reserved') return;
      // Follow only a drawing already verified in this session, never a
      // reservation elsewhere or a stale snapshot restored from the transcript.
      const work = row.ownerDocument.createElement('span');
      work.className = 'reply-work';
      for (const card of visual.querySelectorAll('.conversation-image')) {
        stop = card._followDrawing?.(base, phase => {
          if (!phase) return clear();
          if (!Object.hasOwn(phases, phase)) return work.remove();
          work.textContent = phases[phase][english ? 1 : 0];
          if (!work.parentNode) label.append(work);
        });
        if (stop) break;
      }
    }
    function history(row, turn, language) {
      if (family && receipt(turn)) {
        note(row, 'guardian', (turn.speechLanguage || language) === 'en' ? 'Guardian reply' : 'Réponse du Gardien');
      }
    }
    return { receive, attach, history, clear };
  }
  const api = Object.freeze({ create });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ReplyAttribution = api;
}(typeof window !== 'undefined' ? window : globalThis));
