'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { receiptPlant, receiptSound } = require('../turn-receipts');
const { callSecretaryTool } = require('../secretary-mcp');

const RUN = 'resp_22222222-2222-4222-8222-222222222222';
const family = { childSafe: true }, personal = { childSafe: false };
const sounds = { get: id => ({ id }) };
const gerard = { id: '0123456789abcdef01234567', nickname: 'Gérard', commonName: 'Pothos doré', mood: 'happy', doNotEat: true, needs: {},
  photos: [{ id: 'abcdefabcdefabcdefabcdef', url: '/api/family/plants/0123456789abcdef01234567/photos/abcdefabcdefabcdefabcdef' }] };
const plants = { get: async ({ id, view }) => { assert.equal(view, 'child'); if (id !== gerard.id) throw Object.assign(new Error('no'), { status: 404 }); return { plant: gerard }; },
  list: async ({ view }) => ({ plants: view === 'child' ? [gerard] : [] }) };
const native = receipts => ({ status: 'observed', authority: 'openclaw/family', runId: RUN, receipts });

test('sound receipts keep their rules: native personal turns from a verified receipt of the run, family local turns from Core', () => {
  const verified = native([{ tool: 'agentx__get_sound', runId: RUN, status: 'verified', soundId: 'cat' }]);
  assert.deepEqual(receiptSound({ pack: personal, clipPlayer: true, preselected: false, evidence: verified, sounds }), { id: 'cat' });
  assert.equal(receiptSound({ pack: personal, clipPlayer: true, preselected: false, evidence: native([{ tool: 'get_sound', runId: 'resp_other', status: 'verified', soundId: 'cat' }]), sounds }), null);
  assert.equal(receiptSound({ pack: personal, clipPlayer: true, preselected: true, evidence: verified, sounds }), undefined);
  const local = { status: 'observed', authority: 'agentx/core', receipts: [{ tool: 'get_sound', turnId: 't1', status: 'completed', playbackRequested: true, availability: 'available', soundId: 'dog' }] };
  assert.deepEqual(receiptSound({ pack: family, clipPlayer: true, evidence: local, sounds, soundTurnId: 't1' }), { id: 'dog' });
  assert.equal(receiptSound({ pack: family, clipPlayer: true, evidence: local, sounds, soundTurnId: 't2' }), undefined);
  assert.equal(receiptSound({ pack: family, clipPlayer: true, evidence: verified, sounds, soundTurnId: 't1' }), undefined);
});

test('a native Famille turn shows a plant card only from a verified get_plant receipt of the same run (#1707)', async () => {
  const receipt = { tool: 'agentx__get_plant', runId: RUN, status: 'verified', plantId: gerard.id };
  const block = await receiptPlant({ pack: family, backend: 'openclaw', evidence: native([receipt]), plants, language: 'fr' });
  assert.equal(block.source, 'family-plant'); assert.equal(block.title, 'Gérard'); assert.equal(block.image.url, gerard.photos[0].url);
  for (const [why, args] of [
    ['another run', { evidence: native([{ ...receipt, runId: 'resp_33333333-3333-4333-8333-333333333333' }]) }],
    ['not verified', { evidence: native([{ ...receipt, status: 'unknown' }]) }],
    ['bad id', { evidence: native([{ ...receipt, plantId: '../x' }]) }],
    ['unpublished or removed plant', { evidence: native([{ ...receipt, plantId: 'f'.repeat(24) }]) }],
    ['not observed', { evidence: { ...native([receipt]), status: 'unavailable' } }],
    ['local engine', { backend: 'agentx' }],
    ['personal pack', { pack: personal }],
    ['no plant service', { plants: null }]
  ]) assert.equal(await receiptPlant({ pack: family, backend: 'openclaw', evidence: native([receipt]), plants, language: 'fr', ...args }), null, why);
});

test('the get_plant MCP tool returns the card Core picked, reports ambiguity, and never invents a plant', async () => {
  const lili = { ...gerard, id: '1123456789abcdef01234567', nickname: 'Lili' };
  const deps = { plants: { list: async () => ({ plants: [gerard, lili] }) } };
  const found = (await callSecretaryTool('get_plant', { query: 'Gérard' }, deps)).structuredContent;
  assert.equal(found.status, 'available'); assert.equal(found.plant.id, gerard.id); assert.equal(found.display, 'client_required');
  assert.deepEqual((await callSecretaryTool('get_plant', { query: 'le pothos' }, deps)).structuredContent, { status: 'ambiguous', choices: ['Gérard', 'Lili'] });
  assert.deepEqual((await callSecretaryTool('get_plant', { query: 'la tulipe' }, deps)).structuredContent, { status: 'unavailable' });
  assert.equal((await callSecretaryTool('get_plant', { query: 'Gérard' }, {})).structuredContent.status, 'unavailable');
  assert.equal((await callSecretaryTool('get_plant', { query: '' }, deps)).isError, true);
});
