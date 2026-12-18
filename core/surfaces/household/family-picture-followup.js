'use strict';

const { fold } = require('../../src/services/photos/photoFilters');
const { loadFrameConfig } = require('../../src/services/photos/photoFrameService');
const { familyFrameTurn } = require('./family-frame-access');
const { familyFrameReceipts } = require('./family-frame-receipts');

// The voice relay reserves the current turn before this read. Exclude that
// exact reservation, never skip another pending or intervening turn.
async function recentPhotoTurns({ conversations, excludeTraceId }, session) {
  if (!conversations) return [];
  const rows = await conversations.listTurns({
    sessionId: session.sessionId, packId: session.packId, scopeId: session.scopeId,
    ...(excludeTraceId && { traceId: { $ne: excludeTraceId } })
  }, { sort: { createdAt: -1, _id: -1 }, limit: 6 });
  // Direct recordTurn writes the schema default 'not_recorded'. Reserved
  // turns use settleTurn and must have reached 'completed' to be usable.
  const recent = [];
  for (const row of rows) {
    const age = Date.now() - Date.parse(row.createdAt);
    if (row.sessionId !== session.sessionId || row.scopeId !== session.scopeId || row.packId !== session.packId
      || row.knowledgeStatus !== 'not-required-picture-lookup' || row.safetyFlags?.length || row.interrupted
      || ![undefined, 'not_recorded', 'completed'].includes(row.outcome) || !Number.isFinite(age) || age < 0 || age >= 120000) break;
    recent.push(row);
  }
  return recent;
}

// A speech recognizer can lose question intonation. Treat a suggested place
// or subject as a request to verify it. Never turn it into a new query.
function kind(text) {
  if (typeof text !== 'string' || text.length > 160) return null;
  const value = fold(text).replace(/[, ]+/g, ' ').replace(/[?!.]+$/, '').trim()
    .replace(/^(?:nestor |hey nestor )/, '').replace(/^est[- ]ce que /, '')
    .replace(/ (?:s'il te plait|svp|stp|please)$/, '');
  if (/^(?:(?:montre[- ]moi|tu peux me montrer|peux[- ]tu me montrer|affiche[- ]moi) )?(?:une autre(?: photo)?|la suivante)$/.test(value)
    || /^(?:(?:can you )?show me )?(?:another (?:one|photo)|the next photo)$/.test(value)) return 'another';
  if (/^quel (?:est le )?rapport$/.test(value)) return 'match';
  if (/\b(?:et|puis|ensuite|and|then|web|internet|cherche|trouve|affiche|ouvre|dessine|meteo|weather|quelles?|quels?|heure|demain|tomorrow)\b/.test(value)) return null;

  const place = value.replace(/^(?:ca |celle-la )?(?:c'(?:est|etait)|on est|on etait|cette photo a ete prise) /, '');
  if ((place !== value && /^(?:a |au |aux |dans |en |sur |chez )[\p{L} '\-]{1,55}$/u.test(place))
    || /^(?:c'(?:est|etait) ou(?: ca)?|ou (?:est-ce que )?(?:cette photo a ete prise|a ete prise (?:cette|la) photo))$/.test(value)
    || /^(?:(?:was|is) (?:this|that|it) (?:at|in|on) [a-z '-]+|where was (?:this|that) (?:photo )?taken)$/.test(value)) return 'place';

  const vision = value.replace(/ (?:les|nos|mes|ces|cette|la|des) (?:photos?|images?)(?: que tu (?:me montres|viens de me montrer))?(?: toi)?$/, '');
  if ((vision !== value && /^(?:tu (?:vois|peux voir|arrives a voir|es capable de voir)|vois[- ]tu|peux[- ]tu voir)(?: vraiment)?$/.test(vision))
    || /^(?:tu (?:les|la) vois|tu peux (?:la|les) voir|tu vois ce que tu me montres)(?: toi)?$/.test(value)
    || /^(?:can|do) you (?:actually )?see (?:it|them|(?:this|the|these|our|my) (?:photos?|pictures?))$/.test(value)) return 'vision';

  const scene = value.replace(/ (?:sur|dans) (?:la|cette) (?:photo|image)$| (?:la[- ])?dessus$/, '');
  if (/^(?:qu'est[- ]ce que tu vois|tu vois quoi|que vois[- ]tu|qu'est[- ]ce qu'il y a|il y a quoi|c'est qui|qui est[- ]ce|tu vois qui)$/.test(scene)
    || /^(?:qui est|tu vois ce qu'il y a|(?:decris[- ]moi|decris|tu peux me decrire)) (?:sur |dans )?(?:la|cette) (?:photo|image|scene)$/.test(value)
    || /^(?:what do you see|(?:who|what)(?:'s| is) in (?:this|the) (?:photo|picture)|describe (?:this|the) (?:photo|picture))$/.test(value)) return 'scene';

  if (/^pourquoi (?:(?:tu as choisi|tu me montres|tu m'as montre) )?(?:celle[- ](?:la|ci)|cette photo|ca)$/.test(value)
    || /^(?:ce n'est|c'est) pas (?:ca|la bonne(?: photo)?|ce que (?:je voulais|j'ai demande))$/.test(value)
    || /^(?:ca (?:n'a aucun|a pas de) rapport|why (?:this|that) (?:one|photo)|that's not (?:it|the right photo))$/.test(value)) return 'match';
  return null;
}

function explanation(type, ranked, en) {
  const method = ranked
    ? (en ? 'I chose this photo by similarity.' : 'J’ai choisi cette photo par ressemblance.')
    : (en ? 'The filename matched the search.' : 'Le nom du fichier correspondait à la recherche.');
  if (type === 'place') return (en ? 'I can’t confirm the location. ' : 'Je ne peux pas confirmer le lieu. ') + method;
  if (type === 'match') return method + (en ? ' It may not be the one you wanted.' : ' Ce n’est peut-être pas celle que tu cherchais.');
  return en ? 'I can look up photos in the frame, but I can’t see what’s in them.'
    : 'Je peux chercher les photos du Cadre, mais je ne vois pas ce qu’il y a dessus.';
}

async function followup(device, session, request) {
  const type = kind(request.text);
  if (!type || session.status !== 'active' || !familyFrameTurn(device, session.packId, session.scopeId)) return null;
  for (const row of await recentPhotoTurns(request, session)) {
    if (!row.display?.length) {
      const previous = kind(row.inputText);
      if (previous && previous !== 'another') continue;
      break;
    }
    const [block] = row.display;
    if (row.display.length !== 1 || block?.id !== 'family-picture' || block.kind !== 'image'
      || block.source !== 'photos' || block.status !== 'found') break;
    const token = /^\/api\/photos\/frame\/lookup\/([A-Za-z0-9_-]{43})\/image$/.exec(block.image?.url)?.[1];
    const receipt = familyFrameReceipts.claim(device, token);
    if (!receipt?.lookup || receipt.sessionId !== session.sessionId) break;
    let config;
    try { config = loadFrameConfig(); } catch { break; }
    if (!config?.conversationLookupEnabled || config.conversationLookupMode !== 'frame-only') break;
    request.signal.throwIfAborted();
    if (type === 'another') return { source: 'photos', query: receipt.lookup.query, exclude: receipt.assetId };
    return { text: explanation(type, receipt.lookup.ranked, request.language === 'en'), display: [] };
  }
  return null;
}

module.exports = { followup, recentPhotoTurns };
