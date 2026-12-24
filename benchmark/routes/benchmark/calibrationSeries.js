'use strict';

const router = require('express').Router();
const { startSeries, readSeries, reconcileSeries } = require('../../src/services/benchmark/calibrationSeries');
const { planPlacement, nextSlices } = require('../../src/services/benchmark/calibrationPlacement');
const logger = require('../../config/logger');

function json(handler) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const data = await handler(req);
            const accepted = req.method === 'POST' && ['running', 'publishing'].includes(data.state);
            return res.status(accepted ? 202 : 200).json({ status: 'success', data });
        } catch (err) {
            const known = /^CALIBRATION_[A-Z_]+$/.test(err.code) && err.statusCode;
            if (!known) logger.error('Judge calibration series unavailable', { name: err.name });
            const code = known ? err.code : 'CALIBRATION_UNAVAILABLE';
            return res.status(known ? err.statusCode : 503).json({ status: 'error', code, error: code });
        }
    };
}

router.post('/judge/calibration-series', json(req => startSeries(req.body)));
router.post('/judge/calibration-series/plan', json(req => planPlacement(req.body)));
router.post('/judge/calibration-series/next', json(req => nextSlices(req.body)));
router.post('/judge/calibration-series/reconcile', json(req => reconcileSeries(req.body)));
router.get('/judge/calibration-series/:seriesId', json(req => readSeries(req.params.seriesId)));
module.exports = router;
