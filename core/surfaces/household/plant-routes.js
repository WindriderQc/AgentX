'use strict';

// Household plant cards (#866). The surface translates HTTP only; Core owns the
// card, its photos, its revision and the publish rules. Reads default to the
// child projection (published cards, no sources); `view=manage` is the parent
// page's view. Like the rest of /api/family, a pinned family device keeps the
// parent actions (owner decision, #865).

function registerPlantRoutes({ app, express, plants, assistant = null, proposals = null,
  importer = require('../../src/services/householdPlantImport').createPlantImport(), standardJsonParser }) {
  if (assistant) require('../../src/services/householdPlantImportQueue').configure(assistant);
  const router = express.Router();
  const reply = async (res, status, operation) => {
    try { return res.status(status).json({ ok: true, status: 'success', data: await operation() }); }
    catch (error) {
      return res.status(error.status || 500).json({ ok: false, status: 'error', code: error.code || 'PLANT_FAILED',
        message: error.status ? error.message : 'Plant unavailable.', ...(error.details ? { details: error.details } : {}) });
    }
  };
  router.use(standardJsonParser);
  router.get('/', (req, res) => reply(res, 200, () => plants.list({ view: req.query.view, includeRetired: req.query.includeRetired })));
  router.post('/', (req, res) => reply(res, 201, () => plants.create(req.body || {})));
  require('./plant-import-routes').registerPlantImportRoutes({ router, importer, reply });
  // Whether this instance can draw an illustration for a card without a photo (#1707).
  router.get('/illustrations/status', (req, res) => reply(res, 200, () => ({ available: plants.illustrationAvailable() })));
  router.get('/:id', (req, res) => reply(res, 200, () => plants.get({ id: req.params.id, view: req.query.view })));
  const actions = [['update', 'update', 200], ['photos', 'addPhoto', 201], ['publish', 'publish', 200], ['retire', 'retire', 200],
    ['export-vault', 'exportToVault', 201]];
  for (const [path, operation, status] of actions) {
    router.post(`/:id/${path}`, (req, res) => reply(res, status, () => plants[operation]({ ...(req.body || {}), id: req.params.id })));
  }
  // Model help (#867): starts a step and answers with the card; the page polls `assistant`.
  if (assistant) {
    router.post('/:id/identify', (req, res) => reply(res, 202, () => assistant.identify({ id: req.params.id, photoId: req.body?.photoId })));
    router.post('/:id/care-draft', (req, res) => reply(res, 202, () => assistant.draftCare({ id: req.params.id })));
  }
  // A child's proposal (#876): opening it lets identification start, once; declining answers the child.
  if (proposals) {
    router.post('/:id/proposal/open', (req, res) => reply(res, 200, async () => {
      const result = await proposals.open({ id: req.params.id });
      if (!result.opened || !assistant) return result;
      try { return { ...(await assistant.identify({ id: req.params.id })), opened: true }; }
      catch (error) { return { ...result, identifyError: error.code || 'PLANT_ASSIST_FAILED' }; }
    }));
    router.post('/:id/decline', (req, res) => reply(res, 200,
      () => proposals.decline({ id: req.params.id, expectedRevision: req.body?.expectedRevision, reply: req.body?.reply })));
  }
  router.post('/:id/illustration', (req, res) => reply(res, 202, () => plants.requestIllustration({ id: req.params.id })));
  router.post('/:id/illustration/remove', (req, res) => reply(res, 200, () => plants.removeIllustration({ id: req.params.id })));
  router.get('/:id/illustration', async (req, res) => {
    try {
      const picture = await plants.illustration({ id: req.params.id, view: req.query.view });
      res.set({ 'Content-Type': picture.mimeType, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        ETag: `"${picture.sha256}"` });
      return res.send(picture.data);
    } catch (error) {
      return res.status(error.status || 500).json({ ok: false, status: 'error', code: error.code || 'PLANT_FAILED',
        message: error.status ? error.message : 'Illustration unavailable.' });
    }
  });
  router.post('/:id/photos/:photoId/remove', (req, res) => reply(res, 200,
    () => plants.removePhoto({ ...(req.body || {}), id: req.params.id, photoId: req.params.photoId })));
  router.get('/:id/photos/:photoId', async (req, res) => {
    try {
      const photo = await plants.photo({ id: req.params.id, photoId: req.params.photoId, view: req.query.view });
      res.set({ 'Content-Type': photo.mimeType, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
        ETag: `"${photo.sha256}"` });
      return res.send(photo.data);
    } catch (error) {
      return res.status(error.status || 500).json({ ok: false, status: 'error', code: error.code || 'PLANT_FAILED',
        message: error.status ? error.message : 'Photo unavailable.' });
    }
  });
  app.use('/api/family/plants', router);
  return router;
}

module.exports = { registerPlantRoutes };
