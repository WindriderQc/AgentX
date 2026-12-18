'use strict';

// The Household secretary API (/api/secretary): personal tasks, the daily
// briefing and desk, mail routes and email-action readiness.

const deviceAcceptance = require('./device-acceptance');
const { createBriefingCoreSources } = require('./briefing-core-sources');
const { dadBriefing, dadDesk } = require('./briefing');
const { householdActivation } = require('./readiness');
const { registerSecretaryMailRoutes } = require('./secretary-mail-routes');
const { checkEmailActionReadiness } = require('./email-action');
const { registerSecretaryCatchupRoutes } = require('./secretary-catchup');
const { registerSecretaryHistoryRoutes } = require('./secretary-history');
const { registerSecretaryPeopleRoutes } = require('./secretary-people');
const { registerSecretaryRecallRoutes } = require('./secretary-recall');
const { registerSecretarySouvenirRoutes } = require('./secretary-souvenirs');
const { registerSecretaryFileRoutes } = require('./secretary-files');
const { registerSecretaryProposalRoutes } = require('./secretary-proposals');
const { registerSecretaryDossierRoutes } = require('./secretary-dossier');
const progress = require('../../src/services/secretaryProgressService');

// A slow or unreachable host never delays the desk; its late answer shows on the next refresh.
const hostRead = (read, pending) => Promise.race([
  read(),
  new Promise((resolve) => { setTimeout(resolve, 6000, { error: pending }).unref?.(); })
]).catch((error) => ({ error: error.message }));

// Corrections Nestor proposed for the owner's Life Atlas, as a count with the inbox link.
async function lifeAtlasPending() {
  try {
    const pending = await require('../../models/HistoryProposal').countDocuments({ scope: 'owner', state: 'pending' });
    return { pending, href: '/atlas/#proposals' };
  } catch { return { pending: null, href: '/atlas/#proposals' }; }
}

function registerSecretaryRoutes(app, {
  express, standardJsonParser, envelope, personalTasks, fail, CORE_SELF_URL, coreBriefingReads,
  bridgeProjection, secretaryMail, familyTasks, models, knowledgeState, mongoose, dossiers,
  scheduleReminder = require('../../src/services/personalPreparationReminder').scheduleReminder
}) {
  const secretary = express.Router();
  secretary.use(standardJsonParser);
  const core = createBriefingCoreSources({ CORE_SELF_URL, coreBriefingReads });
  secretary.get('/tasks', async (req, res) => {
    try {
      return envelope(res, await personalTasks.list(req.query));
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_LIST_FAILED', error.details);
    }
  });
  secretary.get('/briefing', async (_req, res) => {
    try {
      const [report, tasks] = await Promise.all([
        core.morningBrief(),
        personalTasks.snapshot()
      ]);
      return envelope(res, { ...dadBriefing(report, tasks), lifeAtlas: await lifeAtlasPending() });
    } catch (error) {
      return fail(res, 500, error.message, 'SECRETARY_BRIEFING_FAILED');
    }
  });
  secretary.get('/desk', async (_req, res) => {
    try {
      const [report, tasks, cron, mailBacklog, family, latestDevice, budget, mailCatchup] = await Promise.all([
        core.morningBrief(),
        personalTasks.snapshot(),
        bridgeProjection(
          'getOpenClawCronProjection',
          (body) => body,
          { unavailable: true },
          { includeDisabled: true }
        ),
        // The count is cached by its owner; a Gmail failure only shows on its row.
        hostRead(() => secretaryMail().backlog(), 'The unlabelled count is still being read.'),
        Promise.all([
          familyTasks.listProfiles().then(result => result.profiles),
          familyTasks.list().then(result => result.chores)
        ]).then(([profiles, chores]) => ({ profiles, chores })),
        models.DeviceAcceptance.findOne({ phase: deviceAcceptance.PHASE }).sort({ completedAt: -1 }).lean(),
        core.budget(),
        hostRead(async () => progress.reconcile(await secretaryMail().catchup()), 'The archive catch-up status is still being read.')
      ]);
      const operations = app.locals.operationsSnapshot?.();
      const now = new Date();
      const activation = householdActivation({
        family,
        cron,
        operations,
        knowledge: knowledgeState.status,
        device: deviceAcceptance.contract(latestDevice)
      }, now);
      return envelope(res, {
        ...dadDesk(report, tasks, cron, now, family, activation, budget, mailBacklog, mailCatchup, operations),
        activation,
        lifeAtlas: await lifeAtlasPending()
      });
    } catch (error) {
      return fail(res, 500, error.message, 'SECRETARY_DESK_FAILED');
    }
  });
  // Dad's two actionable Gmail labels and the owner's sender triage rules.
  registerSecretaryMailRoutes({ app, router: secretary, mongoose, envelope, fail });
  registerSecretaryCatchupRoutes({ router: secretary, envelope, fail });
  registerSecretaryHistoryRoutes({ router: secretary, envelope, fail });
  registerSecretaryPeopleRoutes({ router: secretary, envelope, fail });
  registerSecretaryRecallRoutes({ router: secretary, envelope, fail });
  registerSecretarySouvenirRoutes({ router: secretary, envelope, fail });
  registerSecretaryFileRoutes({ router: secretary, envelope, fail });
  registerSecretaryProposalRoutes({ router: secretary, envelope, fail });
  registerSecretaryDossierRoutes({ router: secretary, envelope, fail, dossiers });
  secretary.get('/email-action/readiness', async (_req, res) => {
    const readiness = await checkEmailActionReadiness();
    if (readiness.code === 'EMAIL_ACTION_READY') return envelope(res, { readiness });
    return fail(res, 503, 'Email-action readiness is unavailable', readiness.code, { readiness });
  });
  secretary.post('/tasks', async (req, res) => {
    try {
      const task = await personalTasks.create({ ...req.body, source: 'household-dad-desk' }, { ownerCapture: true });
      return envelope(res, { task }, 201);
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_CREATE_FAILED', error.details);
    }
  });
  secretary.post('/tasks/update', async (req, res) => {
    try {
      const task = await personalTasks.update(req.body || {});
      return envelope(res, { task });
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_UPDATE_FAILED', error.details);
    }
  });
  // Human page only. Never advertised or relayed as a model tool.
  secretary.post('/tasks/preparation-reminder', async (req, res) => {
    try { return envelope(res, await scheduleReminder(req.body || {})); }
    catch (error) { return fail(res, error.status || 500, error.message, error.code || 'PERSONAL_REMINDER_FAILED'); }
  });
  secretary.post('/tasks/edit', async (req, res) => {
    try {
      return envelope(res, { task: await personalTasks.edit(req.body || {}) });
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_EDIT_FAILED', error.details);
    }
  });
  secretary.post('/tasks/review', async (req, res) => {
    try {
      return envelope(res, { task: await personalTasks.review(req.body || {}) });
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_REVIEW_FAILED', error.details);
    }
  });
  secretary.post('/tasks/complete', async (req, res) => {
    try {
      return envelope(res, await personalTasks.complete(req.body || {}));
    } catch (error) {
      return fail(res, error.status || 500, error.message, error.code || 'SECRETARY_COMPLETE_FAILED', error.details);
    }
  });
  app.use('/api/secretary', secretary);
}

module.exports = { registerSecretaryRoutes, lifeAtlasPending };
