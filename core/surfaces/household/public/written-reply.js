'use strict';

(function expose(root) {
  const source = typeof module !== 'undefined' && module.exports
    ? require('../../../public/js/conversation-written') : root.ConversationWritten;
  // A stopped player can leave a complete written answer. Only the source
  // and its referenced blocks determine whether the text is complete.
  function labels(turn, language) {
    const english = language === 'en';
    if (turn?.outcome === 'failed') return { title: english ? 'Response failed' : 'Échec de la réponse' };
    if (!source.valid(turn?.written)) return {};
    if (turn.written.status !== 'complete' || turn.written.gap
        || source.parts(turn).some(part => part.kind === 'missing' || part.block?.partial)) {
      return { title: english ? 'Partial answer' : 'Réponse partielle' };
    }
    const interrupted = turn.interrupted || ['interrupted', 'user_paused'].includes(turn.voiceTimings?.playbackOutcome);
    return { title: english ? 'Complete answer' : 'Réponse complète',
      note: interrupted && (english ? 'Playback interrupted. The written answer was saved.' : 'Lecture interrompue. La réponse écrite est conservée.') };
  }

  function render(row, turn, { language = 'fr' } = {}) {
    const failed = turn?.outcome === 'failed', english = language === 'en';
    // A terminal failure can arrive after an initial stream without carrying
    // another copy of the text already displayed for this turn.
    if (failed && !source.valid(turn.written) && row._writtenTurn) {
      turn = { ...row._writtenTurn, outcome: 'failed' };
    }
    const valid = source.valid(turn?.written), previous = row._writtenTurn?.written;
    if (!valid && !failed) return false;
    if (valid && previous && ((previous.revision || 1) > (turn.written.revision || 1)
      || previous.status === 'complete' && turn.written.status !== 'complete' && (previous.revision || 1) >= (turn.written.revision || 1)
      || previous.sourceTurnId && turn.written.sourceTurnId && previous.sourceTurnId !== turn.written.sourceTurnId)) return false;
    if (failed) row.dataset.outcome = 'failed';
    else delete row.dataset.outcome;
    // Replace the generic interruption marker on restored rows with the
    // precise, localized state of the written reply.
    if (row.dataset.interrupted === 'true') {
      delete row.dataset.interrupted;
      row.removeAttribute('aria-label');
    }
    const { title, note } = labels(turn, language);
    if (!valid) {
      let label = row.querySelector('.written-reply-status');
      if (!label) {
        label = row.ownerDocument.createElement('strong');
        label.className = 'written-reply-status'; label.setAttribute('role', 'status');
        row.prepend(label);
      }
      label.textContent = title;
      return true;
    }
    const doc = row.ownerDocument;
    let view = row.querySelector('.written-reply');
    if (!view) {
      row.replaceChildren();
      view = doc.createElement('details'); view.className = 'written-reply'; view.open = true;
      const title = doc.createElement('summary');
      const body = doc.createElement('div'); body.className = 'written-reply-body';
      const status = doc.createElement('small'); status.className = 'written-reply-status'; status.setAttribute('role', 'status');
      const copy = doc.createElement('button'); copy.type = 'button'; copy.className = 'button';
      copy.textContent = english ? 'Copy answer' : 'Copier la réponse';
      copy.onclick = async () => {
        try { await root.navigator.clipboard.writeText(source.text(row._writtenTurn)); copy.textContent = english ? 'Copied' : 'Copié'; }
        catch { status.textContent = english ? 'Select the answer to copy it.' : 'Sélectionnez la réponse pour la copier.'; }
      };
      view.append(title, body, status, copy); row.append(view);
    }
    row._writtenTurn = turn;
    view.querySelector('summary').textContent = title;
    view.querySelector('.written-reply-body').textContent = source.text(turn);
    view.querySelector('.written-reply-status').textContent = note || '';
    row.dataset.writtenRevision = String(turn.written.revision || 1);
    return true;
  }
  function interrupt(row, language) {
    if (row._writtenTurn) return render(row, { ...row._writtenTurn, interrupted: true }, { language });
    row.dataset.interrupted = 'true';
    row.setAttribute('aria-label', language === 'en' ? 'Interrupted reply' : 'Réponse interrompue');
  }
  const api = Object.freeze({ render, labels, interrupt });
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.WrittenReply = api;
}(typeof window !== 'undefined' ? window : globalThis));
