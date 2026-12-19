const express = require('express');
const router = express.Router();
const { handleMcpMessage } = require('../src/services/mcpSkillBus');

// A separate service credential is mandatory even on the trusted LAN.
// Never select the catalogue from caller metadata or request arguments.
router.all('/network', (req, res, next) => {
  const key = process.env.AGENTX_NETWORK_READ_TOKEN;
  const received = Buffer.from(req.get('authorization') || '');
  res.set('Cache-Control', 'private, no-store');
  if (!key || !/^[!-~]{32,256}$/.test(key) || received.length !== key.length + 7 ||
      !require('node:crypto').timingSafeEqual(received, Buffer.from('Bearer ' + key))) {
    return res.sendStatus(403);
  }
  res.locals.networkReader = true;
  next();
});

router.post(['/', '/memory', '/network'], async (req, res) => {
  if (Array.isArray(req.body)) {
    return res.status(400).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Batch JSON-RPC is not supported by this MCP endpoint' },
    });
  }

  try {
    const memory = req.path.replace(/\/$/, '').toLowerCase() === '/memory';
    const profile = res.locals.networkReader ? 'network' : memory ? 'memory' : null;
    const response = profile
      ? await handleMcpMessage(req.body || {}, {}, { profile })
      : await handleMcpMessage(req.body || {});
    if (!response) return res.status(202).end();
    return res.type('application/json').json(response);
  } catch (err) {
    if (err.code === 'UNKNOWN_TOOL') {
      return res.json({ jsonrpc: '2.0', id: req.body.id, error: { code: -32602, message: err.message } });
    }
    return res.status(500).json({
      jsonrpc: '2.0',
      id: req.body?.id ?? null,
      error: { code: -32603, message: err.message || 'Internal error' },
    });
  }
});

router.get(['/', '/memory', '/network'], (_req, res) => {
  res.status(405).set('Allow', 'POST').json({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32000, message: 'SSE stream is not supported; use POST for Streamable HTTP requests' },
  });
});

module.exports = router;
