'use strict';

window.followConversationMember = function ({ api, sessionBase, transcript, status, language, getConversation, show }) {
  // The reply of a member whose turn went on in the background (member-work.js on Core).
  return async function followMember(session, turnId, speaker) {
    const conversation = getConversation();
    const name = speaker?.name || session.persona?.name || 'Nestor';
    const url = `${sessionBase}/${encodeURIComponent(session.sessionId)}/member-reply?turn=${encodeURIComponent(turnId)}`;
    const here = () => conversation.session?.sessionId === session.sessionId;
    const waiting = language.value === 'en' ? `${name} is continuing in the background.`
      : `${name} poursuit son travail en arrière-plan.`;
    status.textContent = waiting;
    for (let round = 0; round < 20 && here(); round += 1) {
      let work;
      try { work = (await api(url))?.work; } catch { work = null; }
      if (!here()) return;
      if (work?.turnId === turnId && work.pending && round < 19) continue;
      if (status.textContent === waiting) status.textContent = '';
      if (work?.turnId !== turnId || work.pending) return;
      transcript.querySelector('.empty')?.remove();
      const previous = [...transcript.querySelectorAll('.conversation-message.assistant[data-turn]')]
        .find(item => item.dataset.turn === turnId);
      const row = previous || document.createElement('div');
      row.dataset.turn = turnId;
      if (work.status !== 'answered' || !work.reply?.text) {
        if (previous) {
          WrittenReply.render(row, { outcome: 'failed' }, { language: language.value });
          return;
        }
        row.className = 'conversation-message activity';
        row.dataset.outcome = 'failed';
        row.textContent = language.value === 'en' ? `${name} could not finish the answer.` : `${name} n’a pas pu terminer sa réponse.`;
        transcript.append(row); transcript.scrollTop = transcript.scrollHeight;
        return;
      }
      if (row.dataset.spoken === 'true') return;
      if (!WrittenReply.render(row, work.reply, { language: language.value })) {
        if (row._writtenTurn) return;
        row.textContent = work.reply.text;
      }
      row.className = 'conversation-message assistant'; row.dataset.speaker = name; row.dataset.spoken = 'false';
      if (!previous) transcript.append(row);
      transcript.scrollTop = transcript.scrollHeight;
      for (const block of work.reply.display || []) show(block);
      // Said at the first pause; the text is already on screen and in the history.
      for (let attempt = 0; attempt < 90 && here(); attempt += 1) {
        const completed = await conversation.interject(work.reply, { preserveLanguage: true, onScheduled() { row.dataset.spoken = 'true'; } });
        if (completed || row.dataset.spoken === 'true') return;
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      return;
    }
  };
};
