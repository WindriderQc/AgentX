'use strict';
// A conservative browsing policy over existing proposals, not a replacement analysis.
// Do not interpret OCR (which also occurs in actual photographs) as a document by itself.
const EXCLUDED = 'pochette|(?:album|cd)[ -]?cover|cover art|couverture (?:d[’\x27](?:un )?|de |du )(?:album|disque|livre)|'
  + '\\b(?:document|facture|reçu|recu|receipt|formulaire|ordonnance|ticket de caisse|carte d[’\x27]identit[eé])s?\\b|'
  + 'feuille(?:s)? (?:de |d[’\x27]un[e]? )?papier|sheet of paper|capture(?:s)? d[’\x27][eé]cran|screenshot|'
  + 'm[eè]me internet|internet meme|citation (?:illustr[eé]e|inspirante)|affiche publicitaire';
// A genre or the word 'musique' alone also describes real family photos.
const MUSIC_RELEASE = '\\b(?:parental advisory|album artwork|artwork album|original (?:motion picture )?soundtrack)\\b';
const MUSIC = '\\b(?:musique|music|punk|hip[ -]?hop|rock|m[eé]tal|soundtrack|bande originale|playlist)\\b';
const GRAPHIC = '^(?:une? )?(?:affiche (?:graphique|promotionnelle)|(?:image|illustration|visuel) graphique|'
  + '(?:image|visuel) promotionnel(?:le)?|image carr[eé]e (?:de type|au style|pr[eé]sentant un) (?:visuel promotionnel|style graphique|graphique|design graphique))\\b';
const matches = (input, regex) => ({ $regexMatch: { input, regex, options: 'i' } });
const description = { $ifNull: ['$analysis.card.proposal.description', ''] };
const text = { $concat: [description, ' ',
  { $reduce: { input: { $ifNull: ['$analysis.card.proposal.tags', []] }, initialValue: '',
    in: { $concat: ['$$value', ' ', '$$this'] } } }] };
const width = '$metadata.exif.exifImageWidth', height = '$metadata.exif.exifImageHeight';
const squareIllustratedCover = { $and: [
  { $isNumber: width }, { $gt: [width, 0] }, { $eq: [width, height] },
  { $eq: [{ $ifNull: ['$metadata.exif.make', ''] }, ''] },
  matches(description, '^(?:une? )?(?:illustration|image num[eé]rique|art num[eé]rique)\\b'),
  { $in: ['couverture', { $map: { input: { $ifNull: ['$analysis.card.proposal.tags', []] }, as: 'tag', in: { $toLower: '$$tag' } } }] },
] };
const reason = { $switch: { branches: [
  { case: { $eq: ['$frame.selected', true] }, then: 'selected' },
  { case: { $gt: [{ $ifNull: ['$frame.revision', 0] }, 0] }, then: 'dismissed' },
  { case: { $or: [matches(text, EXCLUDED), matches(text, MUSIC_RELEASE), squareIllustratedCover,
    { $and: [matches(description, GRAPHIC), matches(text, MUSIC)] }] }, then: 'document-or-cover' },
  { case: { $eq: ['$analysis.card.proposal.privacyReview', true] }, then: 'privacy-review' },
  { case: { $ne: ['$analysis.card.proposal.quality', 'bonne'] }, then: 'quality' },
  { case: { $ne: ['$analysis.card.proposal.frameSuitability', 'oui'] }, then: 'model' },
], default: 'suggested' } };
module.exports = { reason };
