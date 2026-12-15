'use strict';

const { buildProductNavigation } = require('../../../shared/productNavigation');
const { screenDestinations } = require('../../../shared/screenDestinations');

// Some screen views are summaries, and the voice consoles need device access.
const standalone = new Set(['pipeline', 'profiler', 'cluster-schedule', 'ecosystem', 'diskx', 'voice-devices', 'voice-personas']);

// These are sections of existing consoles. New registered services and runtime
// launchers appear automatically in the directory below.
const shortcuts = [
  ['agent-ops', '#agents', 'Agents, personnalités et outils'],
  ['nerve-center', '#sectionCluster', 'Modèles épinglés par hôte'],
  ['nerve-center', '#sectionRouting', 'Routage des modèles'],
  ['nerve-center', '?setting=HOUSEHOLD_FAMILY_TOOLS#sectionConfig', 'Autorisations des outils de Famille', 'Liste définie dans la configuration de l’instance. Consultation en lecture seule.'],
  ['nerve-center', '#sectionConfig', 'Configuration des services', 'Consulter les options d’environnement définies au déploiement.']
];

function playgroundConfiguration(options = {}) {
  const navigation = buildProductNavigation(options);
  const screens = screenDestinations(options);
  const screenById = new Map(screens.map(row => [row.id, row]));
  const registered = new Map();
  function entry(row) {
    const screen = screenById.get(row.id);
    const embedded = options.agentxProfile !== 'demo' && screen?.mode === 'frame' && !standalone.has(row.id);
    return { ...row, embedded };
  }
  const groups = navigation.navItems.map(group => ({
    label: group.label,
    entries: group.children.filter(row => row.href && row.id !== 'playground' && (!row.href.startsWith('/api/') || row.external))
      .map(row => { const item = entry(row); registered.set(item.id, item); return item; })
  })).filter(group => group.entries.length);

  function allowed(href) {
    if (typeof options.navAllowedRoute !== 'function') return true;
    if (!href.startsWith('/')) return false;
    const url = new URL(href, 'http://agentx.invalid');
    return options.navAllowedRoute(url.pathname, Object.fromEntries(url.searchParams));
  }
  const featured = shortcuts.flatMap(([id, suffix, label, description]) => {
    const item = registered.get(id);
    return item && allowed(item.href + suffix) ? [{ ...item, label, description, href: item.href + suffix }] : [];
  });
  if (registered.has('dad-family')) featured.unshift({
    id: 'family-conversation-tools', action: 'family-tools', label: 'Outils de la conversation Famille',
    description: 'Choisir les outils que Nestor peut utiliser dans les prochains échanges de Famille.'
  });
  const contextual = screens.filter(row => !['home', 'playground'].includes(row.id) && !registered.has(row.id))
    .filter(row => allowed(row.href)).map(entry);
  if (featured.length) groups.unshift({ label: 'Réglages de l’instance', entries: featured });
  if (contextual.length) groups.push({ label: 'Autres destinations', entries: contextual });
  return groups;
}

module.exports = { playgroundConfiguration };
