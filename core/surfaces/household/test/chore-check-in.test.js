'use strict';
// A chore is checked in by voice on /kids and in Famille: the words are matched to one
// open chore in Core, the existing check-in runs, and the reply comes from its receipt.
const test = require('node:test');
const assert = require('node:assert/strict');

const { claimsCompletion, resolveCheckIn } = require('../../../src/domains/household/choreCheckIn');
const { TOOL, AUTHORITY, pendingQuestion, prepareChoreCheckIn, saidBy, wordsFor } = require('../chore-check-in');
const { qualifyTurnSources } = require('../persona-turn-sources');
const { packById, FAMILY_AGENT_PROMPT } = require('../packs');

const leo = { id: 'leo', displayName: 'Léo' };
const mia = { id: 'mia', displayName: 'Mia' };
const chore = (id, title) => ({ id, title });
const rooms = () => [
  { profile: leo, room: { available: [chore('0041', 'Vider le lave-vaisselle'), chore('0042', 'Ranger ta chambre'), chore('0044', 'Brosser les dents')], waiting: [chore('0043', 'Faire mon lit')] } },
  { profile: mia, room: { available: [chore('0051', 'Nourrir le chat'), chore('0052', 'Ranger le salon'), chore('0054', 'Brosser les dents')], waiting: [] } }
];
const resolve = (text, pending = null) => resolveCheckIn({ text, rooms: rooms(), pending });
const picked = outcome => outcome?.outcome === 'check' ? `${outcome.candidate.profileId}:${outcome.candidate.ref}` : outcome;

test('only plain words of completion count as a claim', () => {
  for (const text of ['Nestor, j’ai fini la vaisselle', 'J’ai rangé ma chambre', 'Léo a terminé son lit', 'C’est fait, le chat est nourri',
    'I finished the dishes', 'I cleaned my room', 'I’m done with my bed', 'Coche la vaisselle']) {
    assert.equal(claimsCompletion(text), true, text);
  }
  // A request for help, a question, a negation, an intention or a chore only begun is not a claim.
  for (const text of ['Comment je range ma chambre', 'Aide-moi à faire la vaisselle', 'Est-ce que j’ai fini la vaisselle', 'J’ai fini la vaisselle ?',
    'J’ai pas fini la vaisselle', 'J’ai presque fini ma chambre', 'J’ai commencé à ranger ma chambre', 'Je vais ranger ma chambre', 'Léo a faire la vaisselle',
    'I have not finished the dishes', 'How do I clean my room', 'I started my room', 'Raconte-moi une histoire']) {
    assert.equal(claimsCompletion(text), false, text);
  }
});

test('a chore only one child has identifies the child without a name', () => {
  assert.equal(picked(resolve('Nestor, j’ai fini la vaisselle')), 'leo:0041');
  assert.equal(picked(resolve('J’ai nourri le chat')), 'mia:0051');
  assert.equal(picked(resolve('I fed the chat')), 'mia:0051');
});

test('a title said in full beats a title said in part', () => {
  // "Ranger ta chambre" and "Ranger le salon" share the verb; the room decides.
  assert.equal(picked(resolve('J’ai rangé ma chambre')), 'leo:0042');
  assert.equal(picked(resolve('J’ai rangé le salon')), 'mia:0052');
});

test('a chore two children have asks which child; the spoken name settles it', () => {
  const asked = resolve('J’ai brossé mes dents');
  assert.equal(asked.outcome, 'ask');
  assert.equal(asked.about, 'child');
  assert.deepEqual(asked.candidates.map(row => `${row.profileId}:${row.ref}`), ['leo:0044', 'mia:0054']);
  assert.equal(picked(resolve('Mia a brossé ses dents')), 'mia:0054');
  assert.equal(picked(resolve('C’est Léo, j’ai brossé mes dents')), 'leo:0044');
});

test('words that fit several chores of one child ask which chore', () => {
  const asked = resolve('Léo a tout rangé');
  // Only "Ranger ta chambre" is Léo's; Mia's "Ranger le salon" is not considered.
  assert.equal(picked(asked), 'leo:0042');
  const both = resolveCheckIn({ text: 'J’ai rangé', rooms: [{ profile: leo, room: { available: [chore('1', 'Ranger ta chambre'), chore('2', 'Ranger le salon')], waiting: [] } }] });
  assert.deepEqual({ outcome: both.outcome, about: both.about, refs: both.candidates.map(row => row.ref) }, { outcome: 'ask', about: 'chore', refs: ['1', '2'] });
});

test('no match is nothing to do, and a named child never receives another child’s chore', () => {
  assert.equal(resolve('J’ai fini mon dessin'), null);
  assert.equal(resolve('Comment je range ma chambre'), null);
  // Mia has no dishwasher chore: Léo's is not checked for her.
  assert.equal(resolve('Mia a fini la vaisselle'), null);
  assert.equal(resolveCheckIn({ text: 'J’ai fini la vaisselle', rooms: [] }), null);
});

test('a chore already waiting for the parent still matches, so the reply can say so', () => {
  const outcome = resolve('J’ai fait mon lit');
  assert.equal(picked(outcome), 'leo:0043');
  assert.equal(outcome.candidate.waiting, true);
});

test('the answer to a question needs no completion words but must settle on one candidate', () => {
  const pending = [{ profileId: 'leo', ref: '0044' }, { profileId: 'mia', ref: '0054' }];
  assert.equal(picked(resolve('Mia', pending)), 'mia:0054');
  assert.equal(picked(resolve('C’est moi, Léo', pending)), 'leo:0044');
  // Neither name: the words go back to the conversation instead of a second question.
  assert.equal(resolve('Je veux une histoire', pending), null);
  assert.equal(resolve('Les dents', pending), null);
  // A candidate that left the board is never revived.
  assert.equal(resolve('Mia', [{ profileId: 'mia', ref: '9999' }]), null);
  const chores = [{ profileId: 'leo', ref: '0041' }, { profileId: 'leo', ref: '0042' }];
  assert.equal(picked(resolve('La chambre', chores)), 'leo:0042');
});

function fakes({ previous = null, checkIn } = {}) {
  const calls = [];
  const familyTasks = {
    async listProfiles() { return { profiles: [leo, mia] }; },
    async room({ profileId }) { return { room: rooms().find(entry => entry.profile.id === profileId).room }; },
    checkIn: checkIn || (async input => { calls.push(input); return { alreadyWaiting: false, chore: { id: input.ref, status: 'review', title: 'Vider le lave-vaisselle' } }; })
  };
  const conversations = { async getTurn(query) { calls.push({ getTurn: query }); return previous; } };
  const session = { sessionId: 's-1', packId: 'kidx_nestor', scopeId: 'family' };
  return { calls, familyTasks, conversations, session, now: () => new Date('2026-01-05T15:00:00.000Z') };
}

test('one match checks the chore in through the family service and answers from its receipt', async () => {
  const { calls, ...deps } = fakes();
  const reply = await prepareChoreCheckIn({ said: 'Nestor, j’ai fini la vaisselle', ...deps });
  // Preparing only reads: the check-in waits for the turn engine's safety checks.
  assert.deepEqual(calls, [{ getTurn: { sessionId: 's-1', packId: 'kidx_nestor', scopeId: 'family' } }]);
  const result = await reply('fr');
  assert.deepEqual(calls.at(-1), { profileId: 'leo', ref: '0041' });
  assert.equal(result.text, 'C’est coché pour Léo : « Vider le lave-vaisselle ». Papa va regarder.');
  assert.deepEqual(result.tools, { authority: AUTHORITY, status: 'observed', receipts: [{ tool: TOOL, status: 'completed',
    at: '2026-01-05T15:00:00.000Z', profileId: 'leo', ref: '0041', alreadyWaiting: false }] });
  assert.equal(result.metadata.model, 'agentx-status');
  assert.equal((await (await prepareChoreCheckIn({ said: 'I finished the dishwasher', ...fakes(), familyTasks: { listProfiles: async () => ({ profiles: [leo] }),
    room: async () => ({ room: { available: [chore('7', 'Empty the dishwasher')], waiting: [] } }),
    checkIn: async () => ({ alreadyWaiting: true, chore: { status: 'review', title: 'Empty the dishwasher' } }) } }))('en')).text,
  '« Empty the dishwasher » is already checked for Léo. Dad will look at it.');
});

test('a tie asks a question, checks nothing, and its candidates answer the next turn', async () => {
  const first = fakes();
  const question = await (await prepareChoreCheckIn({ said: 'J’ai brossé mes dents', ...first }))('fr');
  assert.equal(question.text, 'Qui a fini « Brosser les dents » : Léo ou Mia ?');
  assert.equal(first.calls.some(call => call.ref), false);
  assert.deepEqual(question.tools.receipts, [{ tool: TOOL, status: 'needs_choice', at: '2026-01-05T15:00:00.000Z', about: 'child',
    candidates: [{ profileId: 'leo', ref: '0044' }, { profileId: 'mia', ref: '0054' }] }]);
  assert.deepEqual(pendingQuestion({ toolEvidence: question.tools }), question.tools.receipts[0].candidates);
  // A receipt from another authority, or a completed one, asks nothing.
  assert.equal(pendingQuestion({ toolEvidence: { ...question.tools, authority: 'agentx/core' } }), null);
  assert.equal(pendingQuestion({ toolEvidence: { authority: AUTHORITY, receipts: [{ tool: TOOL, status: 'completed' }] } }), null);

  const second = fakes({ previous: { toolEvidence: question.tools } });
  const answer = await (await prepareChoreCheckIn({ said: 'Mia', ...second }))('fr');
  assert.deepEqual(second.calls.at(-1), { profileId: 'mia', ref: '0054' });
  assert.equal(answer.tools.receipts[0].status, 'completed');
});

test('without a confirmed receipt the reply says nothing changed', async () => {
  const refused = fakes({ checkIn: async () => { throw Object.assign(new Error('This chore is not available for check-in'), { code: 'FAMILY_CHORE_NOT_OPEN' }); } });
  const failed = await (await prepareChoreCheckIn({ said: 'J’ai fini la vaisselle', ...refused }))('fr');
  assert.equal(failed.text, 'Je n’ai pas réussi à cocher « Vider le lave-vaisselle ». Rien n’a changé. Réessaie, ou coche-la dans la Kids Room.');
  assert.deepEqual(failed.tools.receipts.map(({ status, error }) => ({ status, error })), [{ status: 'failed', error: 'FAMILY_CHORE_NOT_OPEN' }]);
  // A receipt that does not show the chore in review confirms nothing either.
  const odd = fakes({ checkIn: async () => ({ chore: { status: 'queued', title: 'Vider le lave-vaisselle' } }) });
  assert.equal((await (await prepareChoreCheckIn({ said: 'J’ai fini la vaisselle', ...odd }))('fr')).tools.receipts[0].status, 'failed');
});

test('turns that are not a check-in stay with the conversation', async () => {
  assert.equal(await prepareChoreCheckIn({ said: '', ...fakes() }), null);
  assert.equal(await prepareChoreCheckIn({ said: 'Comment je range ma chambre', ...fakes() }), null);
  assert.equal(await prepareChoreCheckIn({ said: 'J’ai fini mon dessin', ...fakes() }), null);
  // An unreadable board claims nothing.
  const broken = fakes();
  broken.familyTasks.listProfiles = async () => { throw new Error('offline'); };
  assert.equal(await prepareChoreCheckIn({ said: 'J’ai fini la vaisselle', ...broken }), null);
});

test('the child’s own words are taken only from the end of the submitted text', () => {
  const text = 'Responsabilité gérée par le parent dans Kids Room : Léo : « Ranger ta chambre ». J’ai fini la vaisselle';
  assert.equal(saidBy({ kidsRoom: { said: 'J’ai fini la vaisselle' } }, text), 'J’ai fini la vaisselle');
  assert.equal(saidBy({ kidsRoom: { said: 'J’ai rangé ma chambre' } }, text), '');
  assert.equal(saidBy({ kidsRoom: { said: 'x'.repeat(301) } }, 'x'.repeat(301)), '');
  assert.equal(saidBy({ kidsRoom: 'J’ai fini la vaisselle' }, text), '');
  assert.equal(saidBy({}, text), '');
});

test('the turn engine offers the check-in only to a turn that carries the speaker’s words', async () => {
  const entry = { abort: new AbortController() };
  const base = { env: {}, inputOnly: false, consult: null, isLlmX: false, attachmentIds: [], entry, kitchenTimer: null, ownerPages: null };
  const session = { sessionId: 's-1', packId: 'kidx_nestor', scopeId: 'family', backend: 'agentx' };
  const choreCheckIn = { said: 'J’ai fini la vaisselle', ...fakes() };
  delete choreCheckIn.session; delete choreCheckIn.calls;
  assert.equal(await qualifyTurnSources(session, 'J’ai fini la vaisselle', base), null);
  assert.equal(typeof await qualifyTurnSources(session, 'J’ai fini la vaisselle', { ...base, choreCheckIn }), 'function');
  assert.equal(await qualifyTurnSources(session, 'J’ai fini la vaisselle', { ...base, choreCheckIn: { ...choreCheckIn, said: '' } }), null);
  assert.equal(await qualifyTurnSources({ ...session, ephemeral: true }, 'J’ai fini la vaisselle', { ...base, choreCheckIn }), null);
  assert.equal(await qualifyTurnSources(session, 'J’ai fini la vaisselle', { ...base, choreCheckIn, attachmentIds: ['a'] }), null);
});

test('only the Kids Room page and the Famille conversation offer their words', () => {
  const pack = packById('kidx_nestor'), familyPackId = 'kidx_nestor', said = 'J’ai fini la vaisselle';
  const context = 'Responsabilité gérée par le parent dans Kids Room : Léo : « Ranger ta chambre ». ';
  const words = input => wordsFor({ access: 'child', pack, familyPackId, body: {}, text: said, ...input });
  // /kids: the words sent beside the text, never the text with its context.
  assert.equal(words({ requiredSession: null, body: { kidsRoom: { said } }, text: context + said }), said);
  assert.equal(words({ requiredSession: null }), '');
  // /panel: the Famille browser conversation sends the speaker's words as its text.
  const famille = { packId: 'kidx_nestor', modeId: 'family', scopeId: 'family', browser: true };
  assert.equal(words({ requiredSession: famille }), said);
  assert.equal(words({ requiredSession: famille, text: 'x'.repeat(301) }), '');
  assert.equal(words({ requiredSession: { ...famille, browser: false } }), '');
  // Not the owner's conversation, not the reader, and not when the parent turned household context off.
  assert.equal(words({ requiredSession: famille, access: 'private' }), '');
  assert.equal(words({ requiredSession: famille, pack: packById('kidx_reader') }), '');
  assert.equal(words({ requiredSession: famille, preferences: { householdContext: false } }), '');
  assert.equal(words({ requiredSession: null, body: { kidsRoom: { said } }, preferences: { householdContext: false } }), '');
});

test('the family prompt tells the model that only Household checks a chore in', () => {
  assert.match(FAMILY_AGENT_PROMPT, /you cannot check in, approve, change or add a chore/);
  assert.match(FAMILY_AGENT_PROMPT, /Household itself checks a chore in when someone plainly says which one is finished/);
  assert.match(FAMILY_AGENT_PROMPT, /no such reply confirmed it, ask for the chore's name/);
  const mission = packById('kidx_nestor').modes.find(mode => mode.id === 'mission').instruction;
  assert.match(mission, /Never claim a check-in of your own/);
});
