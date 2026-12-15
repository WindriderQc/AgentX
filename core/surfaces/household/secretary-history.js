'use strict';

const history = require('../../src/services/personalHistoryService');
const context = require('../../src/services/personalHistoryContextService');
const sourceReview = require('../../src/services/personalHistorySourceReview');
const preservation = require('../../src/services/personalHistoryPreservation');
const decisionState = require('../../src/services/personalHistoryDecisionState');
const messageScope = require('../../src/services/personalHistoryMessageScope');
const findingScope = require('../../src/services/personalHistoryFindingScope');
const restorationScope = require('../../src/services/personalHistoryRestorationScope');
const downstreamScope = require('../../src/services/personalHistoryDownstreamScope');
const mailboxScope = require('../../src/services/personalHistoryMailboxScope');
const globalDecisions = require('../../src/services/personalHistoryGlobalDecisions');
const globalDownstream = require('../../src/services/personalHistoryGlobalDownstream');
const reviewManifest = require('../../src/services/personalHistoryReviewManifest');
const coreRestoration = require('../../src/services/personalHistoryCoreRestoration');
const manifestConfirmation = require('../../src/services/personalHistoryManifestConfirmation');
const currentConfirmation = require('../../src/services/personalHistoryManifestConfirmationCurrent');
const decisionAcceptance = require('../../src/services/personalHistoryDecisionAcceptance');
const storageScope = require('../../src/services/personalHistoryStorageScope');
const preservationAcceptance = require('../../src/services/personalHistoryPreservationAcceptance');
const semanticReview = require('../../src/services/personalHistorySemanticReview');
const semanticAcceptance = require('../../src/services/personalHistorySemanticAcceptance');
const mailboxApproval = require('../../src/services/personalHistoryMailboxApproval');

function registerSecretaryHistoryRoutes({ router, envelope, fail, sourceReviewDeps = { audience: 'owner' },
  preservationDeps = { audience: 'owner' }, decisionStateDeps = { audience: 'owner' }, messageScopeDeps = { audience: 'owner' },
  findingScopeDeps = { audience: 'owner' }, mailboxScopeDeps = { audience: 'owner' } }) {
  const respond = async (res, action) => {
    try { return envelope(res, await action()); }
    catch (error) { return fail(res, error.statusCode || 500, error.message, error.code || 'PERSONAL_HISTORY_FAILED'); }
  };
  const sourceResponse = (res, action) => { res.set('Cache-Control', 'private, no-store'); return respond(res, action); };
  router.get('/history', (req, res) => respond(res, () => history.list(req.query)));
  router.get('/history/tiers', (_req, res) => respond(res, () => history.tierCounts()));
  router.get('/history/timeline', (_req, res) => respond(res, () => history.timeline()));
  router.post('/history/decision-state/discover', (req, res) => sourceResponse(res,
    () => messageScope.discover(req.body, messageScopeDeps)));
  router.post('/history/decision-state/findings', (req, res) => sourceResponse(res,
    () => findingScope.discover(req.body, findingScopeDeps)));
  router.post('/history/decision-state/global', (req, res) => sourceResponse(res,
    () => globalDecisions.discover(req.body, findingScopeDeps)));
  router.post('/history/decision-state/downstream', (req, res) => sourceResponse(res,
    () => downstreamScope.discover(req.body, findingScopeDeps)));
  router.post('/history/decision-state/downstream/global', (req, res) => sourceResponse(res,
    () => globalDownstream.discover(req.body, findingScopeDeps)));
  router.post('/history/decision-state/mailbox', (req, res) => sourceResponse(res,
    () => mailboxScope.discover(req.body, mailboxScopeDeps)));
  router.post('/history/preservation-scope', (req, res) => sourceResponse(res,
    () => restorationScope.observe(req.body, preservationDeps)));
  router.post('/history/review-manifest', (req, res) => sourceResponse(res,
    () => reviewManifest.discover(req.body, { audience: findingScopeDeps.audience,
      findings: findingScopeDeps, preservation: preservationDeps, mailbox: mailboxScopeDeps })));
  router.post('/history/core-restoration', (req, res) => sourceResponse(res,
    () => coreRestoration.discover(req.body, findingScopeDeps)));
  router.post('/history/storage-scope', (req, res) => sourceResponse(res,
    () => storageScope.discover(req.body, preservationDeps)));
  const confirmationDeps = { audience: findingScopeDeps.audience, findings: findingScopeDeps,
    preservation: preservationDeps, mailbox: mailboxScopeDeps };
  router.post('/history/manifest-confirmations', (req, res) => sourceResponse(res,
    () => manifestConfirmation.prepare(req.body, confirmationDeps)));
  router.get('/history/manifest-confirmations/:requestId', (req, res) => sourceResponse(res,
    () => manifestConfirmation.get(req.params.requestId, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/reopen', (req, res) => sourceResponse(res,
    () => manifestConfirmation.reopen(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/confirm', (req, res) => sourceResponse(res,
    () => manifestConfirmation.confirm(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/current', (req, res) => sourceResponse(res,
    () => currentConfirmation.discover(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/decision-acceptance', (req, res) => sourceResponse(res,
    () => decisionAcceptance.discover(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/preservation-acceptance', (req, res) => sourceResponse(res,
    () => preservationAcceptance.discover(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/semantic-reviews', (req, res) => sourceResponse(res,
    () => semanticReview.prepare(req.params.requestId, req.body, confirmationDeps)));
  router.post('/history/manifest-confirmations/:requestId/semantic-acceptance', (req, res) => sourceResponse(res,
    () => semanticAcceptance.discover(req.params.requestId, req.body, confirmationDeps)));
  for (const mode of ['preview', 'confirm', 'current']) {
    router.post(`/history/manifest-confirmations/:requestId/mailbox-approval/${mode}`, (req, res) => sourceResponse(res,
      () => mailboxApproval[mode](req.params.requestId, req.body, confirmationDeps)));
  }
  router.get('/history/semantic-reviews/:requestId', (req, res) => sourceResponse(res,
    () => semanticReview.get(req.params.requestId, confirmationDeps)));
  for (const action of ['reopen', 'read', 'decide']) router.post(`/history/semantic-reviews/:requestId/${action}`, (req, res) => sourceResponse(res,
    () => semanticReview[action](req.params.requestId, req.body, confirmationDeps)));
  router.get('/history/:id/decision-state', (req, res) => sourceResponse(res,
    () => decisionState.get(req.params.id, req.query, decisionStateDeps)));
  router.post('/history/:id/decision-state/check', (req, res) => sourceResponse(res,
    () => decisionState.check(req.params.id, req.body, decisionStateDeps)));
  // The existing private LAN human surface owns this domain. Caller headers,
  // profile names and model tools cannot supply its audience or a decision.
  router.post('/history/:id/source-review', (req, res) => sourceResponse(res, () => sourceReview.prepare(req.params.id, req.body, sourceReviewDeps)));
  router.get('/history/:id/source-review/:requestId', (req, res) => sourceResponse(res, () => sourceReview.get(req.params.id, req.params.requestId, sourceReviewDeps)));
  router.get('/history/:id/source-review/:requestId/page', (req, res) => sourceResponse(res, () => sourceReview.page(req.params.id, req.params.requestId,
    { source: Number(req.query.source), part: Number(req.query.part), offset: Number(req.query.offset) }, sourceReviewDeps)));
  router.post('/history/:id/source-review/:requestId/decision', (req, res) => sourceResponse(res, () => sourceReview.decide(req.params.id, req.params.requestId, req.body, sourceReviewDeps)));
  router.get('/history/:id/preservation', (req, res) => sourceResponse(res, () => preservation.list(req.params.id, preservationDeps)));
  router.post('/history/:id/preservation', (req, res) => sourceResponse(res, () => preservation.prepare(req.params.id, req.body, preservationDeps)));
  router.get('/history/:id/preservation/:requestId', (req, res) => sourceResponse(res, () => preservation.get(req.params.id, req.params.requestId, preservationDeps)));
  router.post('/history/import', (req, res) => respond(res, async () => {
    const entries = req.body?.entries;
    if (!Array.isArray(entries) || !entries.length || entries.length > 50) {
      throw Object.assign(new Error('Import 1-50 source assertions'), { statusCode: 400 });
    }
    // Validate the entire batch before the first write. Replayed imports use
    // deterministic keys; accepted decisions cannot be overwritten by import.
    entries.forEach(history.normalize);
    const results = [];
    for (const entry of entries) results.push(await history.record(entry));
    return { authority: 'agentx.core', results };
  }));
  router.post('/history/context/import', (req, res) => respond(res, () => context.importBatch(req.body)));
  router.get('/history/:id', (req, res) => respond(res, () => context.get(req.params.id, { includeSourceBodies: req.query.includeSourceBodies === 'true' })));
  router.get('/history/:id/sources/:sourceId', (req, res) => respond(res, () => context.source(req.params.id, req.params.sourceId)));
  router.post('/history/:id/context', (req, res) => respond(res, () => context.edit(req.params.id, req.body)));
  router.post('/history/:id/review', (req, res) => respond(res, () => history.review(req.params.id, req.body)));
  router.post('/history/:id/souvenir', (req, res) => respond(res, () => history.keepAsSouvenir(req.params.id, req.body || {})));
}

module.exports = { registerSecretaryHistoryRoutes };
