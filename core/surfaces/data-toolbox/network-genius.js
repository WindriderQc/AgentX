'use strict';

const path = require('node:path');
const { selectRoute } = require('../../src/services/agentConsultationRoutes');

const uuid = id => typeof id === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
const record = id => typeof id === 'string' && /^[\da-f]{24}$/.test(id);
function binding(env) {
  if (!env.AGENTX_NETWORK_READER || !env.AGENTX_NETWORK_READ_TOKEN) return null;
  try {
    const route = selectRoute(env, env.AGENTX_NETWORK_READER);
    if (route.names && route.runtime === 'hermes' && route.access === 'read' && route.configured) return route;
  } catch { /* Never expose configuration failures or fall back to another reader. */ }
  return null;
}

function register({ app, express, env = process.env, operate, alerts }) {
  // Core registers Household's device gate before the full-profile Toolbox.
  const owner = (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    return require('../household/family-device').ownerOnly(req, res, next);
  };
  app.get('/network-genius', owner, require('../../src/ui/productShell').surfacePage(app,
    path.join(__dirname, 'public', 'network-genius.html'), { activePage: 'network-genius' }));
  const api = express.Router();
  api.get('/reader', (_req, res) => {
    const route = binding(env);
    res.json({ available: !!route, name: route?.names?.[0] || null });
  });
  api.get('/alerts', async (_req, res) => {
    try {
      const rows = await (alerts || require('../../models/Alert')).find({
        status: { $in: ['active', 'acknowledged'] },
        ruleId: { $in: ['network-collector-unavailable', 'network-new-device'] }
      }, 'ruleId status lastOccurrence context.additionalData.scannerId context.additionalData.mac')
        .sort({ lastOccurrence: -1 }).limit(51).lean();
      res.json({ truncated: rows.length > 50, alerts: rows.slice(0, 50).map(row => ({
        type: row.ruleId, status: row.status, at: row.lastOccurrence,
        scanner: row.context?.additionalData?.scannerId, mac: row.context?.additionalData?.mac
      })) });
    } catch { res.status(503).json({ error: 'ALERTS_UNAVAILABLE' }); }
  });

  // A bounded, fixed-purpose adapter to the same direct-reader conversations
  // used by personal Nestor. A status request can never dispatch a new turn.
  api.post('/chat', async (req, res) => {
    if (!req.is('application/json')) return res.sendStatus(415);
    const route = binding(env);
    if (!route) return res.status(503).json({ error: 'READER_UNAVAILABLE' });
    const { action, requestId, threadId, deviceId, text } = req.body || {};
    if (!uuid(threadId) || !uuid(requestId) || !['request', 'status'].includes(action) ||
        (deviceId != null && !record(deviceId)) ||
        (action === 'request' && (typeof text !== 'string' || !text.trim() || text.length > 2000))) {
      return res.status(400).json({ error: 'INVALID_QUESTION' });
    }
    const direct = { sessionId: 'network-genius/' + threadId + '/' + (deviceId || 'overview'), routeId: route.routeId };
    const input = { action, requestId };
    if (action === 'request') {
      input.member = route.member;
      input.question = (deviceId ? 'Fiche Data sélectionnée (identifiant exact) ' + deviceId + '\n' : '') + text.trim();
    }
    try {
      const call = operate || require('../../src/services/agentConsultationService').operate;
      const result = await call(input, direct);
      if (result.member !== route.member || result.runtime !== 'hermes' || result.access !== 'read' ||
          result.requestId !== requestId.toLowerCase()) throw new Error('Invalid binding');
      if (result.state === 'completed' && result.runId && result.answer) {
        return res.json({ state: 'completed', answer: result.answer });
      }
      if (['received', 'dispatching', 'running'].includes(result.state)) return res.status(202).json({ state: 'pending' });
      return res.status(409).json({ error: 'UNCONFIRMED' });
    } catch (error) {
      const status = error.code === 'CONSULTATION_NOT_FOUND' ? 404 : error.code === 'CONSULTATION_ID_CONFLICT' ? 409 : 503;
      res.status(status).json({ error: 'UNCONFIRMED' });
    }
  });
  app.use('/api/network-genius', owner, api);
}

module.exports = { register, binding };
