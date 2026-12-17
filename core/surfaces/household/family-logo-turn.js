'use strict';

// Only the current browser turn carries placement data. The model qualifies
// the scene, never the choice of stickers or the coordinates of a layer.
const intent = require('./family-logo-intent');
const replies = {
  fr: {
    ambiguous: 'Plusieurs autocollants ont le même nom. Utilise un surnom plus précis pour chacun.',
    missing: 'Je ne trouve pas tous ces logos. Vérifie leurs noms dans Autocollants et fonds.',
    limit: 'Essaie avec deux équipes, quatre logos sur les bandes ou huit autocollants autour du dessin.',
    unavailable: 'Je ne peux pas vérifier les logos partagés pour le moment.',
    unsupported: 'Je ne peux pas préparer ce montage ici. Essaie une demande de dessin plus courte.',
    place: 'Je peux placer ces logos sur le dessin affiché. Tu pourras les déplacer avant de télécharger ton collage.'
  },
  en: {
    ambiguous: 'Several stickers have that name. Try a different nickname for each one.',
    missing: 'I couldn’t find all those logos. Check their names under Stickers & backgrounds.',
    limit: 'Try two teams, four logos on the boards or eight stickers around the drawing.',
    unavailable: 'I can’t check the shared logos right now.',
    unsupported: 'I can’t prepare this collage here. Try a shorter drawing request.',
    place: 'I can place those logos on the drawing on screen. You can move them before downloading your collage.'
  }
};

function answer(outcome, language) {
  const authority = 'agentx/family-visuals';
  return {
    text: replies[language === 'en' ? 'en' : 'fr'][outcome],
    metadata: { routingSource: authority },
    continuity: { status: 'not-required', source: authority },
    tools: { status: 'observed', authority, receipts: [] }
  };
}

function prepare(text, send, entry) {
  const action = intent.candidate(text);
  if (!action) return require('./family-visual-intent').prepare(text, send);
  if (action === 'draw') {
    entry.logoRequest = true;
    return null;
  }
  return async language => {
    const result = await intent.resolve(text);
    if (result.plan && !entry.abort?.signal.aborted) send({ use: 'sticker', language, plan: result.plan });
    return answer(result.error || 'place', language);
  };
}

// Evaluate after the ordinary child boundary. Resolve before admission so an
// ambiguous or withdrawn name cannot consume a render or select a substitute.
async function drawing(entry, text, eligible, blocked) {
  if (!entry.logoRequest || blocked) return null;
  const result = eligible ? await intent.resolve(text) : { error: 'unsupported' };
  if (result.error) {
    entry.visualPlacement = true;
    return language => answer(result.error, language);
  }
  entry.logoDrawing = result;
  return null;
}

function composeBrief(description, layout) {
  if (layout === 'rink') return description.replace(/\.$/, '') + ', seen from the stands looking straight across the rink at centre ice. '
    + 'Broadside, symmetric, level view. Bright stadium lights, glass and colourful spectators above. '
    + 'Across the middle runs one long uninterrupted row of clean tall blank white rink boards, a thin blue rail along the top '
    + 'and a yellow kickplate along the bottom. The white panels fill one sixth of the image height. '
    + 'The lower half is open, luminous ice, with a fine red centre line and subtle blue shadows. '
    + 'Leave both halves of the ice and the entire boards clear. No writing, numbers, signage, ads or emblems anywhere.';
  if (layout === 'frame') return description + ' Keep the main subject near the centre. Leave uncluttered space near the edges. No text or emblems.';
  return description;
}

module.exports = { prepare, drawing, composeBrief };
