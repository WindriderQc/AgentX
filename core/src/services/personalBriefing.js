'use strict';

// The morning personal brief, composed once here and relayed verbatim by every
// channel (OpenClaw Telegram job, Dad's Desk preview). Channels do not rebuild it.

const MAX_LINES = 6;
const MAX_URGENT = 2;
const TITLE_CHARS = 110;
const PREPARE_WINDOW_MS = 36 * 3600000;

function plural(count, singular, pluralForm = `${singular}s`) {
  return count === 1 ? singular : pluralForm;
}

// Cut on a word boundary so a title never ends in the middle of a word.
function clipTitle(value, max = TITLE_CHARS) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.–—-]+$/, '')}…`;
}

function dayLabel(date, timeZone) {
  return new Intl.DateTimeFormat('fr-CA', { timeZone, weekday: 'long', day: 'numeric', month: 'long' }).format(date);
}

function example(tasks) {
  return tasks.length ? ` (ex. « ${clipTitle(tasks[0].title, 60)} »)` : '';
}

/**
 * @param {object[]} tasks public personal tasks (personalTaskView.publicTask)
 */
function defaultBriefingTimeZone() {
  // Lazy require: the household domain owns the configured calendar zone and
  // imports this module's view layer, so resolve it at call time, not load time.
  const { familyTimeZone } = require('../domains/household/family');
  return familyTimeZone();
}

function composePersonalBriefing(tasks = [], now = new Date(), options = {}) {
  const timeZone = options.timeZone || defaultBriefingTimeZone();
  const findings = tasks.filter(task => task?.needsReview && !['done', 'cancelled'].includes(task.status));
  const categories = Object.fromEntries(['email', 'platform', 'assistant'].map(category => [category, findings.filter(task => task.category === category).length]));
  const open = tasks.filter((task) => task && !['done', 'cancelled'].includes(task.status)
    && !['done', 'dismissed', 'review'].includes(task.lane) && !task.needsReview);
  const dossierReviews = open.filter(task => task.dossierReview);
  const scheduled = open.filter(task => !task.dossierReview || task.dossierReview.action === 'keep');
  const byDue = (left, right) => new Date(left.dueAt) - new Date(right.dueAt) || left.priority - right.priority;
  const overdue = scheduled.filter((task) => task.overdue).sort(byDue);
  const dueToday = scheduled.filter((task) => task.dueToday && !task.overdue).sort(byDue);
  const recheck = scheduled.filter((task) => task.recheck).sort(byDue);
  const expired = scheduled.filter((task) => task.expired);
  const unscheduled = scheduled.filter((task) => task.unscheduled);
  const fresh = unscheduled.filter((task) => task.createdAt && now - new Date(task.createdAt) < 86400000);
  const upcoming = scheduled
    .filter((task) => !task.preparation && task.lane === 'upcoming' && new Date(task.dueAt) - now <= PREPARE_WINDOW_MS)
    .sort(byDue)[0] || null;

  const preparation = scheduled.filter(task => task.preparation && task.lane === 'upcoming' && task.preparation.daysUntilStart <= 0)
    .sort((a, b) => a.preparation.daysUntilStart - b.preparation.daysUntilStart || byDue(a, b));
  const urgent = [
    ...dueToday.map((task) => ({ task, prefix: "Aujourd'hui" })),
    ...overdue.map((task) => ({ task, prefix: 'En retard' })),
    ...preparation.map(task => ({ task, prefix: task.preparation.prerequisites?.some(dep => dep.status !== 'done')
      ? 'Préalables à vérifier' : 'Préparation à commencer' }))
  ];
  const shown = urgent.slice(0, MAX_URGENT);
  const focusTask = shown[0]?.task || null;
  const lines = ["Bonjour Dad — voici l'essentiel."];
  if (!shown.length) lines.push(dossierReviews.length ? 'Une revue de dossier attend votre décision.' : "Rien d'urgent dans la liste aujourd'hui.");
  for (const { task, prefix } of shown) lines.push(`${prefix} : #${task.id} ${clipTitle(task.title)}`);
  // The scheduled delivery and Dad's reply may use different agent sessions.
  if (focusTask) lines.push(`Pour la tâche #${focusTask.id} (v${focusTask.revision}) : faite, à reporter (avec une date) ou encore utile ?`);

  const hidden = urgent.length - shown.length;
  // Order is priority: when six lines overflow, the last ones drop first.
  const optional = [
    dossierReviews.length ? `Dossiers à revoir : ${dossierReviews.length}. #${dossierReviews[0].id} : ${clipTitle(dossierReviews[0].dossierReview.summary, 95)} (preuves et décision dans Ma journée).` : null,
    findings.length ? `À classer : ${categories.email} demandes à clarifier · ${categories.platform} suivis techniques · ${categories.assistant} étapes de lecture du secrétaire.` : null,
    recheck.length ? `À recouper : ${recheck.length} ${plural(recheck.length, 'ancienne échéance', 'anciennes échéances')}${example(recheck)}. Vérifier les derniers échanges.` : null,
    upcoming ? `À préparer : ${clipTitle(upcoming.title)} (${dayLabel(new Date(upcoming.dueAt), timeZone)}).` : null,
    hidden > 0 ? `+${hidden} ${plural(hidden, 'autre')} en retard ou pour aujourd'hui.` : null,
    expired.length ? `Activité passée : ${expired.length} ${plural(expired.length, 'dossier')} à vérifier${example(expired)}. La date seule ne prouve pas la clôture.` : null,
    unscheduled.length ? `${unscheduled.length} ${plural(unscheduled.length, 'tâche')} sans date${fresh.length ? `, dont ${fresh.length} ${plural(fresh.length, 'nouvelle')}` : ''}.` : null
  ].filter(Boolean);
  lines.push(...optional.slice(0, MAX_LINES - lines.length));

  return {
    generatedAt: new Date(now).toISOString(),
    sourceCoverage: { tasks: 'read', mail: 'not_checked', calendar: 'not_checked', documents: 'not_checked' },
    language: 'fr',
    text: lines.join('\n'),
    lines,
    focus: focusTask ? {
      id: focusTask.id,
      revision: focusTask.revision,
      title: focusTask.title,
      lane: focusTask.lane,
      dueAt: focusTask.dueAt,
      dueDate: focusTask.dueDate,
      timeZone
    } : null,
    counts: {
      open: open.length,
      total: open.length + findings.length,
      review: findings.length,
      categories,
      dossierReview: dossierReviews.length,
      overdue: overdue.length,
      dueToday: dueToday.length,
      recheck: recheck.length,
      expired: expired.length,
      unscheduled: unscheduled.length,
      newUnscheduled: fresh.length,
      hiddenUrgent: hidden
    }
  };
}

module.exports = { clipTitle, composePersonalBriefing, dayLabel };
