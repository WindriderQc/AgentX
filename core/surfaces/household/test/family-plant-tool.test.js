'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { selectPlant, plantBlock, callTool, TOOL } = require('../family-plant-tool');
const { familyToolset, FAMILY_ELIGIBLE_TOOLS } = require('../family-tools');

const gerard = { id: '0123456789abcdef01234567', nickname: 'Gérard', commonName: 'Pothos doré', latinName: 'Epipremnum aureum', room: 'Salon',
  mood: 'thirsty', doNotEat: true, needs: { water: 'Quand c’est sec' }, funFact: 'Il grimpe.',
  photos: [{ id: 'abcdefabcdefabcdefabcdef', url: '/api/family/plants/0123456789abcdef01234567/photos/abcdefabcdefabcdefabcdef' }], illustration: null };
const bob = { id: '1123456789abcdef01234567', nickname: 'Bob', commonName: 'Cactus', mood: 'happy', doNotEat: false, needs: {}, photos: [],
  illustration: { url: '/api/family/plants/1123456789abcdef01234567/illustration' } };
const lili = { id: '2123456789abcdef01234567', nickname: 'Lili', commonName: 'Pothos doré', mood: 'happy', doNotEat: true, needs: {}, photos: [], illustration: null };

test('Core picks one published plant from the child’s words, or none: exact nickname, then nickname, then species', () => {
  const plants = [gerard, bob, lili];
  assert.equal(selectPlant(plants, 'gerard').plant.id, gerard.id);
  assert.equal(selectPlant(plants, 'Parle-moi de Gérard, notre plante').plant.id, gerard.id);
  assert.equal(selectPlant(plants, 'le cactus de la cuisine').plant.id, bob.id);
  assert.deepEqual(selectPlant(plants, 'le pothos'), { outcome: 'ambiguous', plant: null, choices: ['Gérard', 'Lili'] });
  assert.deepEqual(selectPlant(plants, 'la tulipe'), { outcome: 'not_found', plant: null });
  assert.deepEqual(selectPlant(plants, '  '), { outcome: 'not_found', plant: null });
  // A word inside another word is not a match.
  assert.equal(selectPlant([bob], 'bobine').plant, null);
});

test('the card block is built from the child projection: photo first, illustration otherwise, never a supplied address', () => {
  assert.deepEqual(plantBlock(gerard, 'fr'), { id: 'plant-card', key: 'family-plant-card', kind: 'image', source: 'family-plant', status: 'found',
    title: 'Gérard', body: 'Pothos doré · Gérard a soif aujourd’hui · On ne mange pas ses feuilles', image: { url: gerard.photos[0].url, sourceLabel: 'Ma jungle' } });
  assert.deepEqual(plantBlock(bob, 'en'), { id: 'plant-card', key: 'family-plant-card', kind: 'image', source: 'family-plant', status: 'found',
    title: 'Bob', body: 'Cactus · Bob is doing well', image: { url: bob.illustration.url, sourceLabel: 'Ma jungle · illustration' } });
  assert.equal(plantBlock(lili).status, 'missing'); assert.equal(plantBlock(lili).image, undefined);
});

test('the tool reads published cards only, shows the chosen one and reports ambiguity without showing anything', async () => {
  const views = [], shown = [];
  const binding = { plants: { list: async ({ view }) => { views.push(view); return { plants: [gerard, bob, lili] }; } }, language: 'fr', onDisplay: block => shown.push(block) };
  const result = await callTool({ plant: 'Gérard' }, binding);
  assert.deepEqual(views, ['child']);
  assert.equal(result.structuredContent.outcome, 'shown'); assert.equal(result.structuredContent.plant.id, gerard.id);
  assert.equal(shown.length, 1); assert.equal(shown[0].title, 'Gérard');
  assert.deepEqual((await callTool({ plant: 'pothos' }, binding)).structuredContent, { outcome: 'ambiguous', choices: ['Gérard', 'Lili'] });
  assert.equal(shown.length, 1);
  assert.deepEqual((await callTool({ plant: 'x' }, null)).structuredContent, { outcome: 'unavailable' });
  const failing = { plants: { list: async () => { throw new Error('down'); } }, onDisplay: () => assert.fail('shown') };
  assert.deepEqual(await callTool({ plant: 'Gérard' }, failing), { isError: true, structuredContent: { outcome: 'unavailable' } });
});

test('Famille offers family_plant_show only when granted and bound, with a receipt naming the plant shown', async () => {
  assert.ok(FAMILY_ELIGIBLE_TOOLS.includes(TOOL.name));
  const grant = { HOUSEHOLD_FAMILY_TOOLS: TOOL.name };
  assert.equal(familyToolset(grant), null);
  assert.equal(familyToolset({}, { toolDeps: { plants: { plants: {} } } }), null);
  const shown = [];
  const set = familyToolset(grant, { now: () => new Date('2026-12-10T12:00:00Z'),
    toolDeps: { plants: { plants: { list: async () => ({ plants: [gerard] }) }, language: 'fr', onDisplay: block => shown.push(block) } } });
  assert.deepEqual(set.names, [TOOL.name]);
  assert.match(set.instructions, /family_plant_show/);
  const result = await set.execute({ function: { name: TOOL.name, arguments: { plant: 'Gérard' } } });
  assert.deepEqual(result.receipt, { tool: TOOL.name, status: 'completed', at: '2026-12-10T12:00:00.000Z', outcome: 'shown', plantId: gerard.id });
  assert.equal(shown.length, 1);
  const invented = await set.execute({ function: { name: TOOL.name, arguments: { plant: 'Gérard', url: 'https://evil.test/x.png' } } });
  assert.equal(invented.receipt.status, 'failed');
  assert.equal(JSON.parse(invented.message.content).error, 'INVALID_ARGUMENTS');
});
