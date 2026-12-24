'use strict';

const express = require('express');
const { ownerOnly } = require('../surfaces/household/family-device');
const { createOrbitLiveState } = require('../src/services/orbitLiveState');

module.exports = function createRouter(options) {
  const router = express.Router();
  const read = createOrbitLiveState(options);
  router.get('/orbits/live', ownerOnly, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (Object.keys(req.query).length) return res.status(400).json({ status: 'error', code: 'INVALID_ORBIT_LIVE_QUERY' });
    try {
      return res.json({ status: 'success', data: await read() });
    } catch {
      return res.status(503).json({ status: 'error', code: 'ORBIT_LIVE_UNAVAILABLE', message: 'Orbit live state is unavailable.' });
    }
  });
  return router;
};
