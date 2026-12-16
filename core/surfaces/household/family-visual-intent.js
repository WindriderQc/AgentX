'use strict';

// Only an explicit local placement command opens the Family picker. A request
// to invent a logo, describe a photo or edit a scene remains a normal turn.
const clean = value => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const articles = /^(?:le|la|l|un|une|the|an|a) /;
const sticker = /^(?:logo|ecusson|autocollant|sticker)(?: |$)/;
const background = /^(?:fond|arriere plan|background)(?: |$)/;
function command(text) {
  if (typeof text !== 'string' || text.length > 240) return null;
  const input = clean(text).replace(/^(?:hey |ok )?nestor /, '')
    .replace(/^(?:(?:est ce que tu peux|peux tu|pourrais tu|can you|could you|please) )/, '')
    .replace(/ (?:s il te plait|svp|please)$/, '');
  if (/^(?:mes |les |nos |my |our )?(?:autocollants|stickers)$/.test(input)) return { use: 'sticker' };
  const request = /^(ajoute|ajouter|colle|coller|place|pose|poser|mets|mettre|choisis|utilise|utiliser|add|put|stick|use|choose) (.+)$/.exec(input);
  if (!request) return null;
  let target = request[2].replace(/ (?:sur|a|dans|on|to) (?:mon|ma|notre|le|la|l|cette|ce|my|our|the|this) (?:dessin|image|affiche|photo|drawing|picture|poster)$/, '');
  if (/\b(?:et puis|et dessine|and draw|liste|list|courses|panier|calendar|calendrier)\b/.test(target)) return null;
  const suffix = / (?:en|comme|as)(?: un| une| le| la| a| an| the)? (fond|arriere plan|background|autocollant|sticker)$/.exec(target);
  const stated = suffix ? target.slice(0, suffix.index) : target;
  target = stated.replace(articles, '');
  const use = suffix ? (background.test(suffix[1]) ? 'background' : 'sticker')
    : sticker.test(target) ? 'sticker' : background.test(target) ? 'background' : null;
  if (!use || !target || target.length > 140) return null;
  const role = use === 'sticker' ? sticker : background;
  const short = target.replace(role, '');
  if (!short && !suffix) return { use };
  // An explicit alias like “logo du club” takes precedence over stripping
  // “logo” from “logo Boréal”. Never use substring ranking for a placement.
  const terms = suffix && stated !== target ? [stated, target] : [target];
  if (short && short !== target && !/^(?:du|de|des|of|for) /.test(short)) terms.push(short);
  return { use, terms };
}

const replies = {
  fr: {
    sticker: 'Je t’ouvre les autocollants. Si tu n’as pas de dessin, choisis un fond.',
    background: 'Je t’ouvre les fonds partagés.',
    choose: 'Plusieurs visuels portent ce nom. Touche celui que tu veux.',
    missing: 'Je n’ai pas ce visuel ici. Tu peux en choisir un autre.',
    offline: 'Je ne peux pas vérifier les visuels partagés pour le moment.'
  },
  en: {
    sticker: 'Opening stickers. If you have no drawing yet, choose a background.',
    background: 'Opening shared backgrounds.',
    choose: 'Several pictures have that name. Tap the one you want.',
    missing: 'That picture is unavailable here. You can choose another one.',
    offline: 'I can’t check the shared pictures right now.'
  }
};

function prepare(text, send, library) {
  const intent = command(text);
  if (!intent) return null;
  // This runs only after the existing child safety checks. Neither the
  // transcript nor a model receives catalog entries or replayable image URLs.
  return async language => {
    const lang = language === 'en' ? 'en' : 'fr';
    const { use, terms } = intent;
    let outcome = use, choices;
    if (terms) {
      const service = library || require('../../src/services/images/familyVisuals');
      try {
        for (const term of terms) {
          const hits = await service.resolve(use, term);
          if (hits.length) {
            choices = hits.map(({ id, version }) => ({ id, version }));
            break;
          }
        }
        if (!choices) outcome = 'missing';
        else if (choices.length > 1) outcome = 'choose';
      } catch { outcome = 'offline'; }
    }
    if (outcome !== 'offline') send({ use, language: lang, ...(choices && { choices }) });
    const authority = 'agentx/family-visuals';
    return {
      text: replies[lang][outcome],
      metadata: { routingSource: authority },
      continuity: { status: 'not-required', source: authority },
      tools: { authority, status: 'observed', receipts: [] }
    };
  };
}

module.exports = { command, prepare };
