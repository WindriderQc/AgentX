'use strict';

const express = require('express');
const family = require('../src/services/images/familyVisuals');

// Read-only projection for the Family surface. Do not mount Workshop handlers
// here. Errors never carry a private ID, original filename or library receipt.
function createRouter() {
  const router = express.Router();
  // Leave the existing Household /file and /generated routes to their owner.
  const mediaPath = '/:id/:version/:use/:part';
  const privateResponse = res => {
    res.set('Cache-Control', 'private, no-store').set('X-Content-Type-Options', 'nosniff')
      .set('Cross-Origin-Resource-Policy', 'same-origin');
    return res;
  };
  const unavailable = (res, status) => privateResponse(res).status(status).json({ ok: false, code: 'FAMILY_VISUAL_UNAVAILABLE' });
  router.get('/', async (req, res) => {
    if (Object.keys(req.query).some(k => k !== 'use' && k !== 'q')) return unavailable(res, 400);
    try {
      const items = await family.list(req.query.use, req.query.q);
      privateResponse(res).json({ ok: true, items });
    } catch (err) {
      unavailable(res, err.code === 'VISUAL_INVALID' ? 400 : 503);
    }
  });
  router.get(mediaPath, async (req, res) => {
    const { id, version, use, part } = req.params;
    if (!['image', 'thumbnail'].includes(part) || Object.keys(req.query).length) return unavailable(res, 404);
    try {
      const bytes = await family.image(id, version, use, part === 'thumbnail');
      privateResponse(res).type('png').send(bytes);
    } catch (err) {
      unavailable(res, [400, 404].includes(err.statusCode) ? 404 : 503);
    }
  });
  router.all(['/', mediaPath], (_req, res) => unavailable(res, 404));
  router.use((err, _req, res, _next) => unavailable(res, err instanceof URIError ? 404 : 503));
  return router;
}

module.exports = { createRouter };
