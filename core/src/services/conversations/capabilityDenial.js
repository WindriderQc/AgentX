'use strict';

// Advisory only, after the reply. Recognize first-person ability denials in
// the assistant's prose. Never classify the user's phrasing as a command.
const fold = text => String(text || '').slice(0, 4096).normalize('NFKD')
  .replace(/\p{M}/gu, '').replace(/[‘’]/g, "'").toLowerCase();
const preface = /^(?:je suis desolee?|desolee?|malheureusement|sorry|unfortunately|i'm sorry)[ ,]+/;
const ability = /^(?:je (?:ne )?peux (?:pas|plus)|je suis (?:incapable|dans l'impossibilite)|i (?:cannot|can'?t|am unable)|i'm unable)\b/;
const access = /^(?:(?:je n'ai|j'ai) (?:pas|aucune?) (?:la |cette |de |d'|l')?|i (?:do not have|don't have|have no|lack) (?:the |a )?)(?:capacite|possibilite|moyen|outil|acces|fonctionnalite|ability|access|capability|tool|way)\b/;
// Permission checks, outages and uncertainty about an outcome are valid
// limitations, even when the relevant tool is installed.
const limitation = /\b(?:permissions?|authorization|authorisation|autorisation|autorisee?|droit|consentement|consent|securite|safety|privacy|confidentialite|telecharger|upload|download|panne|indisponible|erreur|connexion|offline|outage|temporarily|temporairement|confirmer|confirm|garantir|guarantee|certifier)\b/;

function deniedSubject(reply) {
  const prose = fold(reply).replace(/```[^]*?(?:```|$)/g, '').replace(/«[^»]*»|“[^”]*”|"[^"]*"/g, '');
  for (const sentence of prose.split(/[.!?\n]+/)) {
    const claim = sentence.trim().replace(preface, '');
    if ((ability.test(claim) || access.test(claim)) && !limitation.test(claim)) return claim;
  }
  return '';
}

// Topic words, never executable phrases. Every new tool contributes its own
// identifier and domain words automatically. Drop generic operations such as
// "get", "search" or "read" which otherwise match many unrelated tools.
const generic = new Set(('get read search list create write open request control add personal family check home assistant work source '
  + 'update complete present find count status play remember propose details names consult draft').split(' '));
const vocabulary = {
  youtube: 'video tutoriel tutorial', sound: 'bruit sonore clip enregistrement',
  timer: 'minuterie minuteur', calendar: 'agenda calendrier appointment',
  task: 'tache', memory: 'memoire souvenir', mail: 'courriel gmail', shopping: 'epicerie achat grocery',
  web: 'internet', file: 'fichier', model: 'modele llm', plant: 'plante', device: 'appareil',
  network: 'reseau', storage: 'stockage', plug: 'prise',
  idea: 'idee', briefing: 'sommaire', team: 'equipe',
  photo: 'photographie', history: 'historique', queue: 'attente',
  screen: 'ecran', view: 'vue', health: 'sante'
};
const topics = {
  source_read: 'meteo weather forecast prevision', home_assistant: 'lumiere ampoule interrupteur light switch',
  iss_passes: 'iss spatiale',
  get_sound: 'sons entendre', personal_calendar: 'rendez-vous'
};

function words(text) {
  return new Set(text.split(/[^a-z0-9_-]+/).filter(Boolean));
}

function score(name, terms) {
  if (terms.has(name)) return 100;
  const matches = word => terms.has(word) || terms.has(word + 's');
  let value = 0;
  for (const part of name.split('_')) {
    if (generic.has(part)) continue;
    const root = part.endsWith('s') && part.length > 3 ? part.slice(0, -1) : part;
    const synonyms = vocabulary[root]?.split(' ') || [];
    if (matches(root) || synonyms.some(matches)) value++;
  }
  if (topics[name]?.split(' ').some(matches)) value += 2;
  return value;
}

function candidates(names, claim, question, playback) {
  const denied = words(claim), requested = words(fold(question));
  if (['pause', 'volume', 'sourdine', 'mute'].some(word => denied.has(word))) {
    return playback && names.includes('control_presentation') ? ['control_presentation'] : [];
  }
  if (denied.has('fullscreen') || denied.has('plein') && denied.has('ecran')) {
    return names.includes('control_presentation') ? ['control_presentation'] : [];
  }
  const referential = /\b(?:capacite|outil|fonctionnalite|possibilite|acces|ability|capability|tool|access|cela|ca|that|it)\b/.test(claim);
  let best = 0, matches = [];
  for (const name of new Set(names)) {
    const direct = score(name, denied);
    const value = direct * 10 + score(name, requested);
    if (!direct && !referential) continue;
    if (!value || value < best) continue;
    if (value > best) matches = [];
    best = value;
    matches.push(name);
  }
  return matches.sort().slice(0, 4);
}

module.exports = { deniedSubject, candidates };
