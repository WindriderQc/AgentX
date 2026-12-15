/* Nearby everyday destinations; the shared product navigation remains the catalogue. */
(function () {
  'use strict';
  const personal = [['/dad', 'Nestor'], ['/llmx', 'Forge 3D'], ['/dad/day', 'My day'], ['/dad/memories', 'Memories'], ['/atlas/', 'Life Atlas'], ['/dad/history', 'Archives à revoir'], ['/dad/documents', 'Documents à partager'], ['/dad/people', 'Personnes'], ['/dad/family', 'Family tracking'], ['/dad/family/plants', 'Plants']];
  const familyForgeHref = '/llmx?profile=family';
  // A third entry is the destination's mark, shown on both sides of its name.
  const family = [['/panel', 'Nestor Family'], [familyForgeHref, 'Forge 3D'], ['/kids', 'Kids'], ['/lecture', 'Reading'], ['/kids/sounds', 'Sounds', '🔊'], ['/kids/plants', 'Ma jungle', '🌿'], ['/panel/shopping', 'Shopping list']];
  function mount(app, path) {
    const parent = path.startsWith('/dad');
    const destinations = parent ? personal : family;
    const nav = document.createElement('nav'); nav.className = 'household-wayfinding';
    nav.setAttribute('aria-label', parent ? 'Personal space' : 'Family space');
    const dayLabels = { 'My day': 'Ma journée', Memories: 'Souvenirs', 'Family tracking': 'Famille', Plants: 'Plantes' };
    if (path === '/dad/day') nav.setAttribute('aria-label', 'Mon espace personnel');
    for (const [href, label, mark] of destinations) {
      const link = document.createElement('a'); link.href = href; link.textContent = path === '/dad/day' ? dayLabels[label] || label : label;
      if (mark) {
        const side = () => Object.assign(document.createElement('span'), { textContent: mark, ariaHidden: 'true', className: 'household-wayfinding-mark' });
        link.prepend(side()); link.append(side());
      }
      if (path === href) link.setAttribute('aria-current', 'page');
      nav.append(link);
    }
    app.prepend(nav);
  }
  window.HouseholdNavigation = { mount, familyForgeHref };
})();
