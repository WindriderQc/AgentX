'use strict';

const express = require('express');
const { createHermesProfileSource } = require('../src/services/conversations/hermesProfileSource');

// Installed once by the private extension. Only a verified owner session from
// that extension can introduce an actor. Product never decodes an identity header.
function installPlayground({ app, profiles, resolveOwner, authorize, ...transport }) {
  if (typeof resolveOwner !== 'function') throw new TypeError('A verified owner resolver is required');
  const source = createHermesProfileSource({ ...transport, surface: 'playground-hermes', profiles, authorize });
  const router = express.Router();
  router.use(async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    try {
      const actor = !req.familyDevice && await resolveOwner(req);
      if (actor?.verified !== true || actor.role !== 'owner' || typeof actor.ownerId !== 'string' ||
          !actor.ownerId.trim() || actor.ownerId === 'default') return res.sendStatus(403);
      if (req.method === 'POST' && (!req.is('application/json') || req.get('sec-fetch-site') === 'cross-site' ||
          (req.get('origin') && new URL(req.get('origin')).host !== req.get('host')))) return res.sendStatus(403);
      res.locals.playgroundHermesActor = actor;
      next();
    } catch { res.sendStatus(403); }
  });
  router.use(express.json({ limit: '96kb' }));
  router.get('/profiles', async (req, res) => {
    try { res.json({ profiles: await source.list(res.locals.playgroundHermesActor) }); }
    catch { res.sendStatus(503); }
  });
  router.get('/sessions', async (_req, res) => {
    try { res.json({ sessions: await source.sessions(res.locals.playgroundHermesActor) }); }
    catch { res.sendStatus(503); }
  });
  router.get('/sessions/:profileId/:conversationId', async (req, res) => {
    try { res.json({ turns: await source.history(res.locals.playgroundHermesActor, req.params) }); }
    catch (error) { res.sendStatus(error.statusCode || 503); }
  });
  function post(path, fields, operation) {
    router.post(path, async (req, res) => {
      const body = req.body;
      if (!body || Array.isArray(body) || Object.keys(body).some(key => !fields.includes(key))) return res.sendStatus(400);
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      res.once('close', cancel);
      try {
        const result = await operation(res.locals.playgroundHermesActor, body, controller.signal);
        if (!res.destroyed) res.json(result);
      } catch (error) {
        if (!res.destroyed) res.status(error.statusCode || 503).json({ error: 'Native conversation unavailable.',
          ...(error.code === 'HERMES_TURN_FAILED' && { terminal: true }) });
      } finally { res.off('close', cancel); }
    });
  }
  post('/sessions', ['profileId'], (actor, body) => source.start(actor, body.profileId));
  post('/turns', ['conversationId', 'profileId', 'turnId', 'text', 'channel'], async (actor, body, signal) => {
    const result = await source.turn(actor, { ...body, signal });
    return { text: result.text, execution: result.execution, observed: { model: result.metadata.model || null } };
  });
  app.use('/api/playground/hermes', router);
  app.locals.agentxResolveOwner = resolveOwner;
}
module.exports = { installPlayground };
