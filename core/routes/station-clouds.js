'use strict';

const express = require('express');
const { ownerOnly } = require('../surfaces/household/family-device');
const { createCloudReader } = require('../src/services/stationClouds');

module.exports = function createRouter(options) {
  const router = express.Router();
  const read = createCloudReader(options);
  const serve = metadata => async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (Object.keys(req.query).length) return res.status(400).json({ status: 'error', code: 'INVALID_CLOUDS_QUERY' });
    const map = await read();
    if (!map) return res.status(503).json({
      status: 'error', code: 'STATION_CLOUDS_UNAVAILABLE', message: 'Carte des nuages indisponible.'
    });
    if (metadata) return res.json({ status: 'success', data: map.meta });
    res.set('X-Clouds-Acquired-At', map.meta.acquiredAt);
    res.set('X-Content-Type-Options', 'nosniff');
    return res.type(map.meta.mimeType).send(map.bytes);
  };
  router.get('/clouds', ownerOnly, serve(false));
  router.get('/clouds/meta', ownerOnly, serve(true));
  return router;
};
