'use strict';

const { familyFrameTurn, framePrincipal, screenLookupEnabled } = require('./family-frame-access');
const { loadFrameConfig } = require('../../src/services/photos/photoFrameService');
const { familyFrameReceipts } = require('./family-frame-receipts');
const { followup, recentPhotoTurns } = require('./family-picture-followup');

const { CATALOG, normalize } = require('./sound-library');
const fr = /^(?:(?:est-ce que tu peux|peux-tu|pourrais-tu) me montrer|montre-moi|(?:peux-tu|pourrais-tu) afficher|affiche-moi) (?:une image|une illustration) (?:de |du |d')([\p{L}][\p{L} '-]*)[ ?!.]*$/u;
const en = /^(?:(?:can|could) you (?:please )?show me|(?:please )?show me) (?:an image|a picture) of ([a-z][a-z '-]*)[ ?!.]*$/;
const { fold } = require('../../src/services/photos/photoFilters');
const word = text => normalize(text).replace(/[‐‑]/g, '-').trim();
const names = new Map();
for (const animal of CATALOG) for (const name of animal.names || []) {
  const key = word(name);
  if (!names.has(key)) names.set(key, animal);
  else if (names.get(key) !== animal) names.set(key, null);
}

// Intent alone does not authorize sending arbitrary speech to a search provider.
function genericPicture(text) {
  if (typeof text !== 'string' || text.length > 160 || /[,;:<>\n\r]/.test(text)) return null;
  const clean = word(text).replace(/[.!?]+$/, '').trim();
  if (/\b(?:artx|puis|ensuite|then|album|albums|galerie|gallery|photos)\b|\b(?:et|and) (?:montre|affiche|ouvre|cherche|dessine|explique|show|open|search|draw|explain)\b/i.test(clean)) return null;
  const match = fr.exec(clean) || en.exec(clean);
  if (!match) return null;
  const exact = match[1].trim().replace(/ (?:s'il te plait|svp|stp|please)$/, '').replace(/^(?:(?:un|une|le|la|les|des|the|a|an) |l')/, '');
  return { subject: exact, animal: names.get(exact) || null };
}

// Normalize only the initial request. Never rewrite the subject to guess
// a source or pass a transcript to a public provider.
function spokenRequest(text) {
  return text.normalize('NFC').toLowerCase().replace(/[’ʼ]/g, "'").replace(/[‐‑]/g, '-')
    .replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '').trim()
    .replace(/^(?:(?:est[- ]ce que )?tu (?:peux|pourrais)|peux[- ]tu|pourrais[- ]tu) me (montrer|trouver|chercher|afficher) /,
      (_, verb) => ({ montrer:'montre-moi ', trouver:'trouve-moi ', chercher:'cherche ', afficher:'affiche-moi ' })[verb])
    .replace(/^(montre|trouve|retrouve|affiche) moi /, '$1-moi ')
    .replace(/^(?:can|could) you (?:please )?(show me|find) /, '$1 ')
    .replace(/ (?:s'il te pla[iî]t|svp|stp|please)$/, '');
}

// An explicit household source is never a public-image or drawing request.
function householdPicture(text) {
  if (typeof text !== 'string' || text.length > 160 || /[,;:<>/\\\n\r]/.test(text)) return null;
  const clean = spokenRequest(text);
  const localFr = /^(?:montre-moi|trouve-moi|retrouve(?:-moi)?|cherche|affiche-moi) (?:une|la|des) (?:photo|photos|image|images) (?:de |du |d')([\p{L}\p{N}][\p{L}\p{N} '\-]{0,79}) dans (?:mes|nos|les) (photos|médias|medias)(?: s'il te plaît)?$/u;
  const localEn = /^(?:please )?(?:show me|find) (?:a|the|some) (?:photo|photos|image|images|picture|pictures) of ([\p{L}\p{N}][\p{L}\p{N} '\-]{0,79}) in (?:my|our|the) (photos|media)(?: please)?$/u;
  const possessiveFr = /^(?:montre-moi|affiche-moi|trouve-moi|retrouve|cherche) (?:nos|mes) photos (?:de |du |d')([\p{L}\p{N}][\p{L}\p{N} '\-]{0,79})$/u;
  const sourceFirst = /^(?:cherche|retrouve|trouve(?:-moi)?) (?:une photo )?dans nos photos (?:une photo |des photos )?(?:de |du |d')([\p{L}\p{N}][\p{L}\p{N} '\-]{0,79})$/u;
  const possessive = possessiveFr.exec(clean) || sourceFirst.exec(clean);
  const exact = localFr.exec(clean) || localEn.exec(clean);
  const subject = exact?.[1] || possessive?.[1];
  if (!subject || /\b(?:(?:puis|ensuite|then)|(?:et|and) (?:montre|affiche|ouvre|cherche|dessine|explique|show|open|search|draw|explain))\b/.test(subject)) return null;
  return { source: possessive || exact[2] === 'photos' ? 'photos' : 'media', query: subject.trim() };
}

async function householdReply(intent, { language, signal, turnId, frameAllowed = false, issueFrameImage,
  frame = () => require('../../src/services/photos/photoFrameService').createPhotoFrameService() }) {
  const en = language === 'en';
  const unavailable = en ? 'Family photo search is unavailable here.' : 'La photothèque Famille n’est pas accessible ici.';
  // There is no explicitly approved general Media source in this route.
  if (!frameAllowed || typeof issueFrameImage !== 'function' || intent.source !== 'photos') return { text: unavailable, display: [] };
  signal.throwIfAborted();
  let selected;
  try { selected = await frame().lookup(intent.query, signal, language, intent.exclude); }
  catch {
    signal.throwIfAborted();
    return { text: unavailable, display: [] };
  }
  signal.throwIfAborted();
  if (!selected) return { text: en ? 'I couldn’t find a matching photo in the Family library.'
    : 'Je n’ai pas trouvé de photo correspondante dans nos photos.', display: [] };
  const src = issueFrameImage(selected.id, selected.grantKey, { query: intent.query, ranked: selected.ranked === true });
  if (!src) return { text: unavailable, display: [] };
  const block = { id: 'family-picture', key: 'family-picture:' + turnId, kind: 'image', source: 'photos',
    title: en ? 'Photo from the Family library' : 'Photo de notre bibliothèque', body: en ? 'Family photo' : 'Photo de famille',
    status: 'found', image: { url: src, sourceLabel: en ? 'Family library' : 'Nos photos' } };
  if (selected.ranked) return { text: en ? 'Here’s the closest match from the photo frame.'
    : 'Voici la photo du Cadre qui se rapproche le plus de ta demande.', display: [block] };
  return { text: en ? 'I found a photo in the Family library.' : 'J’ai trouvé une photo dans nos photos.', display: [block] };
}

async function reply({ text, language, visuals, signal, turnId, frameAllowed, frame, issueFrameImage, choice }) {
  const local = choice?.source === 'photos' ? choice : householdPicture(text);
  if (local) return householdReply(local, { language, signal, turnId, frameAllowed, frame, issueFrameImage });
  const reviewed = visuals?.reviewedFamilyPicturesEnabled?.();
  if (reviewed && !choice) return null;
  const intent = choice ? { subject: word(choice.query), animal: names.get(word(choice.query)) } : genericPicture(text);
  if (!intent) return null;
  return publicReply(intent, { language, visuals, signal, turnId }, reviewed);
}

async function publicReply(intent, { language, visuals, signal, turnId }, reviewed) {
  const en = language === 'en';
  const none = en ? 'No approved public image source is available right now.' : 'Je n’ai pas de source publique d’images approuvée pour le moment.';
  if (!visuals.sources({ family: true }).includes('web')) return { text: none, display: [] };
  if (!intent.animal && !(reviewed && visuals.hasReviewedFamilyPicture?.(intent.subject))) return { text: en ? 'My public picture catalogue does not cover that subject.'
    : 'Mon catalogue d’images publiques ne couvre pas ce sujet.', display: [] };

  signal.throwIfAborted();
  const block = { id: 'family-picture', key: 'family-picture:' + turnId, kind: 'image', source: 'web',
    title: en ? 'Web picture' : 'Image du Web', body: reviewed ? intent.subject : animalSearchQuery(intent.subject, language) };
  const found = await visuals.present(block, { family: true, language }).catch(() => null);
  signal.throwIfAborted();
  if (found?.source !== 'web' || found.status !== 'found' || !found.image?.url) {
    return { text: en ? 'I couldn’t find that picture on the Web.' : 'Je n’ai pas trouvé d’image sur le Web pour le moment.', display: [] };
  }
  return { text: en ? 'I found a picture.' : 'J’ai trouvé une image.', display: [found] };
}

// Personal turns can reuse an exact public catalogue hit. Never invoke the
// frame, follow-up logic or free-text search through this shortcut.
function preparePersonalPublicPicture(text, { visuals, signal, turnId }) {
  const subject = visuals?.publicPhotoSelection?.(spokenRequest(text));
  if (!subject || !visuals.hasReviewedFamilyPicture?.(subject) || !visuals.sources({ family: true }).includes('web')) return null;
  return async language => {
    const result = await publicReply({ subject }, { language, visuals, signal, turnId }, true);
    const [block] = result.display;
    const authority = 'core.visuals';
    return { text: result.text, block,
      metadata: { routingSource: authority }, continuity: { status: 'not-required', source: authority },
      tools: { authority, status: 'observed', receipts: [{ tool: 'public_picture', status: block ? 'completed' : 'failed',
        outcome: block ? 'resolved' : 'unavailable', browserApplied: false }] } };
  };
}

// The normalized label selects a catalogue row. Only its reviewed description
// can leave Core as an animal search query.
function animalSearchQuery(label, language) {
  const animal = names.get(label);
  return animal ? 'animal ' + animal.label[language === 'en' ? 'en' : 'fr'].split(' (')[0] : '';
}

// A source-only answer may refer only to a recent, uninterrupted sequence
// of actual photo lookup turns within this Family session.
function sourceOnly(text) {
  const value = fold(text).replace(/[?!.]+$/, '').trim();
  if (/^(?:(?:plutot )?sur (?:le web|internet)|(?:the )?web|on the web)$/.test(value)) return 'web';
  if (/^(?:plutot )?(?:(?:dans )?(?:nos|mes) photos|(?:dans |sur )?immich|(?:in )?our photos)$/.test(value)) return 'photos';
  return null;
}

function photoChoice(text) {
  if (typeof text !== 'string' || text.length > 160 || /[;:<>/\\\r\n]/.test(text)) return null;
  text = text.replace(/,\s*(?:s['’]il te pla[iî]t|svp|stp|please)[ .!?]*$/i, '');
  if (text.includes(',')) return null;
  const local = householdPicture(text);
  if (local) return local;
  const clean = spokenRequest(text);
  const suffix = /\s+(sur (?:le web|internet)|on the web|(?:dans|sur|in) immich)$/.exec(clean);
  const phrase = suffix ? clean.slice(0, suffix.index) : clean;
  const request = /^(?:montre-moi|affiche-moi|trouve(?:-moi)?|retrouve(?:-moi)?|cherche|show me|find) (?:(?:(?:une?|la|des|les|a|an) (?:vraie? |real )?(?:photos?|images?|pictures?)) (?:de |du |des |d'|of )|(?=(?:un |une |le |la |l'|a |an )))([\p{L}\p{N}][\p{L}\p{N} '\-]{0,79})$/u.exec(phrase);
  if (!request || /\b(?:puis|ensuite|then|album|galerie|gallery|photos|médias|immich|internet|web)\b/.test(request[1])) return null;
  if (/\b(?:et|and) (?:montre|affiche|ouvre|cherche|dessine|explique|show|open|search|draw|explain)\b/.test(request[1])) return null;
  const subject = request[1].replace(/^(?:(?:un|une|le|la|les|a|an|the) |l')/, '').trim();
  // An ordinary request to show a page or a calculation keeps its own route.
  const photoObject = /\b(?:photos?|images?|pictures?)\b/.test(phrase);
  if (!photoObject && !names.get(word(subject))) return null;
  if (!suffix && genericPicture(phrase)) return null;
  if (!suffix) return { source: 'ask', query: subject };
  return { source: suffix[1].endsWith('immich') ? 'photos' : 'web', query: subject };
}

async function previousPhoto(request, session) {
  for (const row of await recentPhotoTurns(request, session)) {
    const initial = photoChoice(row.inputText);
    if (initial) return initial.query;
    const generic = genericPicture(row.inputText);
    if (generic?.animal) return generic.subject;
    if (!sourceOnly(row.inputText)) break;
  }
  return null;
}

// Broader than the search parser. An unclear request can be clarified
// locally, but its words must never be used as an inferred search query.
function unclearFrameRequest(value) {
  if (!/\b(?:photos?|photographies?|photographs?)\b/.test(value)) return false;
  const retrieval = /\b(?:montre[rz]?|affiche[rz]?|(?:re)?cherche[rz]?|(?:re)?trouve[rz]?|voir|show|find|search|look up|see)\b/;
  const direct = /\b(?:veux|voudrais|aimerais|want|would like) (?:une?|la|des|les|mes|nos|a|some|the) photos?\b/;
  if (!retrieval.test(value) && !direct.test(value)) return false;
  try { return loadFrameConfig()?.conversationLookupMode === 'frame-only'; }
  catch { return true; }
}

function requestsFamilyPhotos(text) {
  const value = fold(text).replace(/^est ce /, 'est-ce ');
  // A source choice is handled locally. In particular it must not start
  // a waiting reaction or send a private photo subject to inference.
  const choice = photoChoice(text);
  return Boolean(choice && (choice.source === 'photos' || choice.source === 'media' || /\bphotos?\b/.test(value)))
    || sourceOnly(text) === 'photos' || (/^(?:montre|affiche|retrouve|trouve|cherche|peux|pourrais|est-ce|show|find|can|could)\b/.test(value)
    && /\b(?:nos photos|mes photos|immich|our photos|my photos)\b/.test(value)) || unclearFrameRequest(value);
}

function frameScope(en) {
  return { text: en ? 'I can only show photos from the photo frame here.' : 'Ici, je peux seulement montrer les photos du Cadre.', display: [] };
}

async function replyForTurn(req, browser, packId, session, request) {
  const device = framePrincipal(req, browser);
  let choice = photoChoice(request.text);
  const source = sourceOnly(request.text);
  const en = request.language === 'en';
  if (session.ephemeral && (source === 'photos' || requestsFamilyPhotos(request.text))) {
    return householdReply({ source: 'photos' }, request);
  }
  // A public photograph may select an exact reviewed label, even in frame-only
  // mode. Do not infer an animal search, a private lookup or a follow-up.
  if (!session.ephemeral && /\b(?:photo(?:graphie)? publique|public photo(?:graph)?)\b/.test(fold(request.text))) {
    const subject = request.visuals?.publicPhotoSelection?.(spokenRequest(request.text));
    if (subject) return publicReply({ subject }, request, request.visuals.reviewedFamilyPicturesEnabled());
  }
  if (!source && !session.ephemeral && request.followupAllowed !== false) {
    const next = await followup(device, session, request);
    if (next?.text) return next;
    if (next) choice = next;
  }
  if (!source && !choice && requestsFamilyPhotos(request.text)) {
    const value = fold(request.text);
    if (unclearFrameRequest(value)) {
      if (/\b(?:web|internet|medias?)\b/.test(value)) return frameScope(en);
      return { text: en ? 'Which photo should I look for in the photo frame?' : 'Quelle photo veux-tu voir dans le Cadre?', display: [] };
    }
    return { text: en ? 'What should I look for in our photos?' : 'Que veux-tu que je cherche dans nos photos?', display: [] };
  }
  if (source) {
    const query = await previousPhoto(request, session);
    if (!query) return { text: en ? 'What would you like a photo of?' : 'Tu veux une photo de quoi?', display: [] };
    choice = { source, query };
  }
  // A frame-only installation resolves spoken photo requests directly.
  // Explicit public illustrations and drawing requests keep their own routes.
  if (choice && !choice.exclude && (source || /\bphotos?\b/.test(fold(request.text)))) {
    let config;
    try { config = loadFrameConfig(); }
    catch { return householdReply({ source: 'photos' }, request); }
    if (config?.conversationLookupMode === 'frame-only') {
      if (choice.source === 'web' || choice.source === 'media') return frameScope(en);
      const allowed = familyFrameTurn(device, packId, session.scopeId);
      if (!allowed && screenLookupEnabled(config)) return {
        text: en ? 'Photo frame search is unavailable in this browser. Reopen Family to reconnect.'
          : 'La recherche du Cadre est indisponible ici. Rouvre Famille pour te reconnecter.',
        display: []
      };
      if (!allowed) return {
        text: en ? 'Photo frame search requires a pinned Family device.'
          : 'La recherche dans le Cadre nécessite un appareil épinglé à Famille.',
        display: []
      };
      choice = { source: 'photos', query: choice.query };
    }
  }
  if (choice?.source === 'ask') return { text: en ? 'In our photos or on the Web?' : 'Dans nos photos ou sur le Web?', display: [] };
  return reply({ ...request, choice, frameAllowed: familyFrameTurn(device, packId, session.scopeId),
    issueFrameImage: (id, grantKey, lookup) => familyFrameReceipts.issue(device, session.sessionId, id, grantKey, lookup) });
}

module.exports = { genericPicture, householdPicture, requestsFamilyPhotos, reply, replyForTurn, animalSearchQuery, preparePersonalPublicPicture };
