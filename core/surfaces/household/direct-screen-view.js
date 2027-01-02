'use strict';

const { resolveView } = require('./family-display-tool');

// Only a complete navigation command can consume the turn. Never derive a
// destination from a URL, a quoted phrase, arbitrary context or a prior turn.
const fold = text => String(text || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[’'_,–-]/g, ' ').replace(/\s+/g, ' ').trim();
const OPEN = /^(?:nestor )?(?:dans agent ?x |in agent ?x )?(?:ouvre|montre|affiche|(?:peux|pourrais) tu (?:me )?(?:ouvrir|montrer|afficher)|open|show|display)(?: moi| me)? /;
const TOUR = /^(?:nestor )?(?:fais (?:moi|nous) visiter|je veux que tu (?:me|nous) fasses visiter|(?:(?:peux|pourrais) tu|(?:est ce que )?tu (?:peux|pourrais)) (?:me|nous) faire visiter|guide moi dans|fais (?:moi|nous) (?:une |la )?visite (?:guidee )?(?:de|du)|give me a tour of) /;
const tours = new Map([
  ['ecosystem', 'ecosystem play=overview,services,network,memory,summary'],
  ['ecosysteme', 'ecosystem play=overview,services,network,memory,summary'],
  ['diskx', 'diskx play=overview,duplicates,pairs,summary'],
  ['disk x', 'diskx play=overview,duplicates,pairs,summary'],
  ['iss tracker', 'iss'], ['iss', 'iss'], ['station spatiale internationale', 'iss']
]);
const PAGE = /^(?:(?:la |the )?(?:page|vue|view) )(?:du |(?:de |of )?(?:l |la |le |the )?)/;
const OPTIONS = /(?: (?:dans agent ?x|in agent ?x|dans (?:le volet de )?(?:cette|la) conversation(?: agent ?x)?|a cote de ta reponse|sans (?:faire de recherche|navigateur externe)|s il te plait|svp|stp|please))+$/;
const QUESTION = / (?:et|puis|and|then) (?=(?:explique|dis moi|explain|tell me) .)/;
const ALIASES = new Map([
  ['ecosystem', 'ecosystem'], ['ecosysteme', 'ecosystem'], ['pipeline', 'pipeline'],
  ['iss', 'iss'], ['station spatiale', 'iss'], ['station spatiale internationale', 'iss'], ['international space station', 'iss']
]);

// A refusal is a constraint on the turn, including proposed model pages.
function declinesPage(text) {
  return /\b(?:sans (?:ecran|affichage|visuel|ouvrir|afficher|montrer)|(?:voix|audio) (?:seulement|uniquement)|(?:seulement|uniquement) (?:a la voix|en audio)|(?:ouvre|affiche|montre) (?:pas|rien|aucune?)|(?:pas|plus) d (?:ecran|affichage)|(?:voice|audio) only|no (?:screen|display|visuals?)|(?:don t|do not) (?:open|show|display))\b/.test(fold(text));
}

function navigationCommand(text) {
  if (/[«»"“”`\n]/.test(text)) return null;
  const command = fold(text).replace(/[.!?]+$/, '').trim();
  const tour = command.match(TOUR);
  const prefix = tour || command.match(OPEN);
  if (!prefix) return null;
  const rest = command.slice(prefix[0].length);
  const split = rest.search(QUESTION);
  if (tour && split >= 0) return null; // Leave additional constraints with the full request.
  const target = (split < 0 ? rest : rest.slice(0, split)).replace(OPTIONS, '');
  const explicit = PAGE.test(target);
  const name = target.replace(explicit ? PAGE : /^(?:l |la |le |the )/, '');
  return { name, explicit, tour: !!tour, standalone: !tour && split < 0 };
}

function directScreenView(text, catalog, { voice = false, family = false } = {}) {
  const command = catalog?.PAGES && navigationCommand(text);
  if (!command) return null;
  const { name, explicit, standalone } = command;
  if (command.tour && family) return null;
  if (command.tour && (tours.has(name) || !explicit)) {
    const body = tours.get(name);
    if (!body) return null;
    const view = resolveView(catalog, body, { frameOnly: true });
    return view && !catalog.PAGES[view.id]?.conversation ? { ...view, standalone: view.id === 'ecosystem', tour: true } : null;
  }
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
  if (!view) return standalone ? { id, target: null, standalone: true, unavailable: true } : null;
  return { ...view, standalone, ...(command.tour && { tour: true }) };
}

// After Core has selected a view, isolate only an explanation that names
// its own subject. A reference to "the next pass" or "blocked tasks" would
// lose context. Keep the grammar independent of the live catalogue so a
// dispatched request can still be verified after a restart.
const SUBJECT = {
  iss: /\b(?:astronautes?|astronauts?|cosmonautes?|iss|station spatiale|international space station)\b/,
  pipeline: /\bpipeline\b/,
  ecosystem: /\becosysteme?\b/
};
function pageExplanation(text) {
  const command = navigationCommand(text);
  if (!command || command.tour || command.standalone) return null;
  const subject = SUBJECT[ALIASES.get(command.name)];
  if (!subject) return null;
  const parts = /^(.*?)\s+(?:et|puis|and|then)\s+((?:explique(?:-moi)?|explain)\s+[^.!?;\n]+[.!?]?)$/iu.exec(text);
  if (!parts || navigationCommand(parts[1])?.name !== command.name) return null;
  const question = fold(parts[2]);
  if (!subject.test(question)) return null;
  if (/\b(?:il|ils|elle|elles|cette|ceci|cela|ca|sa|ses|son|leur|leurs|y|page|ecran|vue|it|its|this|that|there|they|their|then|puis|ensuite|et|and|ouvre|affiche|montre|open|show)\b/.test(question)) return null;
  return parts[2];
}

module.exports = { directScreenView, pageExplanation, declinesPage };
