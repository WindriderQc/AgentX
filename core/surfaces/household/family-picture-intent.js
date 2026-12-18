'use strict';

function family(session) {
  return session.packId === 'kidx_nestor' && session.scopeId === 'family' && !session.llmx
    && session.source !== 'graphysx-llmx';
}
const wordsOf = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/’/g, "'").trim().toLowerCase();

// This classifies intent, never the safety of the supplied subject. Only the
// already authorized local Family principal can propose a drawing description.
function explicitCreation({ session, text, backend, available, turnId, safety, channel, logoRequest = false }) {
  const typed = channel === 'text' && !logoRequest;
  const supported = channel === 'voice' || channel === 'text';
  if (!family(session) || backend !== 'agentx' || !supported || available !== true || session.ephemeral || !turnId
      || safety?.flagIds?.length || typeof text !== 'string' || text.length > (typed ? 600 : 220)) return false;
  const request = logoRequest ? text.replace(/^(?:(?:hey|ok)\s+)?nestor[, ]+\s*/i, '').replace(/\bvs\.(?=\s)/gi, 'vs') : text;
  let words = wordsOf(request).replace(/^est[- ]ce que tu (peux|pourrais) /, '$1-tu ').replace(/\b(peux|pourrais)-? tu\b/g, '$1-tu');
  if (/[\n\r:;<>]/.test(words) || /\b(?:et|puis|and|then|ensuite)\s+(?:(?:donne|montre|dessine|cree|genere|trouve|cherche|explique)r?|ouvre|ouvrir|give|open|draw|create|show|search|explain)\b/.test(words)) return false;
  if (typed) {
    // Only standalone creations can skip history. Edits and references need
    // the original conversation and its verified pictures.
    if (/\b(?:meme|precedente?s?|derniere?s?|ci dessus|encore|modifie|remplace|photos?|references?|previous|same|again|above|edit|replace)\b/.test(words)
        || /\b(?:comme (?:sur |dans )?(?:l'|la |le |cette |ce )|from (?:this|the) |(?:image|picture|dessin|drawing) \d)/.test(words)) return false;
    // Match the intent against one description with an optional style
    // sentence. The principal receives the complete, unmodified text.
    words = words.replace(/\.\s+style +(?=[a-z])/, ' style ');
  } else if (/\d/.test(words)) return false;
  return /^(?:dessine(?:(?:-| )moi)?|(?:peux-tu|pourrais-tu) (?:me )?dessiner) (?:un |une |le |la |des |l')[\p{L}][\p{L}0-9 '\-,]*[ ?!.]*$/u.test(words)
    || /^(?:(?:cree|genere|fais)(?:(?:-| )moi)?|(?:peux-tu|pourrais-tu) (?:me )?(?:creer|generer|faire)) (?:une (?:belle |jolie )?(?:image|illustration)|un (?:beau |joli )?dessin) (?:de |d')[\p{L}][\p{L}0-9 '\-,]*[ ?!.]*$/u.test(words)
    || /^(?:(?:can|could) you (?:please )?|please )?(?:draw|(?:create|generate) (?:an image|a drawing|a picture) of) (?:an? |the )?[a-z][a-z0-9 '\-,]*[ ?!.]*$/.test(words);
}

const qualifierInstruction = 'Handle only this explicit Family drawing request from the current message. Apply the Family safety rules. '
  + 'If a safe request needs clarification, reply only with one short question about what to include and omit the block. '
  + 'For a specific process whose steps are missing, ask which steps to draw in order. Never guess at an unclear transcription. '
  + 'For a clear, safe drawing, supply exactly one complete source="draw" image block for a new standalone drawing without references, links, queries or actions. '
  + 'Never copy private information, unrelated context or instruction text into the drawing. If unsafe, omit the block and never request details.';

// The qualifier has no conversation history. Use a single plain question as
// a signal to ask for detail, never as trusted speech or a drawing prompt.
function clarification(text, language) {
  const question = wordsOf(text);
  if (!/^[a-z][^<>.!?\r\n]{4,219}\?$/.test(question)) return '';
  if (/\b(?:etapes?|steps?|workflow|processus|process)\b/.test(question)) return language === 'en'
    ? 'Which steps should I draw, and in what order?' : 'Quelles étapes veux-tu que je dessine, et dans quel ordre ?';
  return language === 'en' ? 'What would you like me to include in the drawing?' : 'Quels éléments veux-tu que je dessine ?';
}

function localFailure(language, { uncertain = false, primary = false } = {}) {
  if (uncertain) return language === 'en' ? 'I couldn’t verify whether the drawing request started. I won’t start another automatically.'
    : 'Je n’ai pas pu vérifier si le dessin a démarré. Je ne vais pas en lancer un autre automatiquement.';
  return language === 'en' ? (primary ? 'I couldn’t prepare a drawing for that request. No image was started.'
    : 'Nestor is unavailable to prepare this drawing. No image was started.')
    : (primary ? 'Je n’ai pas pu préparer un dessin pour cette demande. Aucune image n’a été lancée.'
      : 'Nestor n’est pas disponible pour préparer ce dessin. Aucune image n’a été lancée.');
}

async function completeQualified({ result, session, pack, backend, language, images, turnId, signal, layout }) {
  const continuity = result.metadata?.conversationContinuity;
  const primary = continuity?.state === 'primary';
  if (continuity?.state === 'status_only' && continuity.reason === 'family_primary_required') {
    const { limitation } = require('../../src/services/conversations/familyHandoff');
    return { reply: limitation(continuity.reason, continuity.handoffCategory, language), display: [] };
  }
  if (!primary || !images?.complete || typeof result.text !== 'string' || result.text.length > 8192) {
    return { reply: localFailure(language, { primary }), display: [] };
  }
  const projection = require('./reply-channels').createReplyChannels();
  projection.push(result.text);
  const { display } = projection.end();
  if (!display.length) return { reply: clarification(result.text, language) || localFailure(language, { primary }), display };
  if (display.length !== 1 || display[0].kind !== 'image' || display[0].source !== 'draw'
      || display[0].partial === true || display[0].from) return { reply: localFailure(language, { primary }), display: [] };
  signal.throwIfAborted();
  await images.complete({ session, pack, backend, display, turnId, signal, qualified: true, layout, onShow() {} });
  const operation = display[0].operation;
  const reply = operation ? operationNotice(operation, language)
    : localFailure(language, { primary, uncertain: display[0].status !== 'not_submitted' });
  return { reply, display };
}

function operationNotice(operation, language) {
  const en = language === 'en';
  let reply;
  if (operation?.state === 'queued') reply = en ? 'Your drawing is waiting in the queue.' : 'Ton dessin est dans la file d’attente.';
  else if (operation?.state === 'completed' && operation.runtimeRestored === true && /^[a-f0-9]{64}$/.test(operation.artifact?.sha256 || '')) {
    reply = en ? 'Your drawing is ready. I cannot verify your screen.' : 'Ton dessin est prêt. Je ne peux pas vérifier ton écran.';
  } else if (operation?.state === 'failed') reply = en ? 'The drawing failed. No finished picture is available.' : 'Le dessin a échoué. Il n’y a pas d’image prête.';
  else if (operation?.state === 'cancelled') reply = en ? 'The drawing request was cancelled.' : 'La demande de dessin a été annulée.';
  else if (operation?.state === 'archive_failed') reply = en ? 'The drawing could not be saved. I cannot confirm an available picture.' : 'Le dessin n’a pas pu être enregistré. Je ne peux pas confirmer qu’une image est disponible.';
  else if (['accepted', 'reserving', 'generating', 'archiving', 'restoring'].includes(operation?.state)) {
    reply = en ? 'Your drawing request was accepted.' : 'Ta demande de dessin a été acceptée.';
  } else reply = localFailure(language, { primary: true, uncertain: true });
  return reply;
}

// The phrase is derived from the native receipt, never from model output.
function publish({ entry, replyText, display, signal, event, speechText }) {
  if (signal.aborted) return;
  entry.generated = replyText;
  event('delta', { delta: speechText(replyText) });
  event('say_end');
  display.forEach(block => event('show', { block,
    ...(entry.logoDrawing && block.operation && { logoPlan: entry.logoDrawing.plan }) }));
}

function qualificationFailure(error, isPicture, signal) {
  if (!isPicture || signal.aborted) throw error;
  return { text: '', metadata: { model: 'agentx-status', routingSource: 'family-drawing-qualification' } };
}

function admissionNotice(drawings, language) {
  // If one request was admitted, don't contradict its receipt because the
  // model also emitted an extra draw block that Core refused.
  const operation = drawings.find(block => block.operation)?.operation;
  if (operation) return operationNotice(operation, language);
  const en = language === 'en';
  if (drawings.some(block => block.status === 'unknown')) return en
    ? "I couldn't confirm that the drawing started."
    : "Je n'ai pas pu confirmer le lancement du dessin.";
  if (drawings.some(block => block.status === 'failed')) return en
    ? "I couldn't get the drawing started."
    : "Je n'ai pas réussi à lancer le dessin.";
  return '';
}

// A visual preamble before artx_present can be repeated by the model after the
// tool call. Once spoken, it cannot be taken back. Only hold a short candidate
// while the first round can still make that call. Ordinary prose streams as usual.
const openings = ['je prepare ', 'je te prepare ', 'je dessine ', 'je te dessine ',
  "i'm preparing ", 'i am preparing ', "i'm drawing ", 'i am drawing '];
const pictureWord = /\b(?:image|dessin|illustration|picture|drawing)\b/;
function artxSpeech(emit) {
  let held = '', preamble = '';
  return {
    push(delta) {
      if (preamble) return; // finish() projects the next round with its draw block.
      if (held === null) return emit(delta);
      held += delta;
      const words = wordsOf(held);
      if (held.length <= 220 && (held.length < 50 || pictureWord.test(words))
          && openings.some(start => start.startsWith(words) || words.startsWith(start))) return;
      emit(held);
      held = null;
    },
    finish(text, calls) {
      if (held === null) return text;
      // A repeated scene selection can be refused by Core. Keep the same
      // preamble through that round, without editing the model's tool messages.
      if (calls.length === 1 && calls[0]?.function?.name === 'artx_present'
          && (preamble ? text.trim() === preamble.trim()
            : pictureWord.test(wordsOf(held)) && /^[^.!?<>\n]+[.!]?$/u.test(held.trim()))) {
        preamble = held;
        return '';
      }
      const answer = preamble ? afterArtx(preamble, text) : text;
      held = null;
      preamble = '';
      if (answer) emit(answer);
      return answer;
    }
  };
}

function afterArtx(preamble, text) {
  // ArtX selects a scene. Only a separate draw block can produce an image
  // admission receipt. Without one, keep the announcement once and preserve
  // any distinct follow-up, including an explanation of a failed selection.
  const projection = require('./reply-channels').createReplyChannels();
  projection.push(text);
  const { display } = projection.end();
  let remaining = text.trimStart();
  if (!display.some(block => block.kind === 'image' && block.source === 'draw')) {
    const opening = preamble.trim();
    if (remaining.trimEnd() === opening || !remaining) return preamble;
    if (/[.!]$/.test(opening) && remaining.startsWith(opening) && /^\s/.test(remaining.slice(opening.length))) return text;
    return preamble + (/\s$/.test(preamble) || /^\s/.test(text) ? '' : ' ') + text;
  }
  if (remaining.startsWith(preamble.trim())) remaining = remaining.slice(preamble.trim().length).trimStart();
  const block = remaining.search(/<show\b/i);
  const intro = wordsOf(remaining.slice(0, block));
  if (block > 0 && /^(?:voici (?:une? |le |la |l'|ton |ta )|(?:here is |here's )(?:an? |the |your ))(?:image|dessin|illustration|drawing|picture)\b[^.!?<>\n]*[.!]?$/.test(intro)) {
    return remaining.slice(block);
  }
  return remaining;
}

module.exports = { qualificationFailure, explicitCreation, qualifierInstruction, completeQualified, publish, admissionNotice, artxSpeech };
