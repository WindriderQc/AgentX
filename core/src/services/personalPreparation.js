'use strict';

const DAY = 86400000;
const bad = message => Object.assign(new Error(message), { status: 400, code: 'PERSONAL_PREPARATION_INVALID' });

function normalizePreparation(input, dueAt, ref) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => !['durationDays', 'marginDays', 'dependsOn'].includes(k))) {
    throw bad('Indiquez une durée de préparation et une marge en jours.');
  }
  const { durationDays, marginDays = 0 } = input;
  if (![durationDays, marginDays].every(days => Number.isSafeInteger(days) && days >= 0 && days <= 365)) {
    throw bad('La durée et la marge doivent être comprises entre 0 et 365 jours.');
  }
  const refs = input.dependsOn || [];
  if (!Array.isArray(refs) || refs.length > 12 || refs.some(id => typeof id !== 'string' || !/^\d{1,4}$/.test(id))) {
    throw bad('Indiquez au plus douze numéros de tâches préalables.');
  }
  const dependsOn = [...new Set(refs.map(id => id.padStart(4, '0')))];
  if (dependsOn.includes(ref)) throw bad('Une action ne peut pas dépendre d’elle-même.');
  if (!durationDays && !marginDays && !dependsOn.length) return null;
  if (!dueAt) throw bad('Choisissez une échéance pour calculer la préparation.');
  return { durationDays, marginDays, dependsOn };
}

// Compare civil days. A local Sunday can contain 23 or 25 hours.
function preparationView(task, dueDay, today, timeZone) {
  const plan = task.personalPreparation;
  if (!plan || !dueDay || !Number.isInteger(plan.durationDays) || !Number.isInteger(plan.marginDays)) return null;
  const start = Date.parse(dueDay) - (plan.durationDays + plan.marginDays) * DAY;
  const startDay = new Date(start).toISOString().slice(0, 10);
  return { durationDays: plan.durationDays, marginDays: plan.marginDays, startDay,
    dependsOn: plan.dependsOn || [], daysUntilStart: (start - Date.parse(today)) / DAY, timeZone };
}

function reminderInstant(day, time, timeZone) {
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw bad('Choisissez une heure précise.');
  const { zoneOffsetMs } = require('../domains/household/family');
  const wall = Date.parse(day + 'T' + time + ':00Z');
  const offsets = new Set([-DAY, 0, DAY].map(delta => zoneOffsetMs(wall + delta, timeZone)));
  const matches = [...offsets].map(offset => wall - offset)
    .filter(instant => instant + zoneOffsetMs(instant, timeZone) === wall);
  if (matches.length !== 1) throw bad('Cette heure est ambiguë ou inexistante dans le fuseau du foyer. Choisissez une autre heure.');
  return new Date(matches[0]).toISOString();
}

// Resolve only references inside the personal lane. A missing or cancelled
// prerequisite never counts as completed. This projection has no write effect.
async function resolvePrerequisites(tasks, Task) {
  const ids = [...new Set(tasks.flatMap(task => task.preparation?.dependsOn || []))];
  if (!ids.length) return tasks;
  const rows = await Task.find({ service: 'personal', pipelineId: { $in: ids } }).select('pipelineId status dueAt').lean();
  const byId = new Map(rows.map(row => [row.pipelineId, row]));
  for (const task of tasks) {
    if (!task.preparation?.dependsOn.length) continue;
    task.preparation.prerequisites = task.preparation.dependsOn.map(id => {
      const row = byId.get(id);
      return { id, status: row?.status || 'unknown', dueAt: row?.dueAt || null };
    });
  }
  return tasks;
}

module.exports = { normalizePreparation, preparationView, reminderInstant, resolvePrerequisites };
