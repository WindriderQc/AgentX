'use strict';

const Task = require('../../models/PipelineTask');
const Counter = require('../../models/Counter');
const { createPersonalTask, editPersonalAction, listPersonalTasks, reviewPersonalTask } = require('../../src/services/personalTaskService');
const { reminderInstant } = require('../../src/services/personalPreparation');
const { scheduleReminder } = require('../../src/services/personalPreparationReminder');
const calendarService = require('../../src/services/personalCalendarService');
const { composePersonalBriefing } = require('../../src/services/personalBriefing');

const now = new Date('2030-03-08T16:00:00Z');
const plan = { durationDays: 2, marginDays: 1 };
beforeEach(async () => { await Task.deleteMany({}); await Counter.deleteMany({}); });

test('accepted dated action exposes preparation before a DST change and unresolved personal dependencies', async () => {
  const prerequisite = await createPersonalTask({ title: 'Receive the form' });
  const task = await createPersonalTask({ title: 'Return the form', dueAt: '2030-03-11' });
  await editPersonalAction({ ref: task.id, revision: task.revision, title: task.title, dueAt: task.dueAt,
    priority: 2, preparation: { ...plan, dependsOn: [prerequisite.id] } });
  const snapshot = await listPersonalTasks({}, now);
  expect((await listPersonalTasks({ horizonDays: 7 }, now)).tasks.map(row => row.id)).toEqual([task.id]);
  await expect(listPersonalTasks({ horizonDays: 8 }, now)).rejects.toMatchObject({ code: 'PERSONAL_HORIZON_INVALID' });
  const projected = snapshot.tasks.find(row => row.id === task.id);
  expect(projected.preparation).toMatchObject({ ...plan, startDay: '2030-03-08', daysUntilStart: 0,
    prerequisites: [{ id: prerequisite.id, status: 'queued' }] });
  expect(composePersonalBriefing(snapshot.tasks, now).text).toContain('Préalables à vérifier');
  expect(reminderInstant('2030-03-11', '09:00', 'America/Toronto')).toBe('2030-03-11T13:00:00.000Z');
  expect(() => reminderInstant('2030-03-10', '02:30', 'America/Toronto')).toThrow();
  expect(() => reminderInstant('2030-11-03', '01:30', 'America/Toronto')).toThrow();
});

test('only explicit approval creates a native reminder; a lost response and retries preserve one event', async () => {
  const proposal = await createPersonalTask({ title: 'Submit the form', origin: 'email', dueAt: '2030-03-12' });
  const events = new Map();
  const provider = jest.fn(async payload => {
    if (events.has(payload.eventId)) return { event: events.get(payload.eventId), replayed: true };
    events.set(payload.eventId, { id: payload.eventId });
    throw Error('lost after Google accepted');
  });
  const deps = { now, calendar: { operate: input => calendarService.operate(input, { provider }) } };
  await expect(scheduleReminder({ ref: proposal.id, revision: proposal.revision, time: '09:00' }, deps)).rejects.toThrow();
  const accepted = await reviewPersonalTask({ ref: proposal.id, revision: proposal.revision, decision: 'accept',
    title: proposal.title, dueAt: '2030-03-12', preparation: plan });
  expect(provider).not.toHaveBeenCalled();
  const submit = { ref: accepted.id, revision: accepted.revision, time: '09:00' };
  await expect(scheduleReminder(submit, deps)).rejects.toThrow('lost');
  const pending = await Task.findOne({ pipelineId: accepted.id }).lean();
  const recovered = await scheduleReminder({ ref: accepted.id, resumeRequestId: pending.personalPreparationReminder.request.requestId }, deps);
  expect(recovered).toMatchObject({ state: 'created', replayed: true, notificationDelivery: 'unverified' });
  expect((await scheduleReminder(submit, deps)).eventId).toBe(recovered.eventId);
  expect(events.size).toBe(1);
  expect(provider).toHaveBeenCalledTimes(2);
  await expect(scheduleReminder({ ...submit, time: '11:00' }, deps)).rejects.toThrow('déjà');
});

test('a changed task after uncertain dispatch can only reconcile the original reminder read-only', async () => {
  const created = await createPersonalTask({ title: 'Prepare the packet', dueAt: '2030-03-12' });
  const task = await editPersonalAction({ ref: created.id, revision: created.revision, title: created.title,
    dueAt: created.dueAt, priority: 2, preparation: plan });
  const provider = jest.fn(async payload => {
    if (!payload.reconcileOnly) throw Error('unknown dispatch');
    return { event: { id: payload.eventId }, replayed: true };
  });
  const calendar = { operate: input => calendarService.operate(input, { provider }),
    reconcileCreate: input => calendarService.reconcileCreate(input, { provider }) };
  await expect(scheduleReminder({ ref: task.id, revision: task.revision, time: '10:00' }, { now, calendar })).rejects.toThrow();
  const stored = await Task.findOne({ pipelineId: task.id }).lean();
  await editPersonalAction({ ref: task.id, revision: stored.__v, title: 'Corrected task', dueAt: '2030-03-21', priority: 2 });
  await scheduleReminder({ ref: task.id, resumeRequestId: stored.personalPreparationReminder.request.requestId }, { now, calendar });
  expect(provider.mock.calls[1][0]).toMatchObject({ eventId: provider.mock.calls[0][0].eventId, reconcileOnly: true });
});

test('concurrent decisions reserve one identity before sending anything to Calendar', async () => {
  const created = await createPersonalTask({ title: 'Prepare documents', dueAt: '2030-03-12' });
  const accepted = await editPersonalAction({ ref: created.id, revision: created.revision, title: created.title,
    dueAt: created.dueAt, priority: 2, preparation: plan });
  const events = new Set();
  const calendar = { operate: input => calendarService.operate(input, { provider: async payload => {
    events.add(payload.eventId);
    return { event: { id: payload.eventId } };
  } }) };
  const input = { ref: accepted.id, time: '09:00', revision: accepted.revision };
  const results = await Promise.allSettled([scheduleReminder(input, { now, calendar }), scheduleReminder(input, { now, calendar })]);
  expect(results.some(result => result.status === 'fulfilled')).toBe(true);
  expect(events.size).toBe(1);
  const row = await Task.findOne({ pipelineId: created.id }).lean();
  expect(row.personalPreparationReminder).toMatchObject({ state: 'created', eventId: [...events][0] });
});

test('a task date correction keeps the linked event; an explicit move then cancellation use its Google identity', async () => {
  const { randomUUID } = require('node:crypto');
  const { callSecretaryTool } = require('../../surfaces/household/secretary-mcp');
  const task = await createPersonalTask({ title: 'Review the packet', dueAt: '2030-03-12' });
  const planned = await editPersonalAction({ ref: task.id, revision: task.revision, title: task.title,
    dueAt: task.dueAt, priority: 2, preparation: plan });
  let event, mutationCount = 0;
  const provider = async payload => {
    if (payload.action === 'create') {
      event = { id: payload.eventId, etag: '"v1"', start: payload.body.start };
      return { event };
    }
    expect(payload.eventId).toBe(event.id);
    if (payload.action === 'get') return { event };
    if (!payload.reconcileOnly) {
      expect(payload.expectedEtag).toBe(event.etag);
      mutationCount++;
      event = { ...event, ...payload.patch, etag: '"v' + (mutationCount + 1) + '"',
        status: payload.action === 'cancel' ? 'cancelled' : 'confirmed' };
      if (payload.action === 'cancel') throw Error('lost cancellation response');
    }
    return { event, mutationObserved: true };
  };
  const calendar = { operate: input => calendarService.operate(input, { provider }) };
  await scheduleReminder({ ref: task.id, revision: planned.revision, time: '09:00' }, { now, calendar });
  const listed = (await listPersonalTasks({}, now)).tasks[0];
  await editPersonalAction({ ref: task.id, revision: listed.revision, title: task.title, dueAt: '2030-03-14', priority: 2 });
  expect(mutationCount).toBe(0);
  expect(event.start.dateTime).toBe(listed.preparationReminder.start);
  const linked = { calendarId: 'primary', eventId: listed.preparationReminder.eventId };
  const tool = async input => callSecretaryTool('personal_calendar', { ...linked, ...input }, { calendar });
  const read = await tool({ action: 'get' });
  const moved = await tool({ action: 'update', requestId: randomUUID(), expectedEtag: read.structuredContent.event.etag,
    scope: 'event', start: '2030-03-11T09:00:00-04:00', end: '2030-03-11T09:01:00-04:00', timeZone: 'America/Toronto' });
  expect(moved.structuredContent.event.start.dateTime).toBe('2030-03-11T09:00:00-04:00');
  const cancel = { action: 'cancel', requestId: randomUUID(), scope: 'event', expectedEtag: moved.structuredContent.event.etag };
  expect((await tool(cancel)).isError).toBe(true);
  expect((await tool(cancel)).structuredContent.event.status).toBe('cancelled');
  expect(mutationCount).toBe(2);
  expect((await listPersonalTasks({}, now)).tasks[0]).toMatchObject({ status: 'queued', preparationReminder: { eventId: event.id } });
});
