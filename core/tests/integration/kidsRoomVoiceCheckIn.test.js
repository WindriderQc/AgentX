'use strict';

// A child checks a Kids Room chore by voice. Only inference is synthetic: the
// HTTP mounts, the turn engine, the family service and Mongo are the real ones.
jest.mock('../../src/extensions/trustedRuntimeServices', () => {
  const actual = jest.requireActual('../../src/extensions/trustedRuntimeServices');
  const execute = jest.fn(async () => ({ ok: true, body: { response: 'Synthetic response' }, metadata: { model: 'synthetic' } }));
  return { ...actual, executeForTest: execute,
    createTrustedRuntimeServices: (...args) => ({ ...actual.createTrustedRuntimeServices(...args), inference: require('../fixtures/local-model-offer.cjs').localInference(execute) }) };
});

const request = require('supertest');
const { app } = require('../../src/app');
const PipelineTask = require('../../models/PipelineTask');
const { executeForTest } = require('../../src/extensions/trustedRuntimeServices');

const base = '/api/voice-personas/sessions';
const status = async ref => (await PipelineTask.findOne({ pipelineId: ref })).status;

describe('Kids Room voice check-in', () => {
  const env = { HOUSEHOLD_FAMILY_CONVERSATION_BACKEND: 'agentx' };
  let saved, first, second, session, sequence = 0;
  const say = (said, body = {}) => request(app).post(`${base}/${session}/turns/text`)
    .send({ text: said, channel: 'voice', language: 'fr', turnId: `kids-voice-${++sequence}`, kidsRoom: { said }, ...body }).expect(200);

  beforeAll(async () => {
    saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    Object.assign(process.env, env);
    const launch = (profileId, displayName, routines) => request(app).post('/api/family/launch')
      .send({ profile: { profileId, displayName }, routines: routines.map(title => ({ title })) }).expect(201);
    first = (await launch('sample-child', 'Sacha', ['Vider le lave-vaisselle', 'Brosser les dents'])).body.data.routines;
    second = (await launch('other-child', 'Camille', ['Nourrir le chat', 'Brosser les dents'])).body.data.routines;
    session = (await request(app).post(base).send({ packId: 'kidx_nestor', modeId: 'mission', scopeId: 'family', backend: 'agentx', personaId: 'nestor', language: 'fr' })
      .expect(201)).body.data.session.sessionId;
  });

  afterAll(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  test('words that match one open chore check it in and the reply carries the receipt', async () => {
    const calls = executeForTest.mock.calls.length;
    const context = 'Responsabilités gérées par le parent dans Kids Room : Sacha : « Vider le lave-vaisselle » ; Camille : « Nourrir le chat ». ';
    const said = 'Nestor, j’ai fini la vaisselle';
    const { data } = (await say(said, { text: context + said })).body;
    expect(data.reply.text).toBe('C’est coché, Sacha : « Vider le lave-vaisselle ». Papa va regarder.');
    expect(data.tools).toMatchObject({ authority: 'core.family-chores', status: 'observed',
      receipts: [{ tool: 'family_chore_check_in', status: 'completed', profileId: 'sample-child', ref: first[0].id, alreadyWaiting: false }] });
    expect(await status(first[0].id)).toBe('review');
    // No model ran, and the parent's approval is still the next step.
    expect(executeForTest.mock.calls.length).toBe(calls);
    const room = (await request(app).get('/api/family/room?profileId=sample-child').expect(200)).body.data.room;
    expect(room.waiting.map(chore => chore.id)).toEqual([first[0].id]);
    // Saying it again reports the chore already waiting instead of checking twice.
    const again = (await say(said)).body.data;
    expect(again.reply.text).toBe('« Vider le lave-vaisselle » est déjà cochée, Sacha. Papa va regarder.');
    expect(again.tools.receipts[0]).toMatchObject({ status: 'completed', alreadyWaiting: true });
  });

  test('a chore two children have asks which child, and the stored question takes the answer', async () => {
    const asked = (await say('J’ai brossé mes dents')).body.data;
    expect(asked.reply.text).toBe('Qui a fini « Brosser les dents » : Sacha ou Camille ?');
    expect(asked.tools.receipts[0]).toMatchObject({ status: 'needs_choice', about: 'child',
      candidates: [{ profileId: 'sample-child', ref: first[1].id }, { profileId: 'other-child', ref: second[1].id }] });
    expect([await status(first[1].id), await status(second[1].id)]).toEqual(['queued', 'queued']);
    const answered = (await say('Camille')).body.data;
    expect(answered.reply.text).toBe('C’est coché, Camille : « Brosser les dents ». Papa va regarder.');
    expect([await status(first[1].id), await status(second[1].id)]).toEqual(['queued', 'review']);
  });

  test('the same words without the Kids Room field, or a request for help, check nothing', async () => {
    const calls = executeForTest.mock.calls.length;
    const plain = (await say('J’ai nourri le chat', { kidsRoom: undefined })).body.data;
    expect(plain.tools?.receipts?.some(receipt => receipt.tool === 'family_chore_check_in') || false).toBe(false);
    const help = (await say('Comment je nourris le chat')).body.data;
    expect(help.tools?.receipts?.some(receipt => receipt.tool === 'family_chore_check_in') || false).toBe(false);
    expect(await status(second[0].id)).toBe('queued');
    // Both turns went to the conversation instead.
    expect(executeForTest.mock.calls.length).toBeGreaterThan(calls);
  });
});
