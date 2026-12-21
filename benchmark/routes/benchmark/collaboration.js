'use strict';

// No launch or import over HTTP. Only the admitted Benchmark runner can
// produce an experiment. Keep host, journal and native receipts private.
const router = require('express').Router();
const Run = require('../../models/CollaborationRun');
const { prepareEvaluation, InvalidPlan } = require('../../src/services/collaboration/plan');

const summaryFields = '_id model status createdAt completedAt callsStarted plan.suite plan.seats plan.calls';

router.use('/collaboration', (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});

router.get('/collaboration/plan', (req, res) => {
  try {
    const { suite, seats, tokens, repeats, seed, tasks } = req.query;
    for (const [name, value] of Object.entries(req.query)) {
      if (!['suite', 'seats', 'tokens', 'repeats', 'seed', 'tasks'].includes(name)
          || typeof value !== 'string') throw new InvalidPlan('Invalid collaboration option');
    }
    const optional = x => x === undefined ? undefined : Number(x);
    const { plan } = prepareEvaluation({ suite, seats: optional(seats), tokens: optional(tokens),
      repeats: optional(repeats), seed: optional(seed), tasks: tasks?.split(',') });
    res.json({ status: 'success', data: plan });
  } catch (error) {
    if (error instanceof InvalidPlan) return res.status(400).json({ status: 'error', error: error.message });
    res.status(503).json({ status: 'error', error: 'Collaboration fixtures unavailable' });
  }
});

router.get('/collaboration', async (_req, res) => {
  try {
    const runs = await Run.find().sort({ createdAt: -1 }).limit(25).select(summaryFields).lean();
    res.json({ status: 'success', data: runs });
  } catch {
    res.status(503).json({ status: 'error', error: 'Collaboration history unavailable' });
  }
});

router.get('/collaboration/:id', async (req, res) => {
  try {
    const run = await Run.findById(req.params.id)
      .select('_id model status createdAt completedAt callsStarted controlVersion stopRequestedAt resumeFrom carriedCalls plan contract report').lean();
    if (!run) return res.status(404).json({ status: 'error', error: 'Unknown collaboration run' });
    if (run.status !== 'completed') delete run.report;
    res.json({ status: 'success', data: run });
  } catch {
    res.status(503).json({ status: 'error', error: 'Collaboration run unavailable' });
  }
});

module.exports = router;
