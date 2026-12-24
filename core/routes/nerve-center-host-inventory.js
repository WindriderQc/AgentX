'use strict';

const express = require('express');
const { ownerOnly } = require('../surfaces/household/family-device');
const { createHostInventory } = require('../src/services/hostInventory');

module.exports = function createRouter(options) {
  const router = express.Router();
  const read = createHostInventory(options);
  router.get('/inventory/live', ownerOnly, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (Object.keys(req.query).length) return res.status(400).json({ status: 'error', code: 'INVALID_HOST_INVENTORY_QUERY' });
    try {
      return res.json({ ok: true, status: 'success', data: await read() });
    } catch (error) {
      return res.status(503).json({ status: 'error', code: /^HOST_INVENTORY_/.test(error.code) ? error.code : 'HOST_INVENTORY_UNAVAILABLE',
        message: 'Host inventory is unavailable.' });
    }
  });
  return router;
};
