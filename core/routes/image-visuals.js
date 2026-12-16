'use strict';

const express = require('express');
const visuals = require('../src/services/images/visualLibrary');
const family = require('../src/services/images/familyVisuals');

function createRouter() {
  const router = express.Router();
  const handle = operation => async (req, res) => {
    res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff');
    try {
      await operation(req, res);
    } catch (err) {
      const known = err.statusCode && typeof err.code === 'string' && err.code.startsWith('VISUAL_');
      res.status(known ? err.statusCode : 503).json({ ok: false,
        code: known ? err.code : 'VISUAL_UNAVAILABLE',
        ...(err.code === 'VISUAL_DUPLICATE' && err.existing && { existing: err.existing }),
        message: known ? err.message : 'The visual library is temporarily unavailable. Retry this request.' });
    }
  };
  router.get('/', handle(async (req, res) => res.json({ ok: true, ...await visuals.list(req.query) })));
  const write = action => handle(async (req, res) => {
    if (!req.is('application/json')) {
      return res.status(415).json({ ok: false, code: 'VISUAL_INVALID', message: 'Send a JSON request.' });
    }
    if (action === 'family') {
      return res.json({ ok: true, share: await family.save(req.params.id, req.body) });
    }
    const item = await visuals.save(action, req.params.id, req.body);
    res.status(action === 'archive' ? 200 : 201).json({ ok: true, item });
  });
  router.post('/', write('create'));
  router.post('/:id/versions', write('version'));
  router.post('/:id/archive', write('archive'));
  router.get('/:id/family', handle(async (req, res) => {
    res.json({ ok: true, share: await family.status(req.params.id) });
  }));
  router.post('/:id/family', write('family'));
  for (const action of ['preview', 'current']) {
    router.get('/:id/family/' + action + '/:version', handle(async (req, res) => {
      const bytes = await family[action](req.params.id, req.params.version);
      res.type('png').send(bytes);
    }));
  }
  const image = thumbnail => handle(async (req, res) => {
    const { mime, bytes } = await visuals.image(req.params.id, req.params.version, thumbnail);
    res.set('Content-Type', mime).send(bytes);
  });
  router.get('/:id/versions/:version/image', image(false));
  router.get('/:id/versions/:version/thumbnail', image(true));
  return router;
}

module.exports = { createRouter };
