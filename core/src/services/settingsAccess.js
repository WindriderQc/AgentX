'use strict';

// The LAN and the SuperDad badge are not proof of a human principal.
// A trusted deployment can supply the same verified owner resolver as Playground.
// Otherwise the local operator explicitly approves one browser for this console.
const crypto = require('node:crypto');
const cookie = 'agentx_settings';
const duration = 15 * 60 * 1000;
const path = '/api/nerve-center/settings';
const options = { httpOnly: true, sameSite: 'strict', secure: true, path };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const approvals = () => require('mongoose').connection.db.collection('nerve_settings_approvals');

async function approve(id, db = approvals()) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid browser challenge');
  await db.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.insertOne({ _id: id, expiresAt: new Date(Date.now() + duration) });
}

function registerAccess(router) {
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.app.locals.agentxProfile !== 'full' || req.familyDevice || res.locals.familyDevicePinned) return res.sendStatus(403);
    if (req.method !== 'GET' && (!req.is('application/json') || req.get('x-agentx-settings') !== '1'
        || req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin')) return res.sendStatus(403);
    if (req.method !== 'GET' && req.get('origin')) {
      try {
        if (new URL(req.get('origin')).host !== req.get('host')) return res.sendStatus(403);
      } catch { return res.sendStatus(403); }
    }
    next();
  });
  router.post('/access', (req, res) => {
    if (req.app.locals.agentxResolveOwner) return res.sendStatus(403);
    const nonce = crypto.randomBytes(32).toString('hex');
    res.cookie(cookie, nonce, { ...options, maxAge: duration });
    res.json({ challenge: digest(nonce) });
  });
  router.use(async (req, res, next) => {
    try {
      const resolve = req.app.locals.agentxResolveOwner;
      if (resolve) {
        const actor = await resolve(req);
        if (actor?.verified !== true || actor.role !== 'owner' ||
            typeof actor.ownerId !== 'string' || !actor.ownerId.trim() || actor.ownerId === 'default') return res.sendStatus(403);
      } else {
        const nonce = req.cookies?.[cookie];
        if (!nonce || !/^[a-f0-9]{64}$/.test(nonce)) return res.sendStatus(403);
        const id = digest(nonce);
        const grant = await approvals().findOne({ _id: id, expiresAt: { $gt: new Date() } });
        if (!grant) return res.sendStatus(403);
        res.locals.settingsGrant = grant;
      }
      next();
    } catch { res.sendStatus(403); }
  });
  router.post('/lock', async (_req, res) => {
    const grant = res.locals.settingsGrant;
    res.clearCookie(cookie, options);
    try {
      if (grant) await approvals().deleteOne({ _id: grant._id });
      res.json({ ok: true });
    } catch { res.sendStatus(503); }
  });
}
module.exports = { registerAccess, approve };
