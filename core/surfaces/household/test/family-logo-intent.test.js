'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { candidate, resolve } = require('../family-logo-intent');

function sticker(name, ...aliases) {
  return { id: randomUUID(), version: 3, uses: ['sticker'], name, aliases };
}
function catalog(...items) {
  return { list: async use => { assert.equal(use, 'sticker'); return items; } };
}
const north = sticker('Éclairs du Nord', 'Éclairs', 'Éclair du Nord', 'Les Éclairs');
const south = sticker('Vents du Sud', 'Vents');
const pine = sticker('Grand Pin', 'GP');
const moon = sticker('La Grande Lune', 'Lune');
const service = catalog(north, south, pine, moon);
const layer = ({ id, version }, role) => ({ id, version, role });
const rink = { layout: 'rink', items: [layer(north, 'team'), layer(south, 'team'), layer(pine, 'board'), layer(moon, 'board')] };
const frame = { layout: 'frame', items: [layer(pine, 'badge'), layer(moon, 'badge')] };

test('draw a matchup, keeping the original subject and only opaque, role-specific references', async () => {
  for (const [text, sceneText] of [
    ['Dessine une patinoire Eclairs vs Vents, avec Grand Pin et La Grande Lune sur les bandes.', 'Dessine une patinoire'],
    ['Nestor, dessine une patinoire Éclairs vs. Vents avec GP et Lune sur les bandes.', 'dessine une patinoire'],
    ['Dessine une patinoire de hockey de l’Éclair du Nord contre les Vents du Sud avec les logos GP et Lune sur les bandes', 'Dessine une patinoire de hockey'],
    ['Dessine une patinoire éclairée avec les logos des Éclairs et des Vents sur la glace et ceux de Grand Pin et La Grande Lune sur les bandes', 'Dessine une patinoire éclairée'],
    ['Dessine une patinoire avec les Éclairs contre les Vents et les logos GP et Lune sur les bandes', 'Dessine une patinoire'],
    ['Draw an ice rink with Eclairs vs Vents, with Grand Pin and La Grande Lune on the boards', 'Draw an ice rink'],
    ['Draw a rink with the Eclairs and Vents logos on the ice and sponsor logos GP and Lune on the boards', 'Draw a rink']
  ]) {
    assert.equal(candidate(text), 'draw');
    assert.deepEqual(await resolve(text, service), { action: 'draw', sceneText, plan: rink }, text);
  }
});

test('place on the current drawing without asking for a new one', async () => {
  for (const text of [
    'Ajoute les logos des Éclairs et des Vents sur la glace et Grand Pin et La Grande Lune sur les bandes',
    'Place the logos of the Eclairs and the Vents on the ice, and GP and Lune on the boards'
  ]) {
    assert.equal(candidate(text), 'place');
    assert.deepEqual(await resolve(text, service), { action: 'place', sceneText: '', plan: rink });
  }
  assert.deepEqual((await resolve('Mets les logos GP et Lune sur les bandes', service)).plan, { layout: 'rink', items: rink.items.slice(2) });
  assert.deepEqual((await resolve('Dessine une patinoire Éclairs contre Vents', service)).plan, { layout: 'rink', items: rink.items.slice(0, 2) });
});

test('general compositions keep descriptive scene details, punctuation and accents', async () => {
  for (const [text, sceneText] of [
    ['Dessine un château avec les logos Grand Pin et La Grande Lune', 'Dessine un château'],
    ['Peux-tu me dessiner un château avec un pont-levis, avec les logos GP et Lune ?', 'Peux-tu me dessiner un château avec un pont-levis'],
    ['Draw a boat against a sunset with the Grand Pin and Lune logos.', 'Draw a boat against a sunset']
  ]) assert.deepEqual(await resolve(text, service), { action: 'draw', sceneText, plan: frame });
  for (const text of ['Colle les autocollants GP et Lune sur mon dessin', 'Ajoute le logo Grand Pin et le logo Lune', 'Nestor, place GP and Lune as stickers, please']) {
    assert.deepEqual(await resolve(text, service), { action: 'place', sceneText: '', plan: frame });
  }
});

test('use whole labels and the longest exact name, even if it contains a conjunction', async () => {
  const combined = sticker('Sel et Poivre', 'Sel et poivre');
  const library = catalog(combined, sticker('Sel'), sticker('Poivre'), moon);
  const result = await resolve('Ajoute les logos Sel et Poivre et Lune', library);
  assert.deepEqual(result.plan.items, [layer(combined, 'badge'), layer(moon, 'badge')]);
  assert.deepEqual(await resolve('Ajoute les logos Sel et Poiv et Lune', library), { error: 'missing' });
});

test('reject the whole composition on a collision, unavailable share, unknown name or failed read', async () => {
  const text = 'Dessine un château avec les logos Grand Pin et Lune';
  assert.deepEqual(await resolve(text, catalog(pine, moon, sticker('Soleil', 'LÛNE'))), { error: 'ambiguous' });
  assert.deepEqual(await resolve(text, catalog(pine, { ...moon, uses: ['background'] })), { error: 'missing' });
  assert.deepEqual(await resolve(text, catalog(pine)), { error: 'missing' });
  assert.deepEqual(await resolve(text, { list() { throw Error('private'); } }), { error: 'unavailable' });
});

test('limits apply to each role before any plan is returned', async () => {
  const stickers = Array.from({ length: 9 }, (_, i) => sticker('Badge' + i));
  const names = n => stickers.slice(0, n).map(item => item.name).join(', ');
  const library = catalog(...stickers);
  assert.equal((await resolve('Place les logos ' + names(8), library)).plan.items.length, 8);
  for (const rest of [names(9), names(3) + ' sur la glace', names(5) + ' sur les bandes']) {
    assert.deepEqual(await resolve('Place les logos ' + rest, library), { error: 'limit' });
  }
});

test('manual commands, ordinary subjects, compound actions and photo requests never look up shares', async () => {
  let reads = 0;
  for (const text of ['Colle le logo du club', 'Ajoute le logo Grand Pin sur mon dessin', 'Mets Lune en fond',
    'Dessine un logo', 'Dessine une patinoire avec une lumière sur la glace', 'Dessine un ours contre un arbre',
    'Draw a rink with a goalie against the boards',
    'Ajoute les logos GP et Lune à la liste', 'Ne mets pas les logos GP et Lune', 'Do not add the logos GP and Lune',
    'Dessine une tour sans les logos GP et Lune', 'Ajoute les logos GP et Lune sur la photo',
    'Draw a lake with the logos GP and Lune and open my calendar', 'Draw a raft with the logos GP and Lune\nshow me',
    null, 7, 'Dessine un château avec les logos GP et Lune' + 'x'.repeat(241)]) {
    assert.equal(candidate(text), null, String(text));
    assert.equal(await resolve(text, { list() { reads++; return []; } }), null);
  }
  assert.equal(reads, 0);
});
