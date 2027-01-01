'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { fetchWithTimeout } = require('./voice/transport');
const cookie = 'agentx_settings';
const duration = 15 * 60 * 1000;
const path = '/api/nerve-center/settings';
const options = { httpOnly: true, sameSite: 'strict', secure: true, path };
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const approvals = () => require('mongoose').connection.db.collection('nerve_settings_approvals');

// For deployments without SuperDad or an external identity provider.
async function approve(id, db = approvals()) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid browser challenge');
  await db.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.insertOne({ _id: id, expiresAt: new Date(Date.now() + duration) });
}

function method(req) {
  if (req.app.locals.agentxResolveOwner) return 'owner';
  if (req.familyDevice) return 'family';
  if (req.app.locals.ownerUnlock?.configured?.()) return 'superdad';
  return 'host';
}

function issuedCookie(res, nonce, maxAge) {
  res.cookie(cookie, nonce, { ...options, maxAge });
}

// Only the configured VoiX transport can supply a transcript. Build the upload
// here so client text, hints and recognition controls never reach the recognizer.
async function voiceUnlock(req, res) {
  if (!Buffer.isBuffer(req.body) || !req.body.length) return res.sendStatus(400);
  const abort = new AbortController();
  const close = () => abort.abort();
  res.once('close', close);
  try {
    const form = new FormData();
    const type = req.get('content-type').split(';')[0].toLowerCase();
    form.append('file', new Blob([req.body], { type }), 'voice.' + type.slice(6));
    form.append('language', 'fr');
    const { response } = await req.app.locals.settingsVoice.upstream.send('/v1/audio/transcriptions',
      (url, limit = Infinity) => fetchWithTimeout(url, {
        method: 'POST', body: form, signal: abort.signal, redirect: 'error'
      }, Math.min(limit, 30000)), { method: 'POST', canRetry: () => !abort.signal.aborted });
    if (!response.ok) return res.sendStatus(503);
    const payload = await response.json();
    if (abort.signal.aborted) return;
    const nonce = crypto.randomBytes(32).toString('hex');
    const answer = await req.app.locals.ownerUnlock.interceptSettings(payload?.data ?? payload, digest(nonce));
    const remaining = Date.parse(answer.until) - Date.now();
    if (!answer.unlocked || !(remaining > 0)) return res.sendStatus(403);
    issuedCookie(res, nonce, remaining);
    res.json({ ok: true, expiresAt: answer.until });
  } catch { if (!abort.signal.aborted) res.sendStatus(503); }
  finally { res.off('close', close); }
}

function registerAccess(router) {
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    if (req.app.locals.agentxProfile !== 'full') return res.sendStatus(403);
    if (req.familyDevice || res.locals.familyDevicePinned) {
      const device = req.familyDevice;
      if (!device?.tokenHash || device.unverified || !(new Date(device.unlockedUntil).getTime() > Date.now())) {
        return res.sendStatus(403);
      }
      res.locals.settingsGrant = { expiresAt: device.unlockedUntil, family: true };
    }
    if (req.method !== 'GET') {
      if (req.get('x-agentx-settings') !== '1' || req.get('sec-fetch-site') && req.get('sec-fetch-site') !== 'same-origin') {
        return res.sendStatus(403);
      }
      try {
        if (req.get('origin') && new URL(req.get('origin')).host !== req.get('host')) return res.sendStatus(403);
      } catch { return res.sendStatus(403); }
      if (req.path !== '/unlock' && !req.is('application/json')) return res.sendStatus(403);
    }
    next();
  });
  router.get('/access', (req, res) => res.json({ method: method(req) }));
  router.post('/access', (req, res) => {
    if (method(req) !== 'host') return res.sendStatus(403);
    const nonce = crypto.randomBytes(32).toString('hex');
    issuedCookie(res, nonce, duration);
    res.json({ challenge: digest(nonce) });
  });
  let active = false, nextAttempt = 0;
  router.post('/unlock', (req, res, next) => {
    if (method(req) !== 'superdad') return res.sendStatus(403);
    if (!req.get('origin') && req.get('sec-fetch-site') !== 'same-origin') return res.sendStatus(403);
    if (!req.is(['audio/webm','audio/mp4','audio/ogg','audio/wav'])) return res.sendStatus(415);
    if (!req.app.locals.settingsVoice) return res.sendStatus(503);
    if (active || nextAttempt > Date.now()) return res.sendStatus(429);
    active = true;
    const release = () => {
      res.off('finish', release); res.off('close', release);
      active = false; nextAttempt = Date.now() + 3000;
    };
    res.once('finish', release); res.once('close', release);
    req.app.locals.settingsVoice.observe(req, res, next);
  }, express.raw({ type: 'audio/*', limit: '2mb', inflate: false }), voiceUnlock);
  router.use(async (req, res, next) => {
    try {
      const resolve = req.app.locals.agentxResolveOwner;
      if (resolve) {
        const actor = await resolve(req);
        if (actor?.verified !== true || actor.role !== 'owner' ||
            typeof actor.ownerId !== 'string' || !actor.ownerId.trim() || actor.ownerId === 'default') return res.sendStatus(403);
      } else if (!res.locals.settingsGrant?.family) {
        const nonce = req.cookies?.[cookie];
        if (!nonce || !/^[a-f0-9]{64}$/.test(nonce)) return res.sendStatus(403);
        const id = digest(nonce);
        if (method(req) === 'superdad') {
          const tokenHash = 'settings:' + id;
          const expiresAt = await req.app.locals.ownerUnlock.activeUntil(tokenHash);
          if (!expiresAt) return res.sendStatus(403);
          res.locals.settingsGrant = { tokenHash, expiresAt };
        } else {
          const grant = await approvals().findOne({ _id: id, expiresAt: { $gt: new Date() } });
          if (!grant) return res.sendStatus(403);
          res.locals.settingsGrant = grant;
        }
      }
      next();
    } catch { res.sendStatus(403); }
  });
  router.get('/session', (_req, res) => res.json({ ok: true }));
  router.post('/lock', async (req, res) => {
    const grant = res.locals.settingsGrant;
    res.clearCookie(cookie, options);
    try {
      if (grant?.family) await req.app.locals.ownerUnlock.relock(req.familyDevice.tokenHash, req.familyDevice.label);
      else if (grant?.tokenHash) await req.app.locals.ownerUnlock.relock(grant.tokenHash, 'Nerve Center');
      else if (grant) await approvals().deleteOne({ _id: grant._id });
      res.json({ ok: true, family: !!grant?.family });
    } catch { res.sendStatus(503); }
  });
}
module.exports = { registerAccess, approve };
