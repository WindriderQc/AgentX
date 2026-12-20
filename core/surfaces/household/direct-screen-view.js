'use strict';

const { resolveView } = require('./family-display-tool');

// Only a complete navigation command can consume the turn. Never derive a
// destination from a URL, a quoted phrase, arbitrary context or a prior turn.
const fold = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[’'_,–-]/g, ' ').replace(/\s+/g, ' ').trim();
const OPEN = /^(?:nestor )?(?:dans agent ?x |in agent ?x )?(?:ouvre|montre|affiche|(?:peux|pourrais) tu (?:me )?(?:ouvrir|montrer|afficher)|open|show|display)(?: moi| me)? /;
const PAGE = /^(?:(?:la |the )?(?:page|vue|view) )(?:du |(?:de |of )?(?:l |la |le |the )?)/;
const OPTIONS = /(?: (?:dans agent ?x|in agent ?x|dans (?:le volet de )?(?:cette|la) conversation(?: agent ?x)?|a cote de ta reponse|sans (?:faire de recherche|navigateur externe)|s il te plait|svp|stp|please))+$/;
const QUESTION = / (?:et|puis|and|then) (?=(?:explique|dis moi|explain|tell me) .)/;
const ALIASES = new Map([
  ['ecosystem', 'ecosystem'], ['ecosysteme', 'ecosystem'], ['pipeline', 'pipeline'],
  ['iss', 'iss'], ['station spatiale', 'iss'], ['station spatiale internationale', 'iss'], ['international space station', 'iss']
]);

function directScreenView(text, catalog, { voice = false, family = false } = {}) {
  if (!catalog?.PAGES || /[«»"“”`\n]/.test(text)) return null;
  const command = fold(text).replace(/[.!?]+$/, '').trim();
  const prefix = command.match(OPEN);
  if (!prefix) return null;
  const rest = command.slice(prefix[0].length);
  const split = rest.search(QUESTION);
  const target = (split < 0 ? rest : rest.slice(0, split)).replace(OPTIONS, '');
  const explicit = PAGE.test(target);
  const name = target.replace(explicit ? PAGE : /^(?:l |la |le |the )/, '');
  let id = ALIASES.get(name);
  // A common voice transcription. Never rewrite the user's text or route
  // a mention of a person, a status query or a typed name through this alias.
  if (voice && explicit && /^people ?in$/.test(name)) id = 'pipeline';
  if (!id && !family && explicit) {
    // Exact, unique names for embedded Core pages only. Leave handoffs,
    // device controls and specialised selectors with their own handlers.
    const matches = catalog.entries?.filter(row => row.mode === 'frame' && !row.conversation
      && row.href.startsWith('/') && !/^(?:home-assistant-|kids-tasks$|experiment-review$)/.test(row.id)
      && (name === fold(row.id) || name === fold(row.label)));
    if (matches?.length === 1) id = matches[0].id;
  }
  if (!id) return null;
  const view = !(family && id === 'pipeline') && !catalog.PAGES[id]?.conversation
    && resolveView(catalog, id, { frameOnly: true });
  if (!view) return split < 0 ? { id, target: null, standalone: true, unavailable: true } : null;
  return { ...view, standalone: split < 0 };
}

module.exports = { directScreenView };
