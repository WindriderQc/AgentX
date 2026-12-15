'use strict';

// Show one published family plant card in a Famille reply (#1707). The model
// names the plant in words; Core picks it among the published cards, exactly or
// not at all, and builds the card from the child projection. The model never
// supplies a plant id, a photo address or a fact.

const TOOL = {
  name: 'family_plant_show',
  description: 'Show the card of one family plant when the child asks about a plant of the house: its picture, mood and do-not-eat warning appear on screen. Give the plant\'s nickname or species as the child said it. If the result is ambiguous or not found, ask which plant or say there is no card for it. Talk about the plant only from the returned card.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['plant'],
    properties: { plant: { type: 'string', minLength: 1, maxLength: 120 } } }
};

const MOODS = Object.freeze({
  fr: { thirsty: 'a soif aujourd’hui', needs_care: 'a besoin d’un soin aujourd’hui', waiting: 'papa vérifie', happy: 'va bien' },
  en: { thirsty: 'is thirsty today', needs_care: 'needs care today', waiting: 'Dad is checking', happy: 'is doing well' }
});

const fold = value => String(value || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const contains = (haystack, needle) => Boolean(needle) && ` ${haystack} `.includes(` ${needle} `);

/**
 * The one published plant the words name: an exact nickname first, then a
 * nickname inside the words, then a species. Several matches at the best level
 * mean ambiguous; the caller asks instead of guessing.
 */
function selectPlant(plants, words) {
  const text = fold(words);
  if (!text) return { outcome: 'not_found', plant: null };
  const levels = [
    plant => fold(plant.nickname) === text,
    plant => contains(text, fold(plant.nickname)) || contains(fold(plant.nickname), text),
    // A species, or its first word as a child says it ("le pothos" for Pothos doré).
    plant => [fold(plant.commonName), fold(plant.latinName)].filter(Boolean).some(name => contains(text, name) || contains(name, text)
      || (name.split(' ')[0].length >= 4 && contains(text, name.split(' ')[0])))
  ];
  for (const level of levels) {
    const found = plants.filter(level);
    if (found.length === 1) return { outcome: 'shown', plant: found[0] };
    if (found.length > 1) return { outcome: 'ambiguous', plant: null, choices: found.slice(0, 6).map(plant => plant.nickname) };
  }
  return { outcome: 'not_found', plant: null };
}

/** The display block for one child-projection card. */
function plantBlock(plant, language = 'fr') {
  const english = language === 'en', moods = english ? MOODS.en : MOODS.fr;
  const url = plant.photos?.[0]?.url || plant.illustration?.url || '';
  const body = [plant.commonName, moods[plant.mood] && `${plant.nickname} ${moods[plant.mood]}`,
    plant.doNotEat && (english ? 'Never eat its leaves' : 'On ne mange pas ses feuilles')].filter(Boolean).join(' · ');
  return { id: 'plant-card', key: 'family-plant-card', kind: 'image', source: 'family-plant', status: url ? 'found' : 'missing',
    title: plant.nickname, body: body || plant.nickname,
    ...(url && { image: { url, sourceLabel: plant.photos?.[0] ? 'Ma jungle' : 'Ma jungle · illustration' } }) };
}

async function callTool(args, binding) {
  if (!binding?.plants) return { isError: true, structuredContent: { outcome: 'unavailable' } };
  try {
    const { plants = [] } = await binding.plants.list({ view: 'child' });
    const selected = selectPlant(plants, args.plant);
    if (!selected.plant) return { structuredContent: { outcome: selected.outcome, ...(selected.choices && { choices: selected.choices }) } };
    const plant = selected.plant;
    binding.onDisplay(plantBlock(plant, binding.language));
    return { structuredContent: { outcome: 'shown', plant: { id: plant.id, nickname: plant.nickname, commonName: plant.commonName,
      room: plant.room, mood: plant.mood, doNotEat: plant.doNotEat, needs: plant.needs, funFact: plant.funFact } } };
  } catch (error) {
    if (binding.signal?.aborted) throw error;
    return { isError: true, structuredContent: { outcome: 'unavailable' } };
  }
}

module.exports = { TOOL, callTool, plantBlock, selectPlant };
