'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const display = globalThis.AgentXImageWorkshopDisplay;
  const fr = document.querySelector('.image-guide').lang === 'fr';
  const t = (en, french) => fr ? french : en;
  const mp = pixels => `${new Intl.NumberFormat(fr ? 'fr-CA' : 'en-US', { maximumFractionDigits: 2 }).format(pixels / 1e6)} MP`;
  function node(tag, text) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    return el;
  }
  function recipeCard(recipe, view) {
    const card = node('article'); card.append(node('h3', recipe.label));
    if (recipe.description) card.append(node('p', recipe.description));
    const list = node('dl');
    const workers = display.eligible(view, recipe.id);
    const rows = [[t('Eligible workers', 'Machines admissibles'), workers.length ? workers.map(display.hardware).join(' → ')
      : Array.isArray(view.workers) ? t('None configured', 'Aucune machine configurée') : t('Unavailable', 'Indisponible')],
    [t('Use', 'Usage'), recipe.id === view.creationProfile
      ? t('Default for new images without references at supported sizes.', 'Par défaut pour les nouvelles images sans référence aux formats compatibles.') : null],
    [t('Steps', 'Étapes'), recipe.steps], [t('Maximum area', 'Surface maximale'), recipe.maxPixels && mp(recipe.maxPixels)],
    [t('Supported sizes', 'Formats pris en charge'), recipe.qualifiedSizes?.map(s => `${s.width} × ${s.height}`).join(', ')],
    [t('File label', 'Type déclaré du fichier'), recipe.fileType], [t('Loader', 'Chargement'), recipe.loaderType],
    [t('Precision', 'Précision'), !recipe.fileType && !recipe.loaderType ? recipe.precision : null],
    [t('Generator', 'Générateur'), recipe.diffusion], [t('Text encoder', 'Encodeur de texte'), recipe.encoder],
    [t('Caption encoder', 'Encodeur de légende'), recipe.captioner], [t('Decoder', 'Décodeur'), recipe.vae], ['Licence', recipe.license],
    [t('With a reference', 'Avec référence'), recipe.creationOnly
      ? t('Choose an editing recipe.', 'Choisissez une recette de retouche.') : recipe.editingFraming === 'first-reference'
      ? t('Image 1 sets framing. The selected size sets target area.', 'Le cadrage suit l’image 1. La taille choisie fixe la surface visée.')
      : t('Uses the requested format.', 'Utilise le format demandé.')]];
    for (const [label, value] of rows) {
      if (value === undefined || value === null || value === '') continue;
      const row = node('div'); row.append(node('dt', label), node('dd', String(value))); list.append(row);
    }
    card.append(list); return card;
  }
  async function load() {
    const status = $('guide-recipes-status');
    try {
      const r = await fetch('/api/images/workshop'); const view = await r.json();
      if (!r.ok || !view.ok) throw new Error();
      $('guide-recipes').replaceChildren(...view.profiles.map(recipe => recipeCard(recipe, view)));
      status.textContent = view.profiles.length
        ? t(`Up to ${view.maxReferences} references per request.`, `Jusqu’à ${view.maxReferences} références par demande.`)
        : t('No recipe configured.', 'Aucune recette configurée.');
    } catch { status.textContent = t('Recipes are unavailable right now.', 'Les recettes sont momentanément indisponibles.'); }
  }
  load();
})();
