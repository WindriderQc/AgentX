'use strict';

const { randomUUID } = require('node:crypto');
const familyTasks = require('../../src/services/familyTaskService');
const { forSurface } = require('../../src/services/surfaceConversationService');
const { createFamilyTidySession } = require('../../src/services/familyTidySession');
const { createPhotoFrameService } = require('../../src/services/photos/photoFrameService');

async function fixture() {
  const conversations = forSurface('household');
  const session = await conversations.createSession({ sessionId: randomUUID(), packId: 'kidx_nestor', scopeId: 'family', modeId: 'family', backend: 'agentx',
    agentId: 'family', persona: { id: 'nestor', version: 1, name: 'Nestor', voice: {} }, voice: { language: 'fr' } });
  const profileId = randomUUID();
  await familyTasks.addProfile({ profileId, displayName: 'Test' });
  let now = 5_000_000;
  const approved = new Set();
  const frame = createPhotoFrameService({ config: () => ({ prefix: '/frame' }), client: {
    settings: () => ({ enabled: true }),
    json: async path => { const id = path.slice('/assets/'.length); return { id, type: 'IMAGE', visibility: 'timeline',
      originalPath: (approved.has(id) ? '/frame/' : '/other/') + id }; }
  } });
  const service = () => createFamilyTidySession({ conversations, familyTasks, frame, now: () => now });
  const current = () => conversations.getSession({ sessionId: session.sessionId });
  const perform = async (args, snapshot, turnId = randomUUID()) => service().perform(args, { session: snapshot || await current(), turnId });
  async function task(title, profile = profileId, cadence = 'once') {
    const referencePhotoId = randomUUID();
    approved.add(referencePhotoId);
    return (await familyTasks.create({ profileId: profile, title, note: 'Consigne ' + title, referencePhotoId, cadence })).chore;
  }
  const select = (action, chore, minutes) => ({ action, ref: chore.id, profileId: chore.profileId, ...(minutes && { minutes }) });
  return { conversations, session, service, frame, profileId, approved, perform, current, select, task, advance(ms) { now += ms; } };
}

test('one persisted deadline follows toys, school bag and lunch box through selections and interruptions', async () => {
  const h = await fixture();
  const toys = await h.task('Jouets'), bag = await h.task('Sac d’école'), lunch = await h.task('Boîte à lunch');
  const start = await h.perform(h.select('start', toys, 10));
  expect(start).toMatchObject({ outcome: 'active', remainingSeconds: 600, task: { ref: toys.id }, photo: { id: toys.referencePhotoId } });
  h.advance(35_000);
  const selected = await h.perform(h.select('focus', bag));
  expect(selected).toMatchObject({ endsAt: start.endsAt, remainingSeconds: 565, task: { ref: bag.id } });
  h.advance(100_000);
  const freshService = await h.perform({ action: 'resume' });
  expect(freshService).toMatchObject({ outcome: 'active', endsAt: start.endsAt, remainingSeconds: 465,
    task: { ref: bag.id, title: bag.title, instruction: bag.note }, photo: { id: bag.referencePhotoId } });
  const final = await h.perform(h.select('focus', lunch));
  expect(final).toMatchObject({ endsAt: start.endsAt, task: { ref: lunch.id }, photo: { id: lunch.referencePhotoId } });
  h.advance(465_000);
  expect(await h.perform({ action: 'resume' })).toEqual({ outcome: 'expired', endsAt: start.endsAt, remainingSeconds: 0 });
  expect((await familyTasks.readChore({ ref: lunch.id, profileId: lunch.profileId })).status).toBe('queued');
});

test('reads updated instructions and photo, withholds an unpublished or removed photo and a rolled-over occurrence', async () => {
  const h = await fixture(), chore = await h.task('Boîte à lunch', h.profileId, 'daily');
  await h.perform(h.select('start', chore, 5));
  const newId = randomUUID();
  const edited = await familyTasks.update({ ref: chore.id, expectedRevision: chore.revision, referencePhotoId: newId, note: 'Vide la petite poche.' });
  expect(await h.perform({ action: 'resume' })).toMatchObject({ photo: null, photoStatus: 'unavailable', task: { instruction: 'Vide la petite poche.' } });
  h.approved.add(newId);
  expect(await h.perform({ action: 'resume' })).toMatchObject({ photoStatus: 'available', photo: { id: newId } });
  await expect(familyTasks.update({ ref: chore.id, expectedRevision: edited.chore.revision, referencePhotoId: '/some/path' })).rejects.toMatchObject({ status: 400 });
  await familyTasks.update({ ref: chore.id, expectedRevision: edited.chore.revision, referencePhotoId: null });
  expect(await h.perform({ action: 'resume' })).toMatchObject({ photo: null, photoStatus: 'unassigned' });
  await familyTasks.checkIn({ ref: chore.id, profileId: chore.profileId });
  expect((await h.perform({ action: 'resume' })).outcome).toBe('waiting_for_parent');
  await familyTasks.approve({ ref: chore.id });
  const rolled = await h.perform({ action: 'resume' });
  expect(rolled.outcome).toBe('occurrence_changed');
  expect(rolled).not.toHaveProperty('task');
});

test('the retained Famille voice turn reopens with its exact task photo, clock receipt and one occurrence of the reply', async () => {
  const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
  const { attributedConversations } = require('../../surfaces/household/turn-attribution');
  const { publicAudit } = require('../../surfaces/household/persona-records');
  const h = await fixture(), bag = await h.task('Ranger le sac d’école');
  await h.perform(h.select('start', bag, 10));
  h.advance(135000);
  const store = attributedConversations(h.conversations);
  const turnId = randomUUID(), name = 'family_tidy_session';
  const voice = harness({ packId: 'kidx_nestor', backend: 'agentx', familyTasks, conversationStore: store, tidySession: h.service(),
    validClientTurnId: value => value === turnId, conversationEnv: { HOUSEHOLD_FAMILY_TOOLS: 'family_cards_read,family_tidy_session' },
    response: body => {
      const last = body.messages.at(-1);
      if (last.role === 'tool') {
        const result = JSON.parse(last.content);
        return result.task.title + '. ' + result.remainingText;
      }
      return { message: { content: '', tool_calls: [{ function: { name, arguments: { action: 'resume' } } }] } };
    } });
  voice.session.sessionId = h.session.sessionId;
  const ask = () => voice.turn('On reprend le rangement.', 'voice', { turnId });
  const result = await ask();
  expect(result.reply.text).toContain('7 minutes et 45 secondes');
  const audit = publicAudit(await store.getTurn({ sessionId: h.session.sessionId, clientTurnId: turnId }));
  expect(audit.toolEvidence.receipts).toContainEqual(expect.objectContaining({ tool: name, ref: bag.id, photoId: bag.referencePhotoId, remainingSeconds: 465 }));
  expect(audit.display).toEqual([expect.objectContaining({ key: 'family-tidy-photo', source: 'family-task',
    image: expect.objectContaining({ url: '/api/photos/frame/' + bag.referencePhotoId + '/image' }) })]);
  expect(audit.written.segments).toContainEqual({ kind: 'display', blockId: audit.display[0].id });
  expect((await ask()).replayed).toBe(false);
  expect(voice.sent).toHaveLength(2);
  expect((await h.current()).turnCount).toBe(1);
});

test('a parent replacing the reference photo during lookup cannot publish the previous photo as current', async () => {
  const h = await fixture(), bag = await h.task('Sac d’école');
  await h.perform(h.select('start', bag, 10));
  const originalReference = h.frame.reference, replacement = randomUUID();
  h.approved.add(replacement);
  jest.spyOn(h.frame, 'reference').mockImplementationOnce(async id => {
    const oldPhoto = await originalReference(id);
    await familyTasks.update({ ref: bag.id, expectedRevision: bag.revision, referencePhotoId: replacement });
    return oldPhoto;
  });
  const stale = await h.perform({ action: 'resume' });
  expect(stale.outcome).toBe('task_changed');
  expect(stale).not.toHaveProperty('photo');
  expect(await h.perform({ action: 'resume' })).toMatchObject({ photo: { id: replacement }, task: { ref: bag.id } });
});

test('separates participants and sessions and fences older turns, concurrent focus and replayed writes', async () => {
  const h = await fixture(), first = await h.task('Jouets'), next = await h.task('Sac d’école');
  const other = randomUUID();
  await familyTasks.addProfile({ profileId: other, displayName: 'Second' });
  const second = await h.task('Boîte à lunch', other);
  const initialTurn = randomUUID();
  await h.perform(h.select('start', first, 10), h.session, initialTurn);
  expect((await h.perform(h.select('start', first, 10), h.session, initialTurn)).outcome).toBe('already_applied');
  expect((await h.perform(h.select('focus', next), h.session)).outcome).toBe('session_changed');
  const snapshot = await h.current();
  const raced = await Promise.all([h.perform(h.select('focus', first), snapshot), h.perform(h.select('focus', next), snapshot)]);
  expect(raced.map(x => x.outcome).sort()).toEqual(['active', 'session_changed']);
  await h.perform(h.select('focus', second));
  expect((await h.perform({ action: 'resume' })).outcome).toBe('choose_participant');
  expect(await h.perform({ action: 'resume', profileId: other })).toMatchObject({ task: { ref: second.id }, photo: { id: second.referencePhotoId } });
  expect((await h.perform({ action: 'focus', profileId: other, ref: first.id })).outcome).toBe('task_unavailable');
  for (const override of [{ scopeId: 'personal' }, { ephemeral: true }, { sessionId: randomUUID() }]) {
    expect((await h.perform({ action: 'resume' }, { ...snapshot, ...override })).outcome).toBe('unavailable');
  }
  expect((await h.perform({ action: 'end' })).outcome).toBe('ended');
  expect((await h.perform({ action: 'resume' })).outcome).toBe('no_session');
  expect((await h.perform(h.select('start', first, 10), undefined, initialTurn)).outcome).toBe('already_applied');
});
