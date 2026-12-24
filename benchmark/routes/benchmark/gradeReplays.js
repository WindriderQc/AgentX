'use strict';

const router = require('express').Router();
const { startReplay, readReplay, reconcileReplay } = require('../../src/services/benchmark/gradeReplayJobs');
const { comparison } = require('../../src/services/benchmark/gradeReplayComparison');
const { check, requestIdPattern } = require('../../src/services/benchmark/gradeReplayRequest');
const logger = require('../../config/logger');

function json(handler) {
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const data = await handler(req);
            return res.status(req.method === 'POST' && data.state === 'running' ? 202 : 200)
                .json({ status: 'success', data });
        } catch (err) {
            const known = typeof err.code === 'string' && /^REPLAY_[A-Z_]+$/.test(err.code) && err.statusCode;
            if (!known) logger.error('Historical grade replay request failed', { name: err.name });
            const code = known ? err.code : 'REPLAY_UNAVAILABLE';
            return res.status(known ? err.statusCode : 503).json({ status: 'error', code, error: code });
        }
    };
}

router.post('/grade-replays', json(req => startReplay(req.body)));
router.post('/grade-replays/reconcile', json(req => reconcileReplay(req.body)));
router.get('/grade-replays/comparison', json(() => comparison()));
router.get('/grade-replays/judge-profile/:seriesId', json(req =>
    require('../../src/services/benchmark/replayJudgeProfile').replayJudgeProfile(req.params.seriesId)));
router.get('/grade-replays/:requestId', json(req => {
    check(requestIdPattern.test(req.params.requestId));
    return readReplay(req.params.requestId);
}));

module.exports = router;
