'use strict';

const { createHash, createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const { loadFrameConfig } = require('../../src/services/photos/photoFrameService');
const COOKIE = 'agentx_frame_screen';
const screen = Symbol('frame screen');
const secret = randomBytes(32);
const sign = nonce => createHmac('sha256', secret).update(nonce).digest('base64url');

// This session cookie only binds a preview to a browser that reached the
// configured frame. A restart invalidates it along with pending previews.
function screenKey(req) {
  const token = req.cookies?.[COOKIE];
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(token)) return null;
  if (!timingSafeEqual(Buffer.from(sign(token.slice(0, 43))), Buffer.from(token.slice(44)))) return null;
  return createHash('sha256').update(token).digest('hex');
}

function screenLookupEnabled(value) {
  return value?.conversationLookupEnabled === true && value.conversationLookupMode === 'frame-only'
    && value.conversationLookupScreens === true;
}

function rememberFrameScreen(req, res) {
  if (req.method !== 'GET' || req.familyDevice || screenKey(req)) return;
  try { if (!screenLookupEnabled(loadFrameConfig())) return; }
  catch { return; }
  const nonce = randomBytes(32).toString('base64url');
  res.cookie(COOKIE, nonce + '.' + sign(nonce), {
    httpOnly: true, sameSite: 'strict', path: '/api',
    secure: req.secure || req.get('x-forwarded-proto') === 'https'
  });
}

// The verified instance pin is a server request property, never a body field.
// An unlocked or unverified device cannot fall back to its old screen cookie.
function pinnedFamilyDevice(device) {
  return Boolean(device?.tokenHash && !device.unverified && !device.unlockedUntil);
}

function framePrincipal(req, browser) {
  if (req.familyDevice || !browser) return req.familyDevice;
  const key = screenKey(req);
  return key ? { [screen]: key } : null;
}

function frameKey(principal) {
  if (pinnedFamilyDevice(principal)) return 'pin:' + principal.tokenHash;
  if (!principal?.[screen]) return null;
  try { return screenLookupEnabled(loadFrameConfig()) ? 'screen:' + principal[screen] : null; }
  catch { return null; }
}

function familyFrameTurn(principal, packId, scopeId) {
  return packId === 'kidx_nestor' && scopeId === 'family' && Boolean(frameKey(principal));
}
module.exports = { pinnedFamilyDevice, familyFrameTurn, frameKey, framePrincipal, rememberFrameScreen, screenLookupEnabled };
