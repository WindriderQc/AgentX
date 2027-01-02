'use strict';

const { valid } = require('../../../public/js/conversation-written');
const { relayOf, fingerprint } = require('./relayContext');

// Read a bounded window but send at most two intact exchanges. Ranking and
// ambiguity detection run here. No extra inference, index or persisted summary.
const WINDOW = 32;
const fold = text => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const RESET = /^(?:nouveau sujet|autre sujet|new topic)\b/;
function position(words) {
  if (/\b(?:premiere?|position un|first|1er)\b/.test(words)) return 1;
  if (/\b(?:deuxieme|seconde?|position (?:deux|2)|second|2e)\b/.test(words)) return 2;
  if (/\b(?:troisieme|position (?:trois|3)|third|3e)\b/.test(words)) return 3;
  return 0;
}
const ORDINAL = /\b(?:premier|deuxieme|troisieme|second|dernier)(?:e|s|es)?\b|\b(?:position (?:un|deux|trois|[123])|first|third|[123](?:er|e|eme))\b/;
const CHANGE = /\b(?:correction|corrige|rectification|mise a jour|remplace|desormais|plutot|finalement|au lieu de|replace|instead|actually)\b/;
const PICK = /^(?:je parle (?:de|du|des)|je voulais dire|celle|celui|dans (?:le|la)|pour (?:le|la)|i meant|the one)\b/;

// A short ellipsis can reuse a subject, but never assume that the most
// recent number is the right one. For example, two corrected times with no
// current focus need a question before either value is read aloud.
const IMPLICIT = /^(?:(?:et|pis|puis|alors|donc|and|what about)\b|(?:ca|c|il|elle|lui|eux|on|a quelle heure|quand|pour quand|combien|a combien|quelle heure|lequel|laquelle)\b.*\b(?:deja|finalement|maintenant|quand|heure|combien|au juste)\b)/;
const OTHER = /^(?:(?:et|pis|puis|and) )?(?:l autre|the other one)(?: |$)/;
function implicit(words) {
  return words.split(' ').length <= 15 && (IMPLICIT.test(words) || OTHER.test(words) || /\bdeja$/.test(words));
}

function refersBack(text) {
  const words = fold(text);
  return !RESET.test(words) && (implicit(words) || ORDINAL.test(words) || CHANGE.test(words) || PICK.test(words)
    || /\b(?:celui|celle|ceux|celles|l autre|ta reponse|tu viens de|cette liste|ce tableau|on revient|rappelle moi)\b/.test(words)
    || /\b(?:the other|that one|your answer|this list)\b/.test(words));
}

// For an explicit spoken recall without a card, require a shared subject
// from a user's actual correction. A model reply is never a correction source.
const FILLER = new Set(('avec dans cette pour apres avant quelle quels quelles quel quand quoi comment notre votre '
  + 'rappelle rappelle-moi donne seulement juste sans carte reponse reponds dis moi objet fictif exemple '
  + 'conserve nouveau nouvelle maintenant mise jour finalement remplace correction changement position plutot '
  + 'heure heures minute minutes nom nombre couleur uniquement mot mots confirme valeur histoire sujet '
  + 'deja alors puis pour quand celui celle autre autres part commence etait quoi nouvelle donne repond '
  + 'what which where give only previously answer without instead actually correction').split(' '));
function subjectWords(words) {
  return new Set(words.split(' ').filter(w => w.length >= 4 && !FILLER.has(w) && !CHANGE.test(w)));
}

function spokenRevision(pairs, words) {
  const prior = pairs[0];
  const resolving = prior.topicQuestion;
  const revisions = pairs.filter(p => !p.cards.length && CHANGE.test(p.words) && !ORDINAL.test(p.words)
    && !p.messages[0].content.includes('?') && !RESET.test(p.words));
  if (!revisions.length) return null;
  const terms = subjectWords(words);
  const match = (pair, tokens) => pair.words.split(' ').some(w => tokens.has(w));
  const direct = revisions.find(p => match(p, terms));
  const answer = p => ({ history:p.messages, keepLocal:p.relay || resolving, corrected:true });

  // Bind a subject only when the user supplied a label, and keep its newest
  // complete revision. Never learn a label or a new value from assistant text.
  const topics = new Map();
  for (const p of revisions) {
    const label = /^(?:correction|mise a jour|rectification)(?: pour| de)? (?:la |le |du |de la |l )?([a-z]{4,})\b/.exec(p.words)?.[1];
    if (label && !FILLER.has(label) && !topics.has(label)) topics.set(label,p);
  }
  const explicit = [...topics.keys()].filter(k => terms.has(k));
  const clarify = () => ({ history:revisions[0].messages, keepLocal:true, clarifyTopic:true });
  if (explicit.length > 1) return clarify();
  if (explicit.length === 1) return answer(topics.get(explicit[0]));
  if (direct) return answer(direct);
  if (!topics.size || !implicit(words) || CHANGE.test(words) || prior.cards.length || resolving) return null;
  const focus = [...topics.keys()].filter(k => (' ' + prior.words + ' ').includes(' ' + k + ' '));
  if (OTHER.test(words)) {
    if (topics.size === 2 && focus.length === 1) {
      const other = [...topics].find(([k])=>k!==focus[0])[1];
      return { history:[...other.messages, ...prior.messages], keepLocal:true, otherTopic:true };
    }
  } else if (!terms.size && /\b(?:heure|quand|combien|deja)\b/.test(words)) {
    if (focus.length === 1) return answer(topics.get(focus[0]));
    if (topics.size === 1 && prior.relay) return answer([...topics.values()][0]);
  } else return null;
  if (topics.size > 1) return clarify();
  return null;
}

function titleWords(title) {
  if (typeof title !== 'string' || title.length > 120) return [];
  return fold(title).split(' ').filter(w=>w.length > 2 && !/^(?:une|les|des|dans|pour|liste|listes|objets|tableau|the|list|items)$/.test(w));
}
const named = (words, card) => card.keys.some(k => (' ' + words + ' ').includes(' ' + k + ' '));

function exchange(row, session, turnId, selection) {
  if (!row || row.sessionId !== session.sessionId || row.packId !== session.packId || row.scopeId !== session.scopeId
      || row.modeId !== session.modeId || !row.traceId || row.traceId === turnId || row.clientTurnId === turnId
      || row.channel !== 'voice' || row.outcome !== 'completed' || row.interrupted || row.attachments?.length
      || row.textRetention === 'preview-only' || row.speaker?.agentId && row.speaker.agentId !== 'main'
      || row.safetyFlags?.length || row.applicationEvent || row.speakerAgentId && row.speakerAgentId !== 'main'
      || typeof row.inputText !== 'string' || !row.inputText.trim() || row.inputText.length > 1500
      || typeof row.replyText !== 'string' || row.inputSha256 !== fingerprint(row.inputText)
      || row.replySha256 !== fingerprint(row.replyText)) return null;
  const { toolEvidence: evidence, written, display = [] } = row;
  const relay = relayOf(row);
  const clarification = evidence?.authority === 'agentx/core' && evidence.status === 'observed'
    && evidence.voiceClarification === 'list' && !display?.length
    && ['De quelle liste parles-tu ?', 'Which list do you mean?'].includes(row.replyText);
  const topicQuestion = evidence?.authority === 'agentx/core' && evidence.status === 'observed'
    && evidence.voiceClarification === 'topic' && !display?.length
    && ['Tu parles de quel sujet ?', 'Which topic do you mean?'].includes(row.replyText);
  const native = evidence?.authority === 'hermes' && evidence.status === 'observed'
    && evidence.runId && evidence.sessionKey === 'agentx:personal:' + session.sessionId;
  if (!(relay || native || clarification || topicQuestion) || (written?.sourceRunId && written.sourceRunId !== evidence.runId)
      || !Array.isArray(evidence.receipts) || evidence.receipts.length
      || !valid(written) || written.status !== 'complete' || written.gap || written.sourceTurnId !== row.traceId
      || !Number.isSafeInteger(written.revision) || written.revision < 1 || !Array.isArray(display)
      || display.length > 4 || display.some(b => !b?.id || b.partial || b.redacted || !['list','table'].includes(b.kind)
        || typeof b.body !== 'string' || !b.body.trim())) return null;
  const ids = written.segments.filter(s => s.kind === 'display').map(s => s.blockId);
  if (ids.length !== display.length || new Set(ids).size !== ids.length) return null;
  const parts = [row.replyText], cards = [];
  for (const id of ids) {
    const block = display.find(b => b.id === id);
    if (!block) return null;
    const selected = selection?.traceId === row.traceId && selection.blockId === id
      && selection.sourceRevision === written.revision
      && selection.hash === fingerprint(block.body.replace(/[\u0000-\u001f\u007f]/g, ' '));
    const keys = titleWords(block.title);
    cards.push({ keys, selected });
    parts.push((selected ? 'Carte sélectionnée' : 'Carte précédente') + ' (' + block.kind + ')'
      + (keys.length ? ' ' + keys.join(' ') : '') + '\n' + block.body);
  }
  const content = parts.join('\n').trim();
  if (!content || content.length > 2000) return null;
  return { relay: Boolean(relay), clarification, topicQuestion, cards, words: fold(row.inputText), messages: [{ role:'user', content: row.inputText }, { role:'assistant', content }] };
}

function selectExchanges(pairs, text) {
  const words = fold(text);
  const fallback = () => ({ history: pairs.slice(0,2).reverse().flatMap(pair => pair.messages),
    keepLocal: pairs[0].relay && refersBack(text) });
  if (RESET.test(words)) return null;
  if (!ORDINAL.test(words) && !pairs[0].clarification && (refersBack(text) || pairs[0].topicQuestion)) {
    const revision = spokenRevision(pairs, words);
    if (revision) return revision;
  }
  const cards = [];
  for (const pair of pairs) {
    for (const card of pair.cards) {
      // A later edition of the same named list supersedes the previous one.
      if (card.keys.length && cards.some(c => c.keys.join(' ') === card.keys.join(' ') && c.pair !== pair)) continue;
      cards.push({ ...card, pair });
    }
  }
  const prior = pairs[0];
  const resolving = prior.clarification && !ORDINAL.test(words) && cards.some(card => named(words,card));
  if (!cards.length || (!refersBack(text) && !resolving)) return fallback();
  const matches = cards.filter(card => named(words,card));
  const pointed = /\b(?:selectionne|selectionnee|a l ecran|affichee|affiche|selected)\b/.test(words)
    ? cards.filter(c => c.selected) : [];
  const candidates = matches.length ? matches : pointed.length ? pointed : cards;
  const chosen = candidates[0];
  const ordinal = ORDINAL.test(words) || resolving;
  if (ordinal && candidates.length > 1 && !/\b(?:chaque|chacune|respectivement|both|each)\b/.test(words)) {
    return { history: [...new Set(candidates.slice(0,2).map(c=>c.pair))].reverse().flatMap(p=>p.messages),
      keepLocal: true, clarify: true };
  }
  if (!matches.length && !ordinal) return fallback();
  const newer = pairs.slice(0,pairs.indexOf(chosen.pair));
  const target = position(resolving ? prior.words : words);
  const change = newer.find(p => CHANGE.test(p.words) && !p.messages[0].content.includes('?')
    && (!target || !position(p.words) || position(p.words) === target)
    && (named(p.words,chosen) || (cards.length === 1 && ORDINAL.test(p.words))));
  // Preserve the question being clarified alongside the latest user revision.
  // Without a revision retain the original ordered answer, including its title.
  const source = change || chosen.pair;
  // Never send the superseded list alongside an explicit replacement at this
  // position. Keep the full exchange, including the user's correction.
  const samePosition = change && target && target === position(change.words);
  const previousAnswer = prior.relay && ORDINAL.test(prior.words) && cards.length === 1;
  const selected = resolving ? [source,prior] : samePosition ? [change] : change ? [chosen.pair,change]
    : previousAnswer ? [chosen.pair,prior] : [chosen.pair];
  return { history: [...new Set(selected)].flatMap(p=>p.messages),
    keepLocal: Boolean(source.relay || chosen.pair.relay || resolving
      || (prior.relay && ordinal)), corrected: Boolean(change), resolving };
}

async function voiceRelayDialogue(conversations, { session, turnId, text }, selection) {
  const { sessionId, scopeId, packId } = session;
  if (!sessionId || scopeId !== 'personal' || packId !== 'personal_operator' || session.backend !== 'hermes'
      || session.status !== 'active' || session.agentId && session.agentId !== 'main'
      || session.ephemeral || session.llmx || !conversations?.listTurns) return null;
  const rows = await conversations.listTurns({ sessionId, scopeId, packId },
    { sort:{ createdAt:-1, _id:-1 }, limit:WINDOW + 1 });
  const pairs = [];
  for (const row of rows.slice(0,WINDOW + 1)) {
    if (!pairs.length && row.outcome === 'pending' && (row.clientTurnId === turnId || row.traceId === turnId)) continue;
    const pair = exchange(row, session, turnId, selection);
    if (!pair) break;
    pairs.push(pair);
    if (pairs.length === WINDOW || RESET.test(pair.words)) break;
  }
  return pairs.length ? selectExchanges(pairs, text) : null;
}

module.exports = { voiceRelayDialogue, refersBack };
