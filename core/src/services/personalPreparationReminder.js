'use strict';

const { randomUUID } = require('node:crypto');
const Task = require('../../models/PipelineTask');
const { publicTask } = require('./personalTaskView');
const { commitLaneTask } = require('./pipelineLaneTaskMutationService');
const { resolvePersonalTask } = require('./personalTaskService');
const { reminderInstant } = require('./personalPreparation');
const calendarService = require('./personalCalendarService');
const conflict = message => Object.assign(new Error(message), { status: 409, code: 'PERSONAL_REMINDER_CONFLICT' });

function sameOccurrence(task, saved) {
  return !task.personalRepeat || !task.personalLastCompletedOccurrence ||
    +new Date(task.personalLastCompletedOccurrence) < +new Date(saved.dueAt);
}

// A decision on the owner page reserves the exact Calendar request in the task
// before any provider call. A lost reply can only recover this same event.
async function scheduleReminder(input, { calendar = calendarService, now = new Date() } = {}) {
  if (!/^\d{1,4}$/.test(String(input.ref || ''))) throw conflict('Identifiant de tâche requis.');
  const task = await resolvePersonalTask(input.ref);
  const view = publicTask(task, now);
  let saved = task.personalPreparationReminder;
  let recoveryOnly = false;
  if (input.resumeRequestId !== undefined) {
    if (!saved || saved.request.requestId !== input.resumeRequestId || Object.hasOwn(input, 'time')) {
      throw conflict('Ce rappel a changé. Actualisez les actions.');
    }
    const plan = view.preparation;
    recoveryOnly = !plan || view.title !== saved.request.title || view.dueAt !== saved.dueAt
      || plan.startDay !== saved.startDay || plan.timeZone !== saved.request.timeZone || +new Date(saved.request.start) <= +now;
  } else {
    if (!view.preparation || view.personalReview.state !== 'accepted') throw conflict('Choisissez une action ouverte avec une préparation validée.');
    const start = reminderInstant(view.preparation.startDay, input.time, view.preparation.timeZone);
    if (saved && (saved.state === 'requested' || sameOccurrence(task, saved))) {
      if (saved.state === 'requested' && +new Date(saved.request.start) <= +now) recoveryOnly = true;
      if (saved.request.start !== start || saved.dueAt !== view.dueAt || saved.request.title !== view.title) {
        throw conflict('Un rappel existe déjà pour cette action. Vérifiez le rappel dans votre agenda.');
      }
    } else {
      if (input.revision !== view.revision) throw conflict('Cette action a changé. Actualisez les actions.');
      if (+new Date(start) <= +now || +new Date(start) > +new Date(view.dueAt)) throw conflict('Choisissez une heure future qui précède l’échéance.');
      const request = { action: 'create', kind: 'reminder', calendarId: 'primary',
        title: view.title, start, timeZone: view.preparation.timeZone, requestId: randomUUID() };
      saved = { state: 'requested', dueAt: view.dueAt, startDay: view.preparation.startDay, request, eventId: calendarService.request(request).eventId };
      await commitLaneTask(task, { fields: { personalPreparationReminder: saved }, channel: 'personal_surface' });
    }
  }
  if (saved.state === 'created') return { state: 'created', eventId: saved.eventId, requestId: saved.request.requestId,
    start: saved.request.start, notificationDelivery: 'unverified', replayed: true };
  const result = recoveryOnly ? await calendar.reconcileCreate(saved.request) : await calendar.operate(saved.request);
  if (result?.event?.id !== saved.eventId) throw conflict('Réponse du calendrier non confirmée. Reprenez le même rappel.');
  // Only a URL from the native receipt can open the existing Google editor.
  let htmlLink = null;
  try {
    const url = new URL(result.event.htmlLink);
    if (url.protocol === 'https:' && !url.username && !url.password &&
        (url.hostname === 'calendar.google.com' || url.hostname === 'www.google.com' && url.pathname.startsWith('/calendar/'))) htmlLink = url.href;
  } catch { /* Native event links are optional. */ }
  // The provider receipt settles only this request, preserving unrelated edits.
  await Task.updateOne({ _id: task._id, 'personalPreparationReminder.request.requestId': saved.request.requestId,
    'personalPreparationReminder.state': 'requested' },
  { $set: { 'personalPreparationReminder.state': 'created', 'personalPreparationReminder.htmlLink': htmlLink }, $inc: { __v: 1 } });
  return { state: 'created', eventId: saved.eventId, requestId: saved.request.requestId, start: saved.request.start,
    notificationDelivery: 'unverified', replayed: result.replayed === true };
}

module.exports = { scheduleReminder };
