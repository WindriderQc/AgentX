'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { framePrincipal, rememberFrameScreen, familyFrameTurn, pinnedFamilyDevice } = require('../family-frame-access');
const { createFamilyFrameReceipts } = require('../family-frame-receipts');

const GRANT = 'e'.repeat(64);
test('only enabled frame screens bind Family previews and cannot change the browser pin', t => {
  const root = mkdtempSync(join(tmpdir(), 'frame-access-'));
  const previous = process.env.AGENTX_INSTANCE_ROOT;
  t.after(() => {
    if (previous === undefined) delete process.env.AGENTX_INSTANCE_ROOT;
    else process.env.AGENTX_INSTANCE_ROOT = previous;
    rmSync(root, { recursive:true, force:true });
  });
  mkdirSync(join(root, 'config'));
  process.env.AGENTX_INSTANCE_ROOT = root;
  const config = extra => writeFileSync(join(root, 'config/photo-frame.json'), JSON.stringify({
    version:1, originalPathPrefix:'/fixture', conversationLookupEnabled:true,
    conversationLookupMode:'frame-only', conversationLookupScreens:true, ...extra
  }));
  const req = { method:'GET', cookies:{}, get:name => name === 'x-forwarded-proto' ? 'https' : undefined };
  const res = { cookie(name, value, options) {
    assert.deepEqual(options, { path:'/api', sameSite:'strict', secure:true, httpOnly:true });
    assert.equal(name, 'agentx_frame_screen');
    req.cookies[name] = value;
  } };
  for (const disabled of [{ conversationLookupEnabled:false }, { conversationLookupMode:undefined },
    { conversationLookupScreens:undefined }, { conversationLookupScreens:'true' }]) {
    config(disabled);
    rememberFrameScreen(req, res);
    assert.deepEqual(req.cookies, {});
  }
  config();
  rememberFrameScreen(req, res);
  assert.equal(req.familyDevice, undefined);
  const principal = framePrincipal(req, true);
  assert.equal(pinnedFamilyDevice(principal), false);
  assert.equal(familyFrameTurn(principal, 'kidx_nestor', 'family'), true);
  assert.equal(familyFrameTurn(principal, 'kidx_nestor', 'personal'), false);
  assert.equal(familyFrameTurn(principal, 'personal_operator', 'family'), false);
  const receipts = createFamilyFrameReceipts();
  const receipt = receipts.issue(principal, 'family-session', 'asset', GRANT).split('/').at(-2);
  const value = req.cookies.agentx_frame_screen;
  const forged = (value.startsWith('A') ? 'B' : 'A') + value.slice(1);
  for (const device of [framePrincipal(req, false),
    framePrincipal({ body:{ ...req.cookies, tokenHash:'other' } }, true),
    framePrincipal({ cookies:{ agentx_frame_screen:forged } }, true),
    framePrincipal({ ...req, familyDevice:{ tokenHash:'pin', unverified:true } }, true),
    framePrincipal({ ...req, familyDevice:{ tokenHash:'pin', unlockedUntil:new Date() } }, true)]) {
    assert.equal(receipts.issue(device, 'family-session', 'asset', GRANT), null);
    assert.equal(receipts.claim(device, receipt), null);
  }
  assert.equal(receipts.claim(framePrincipal({ ...req, familyDevice:{ tokenHash:'pin' } }, true), receipt), null);
  assert.deepEqual(receipts.claim(framePrincipal(req, true), receipt), { sessionId:'family-session', assetId:'asset', grantKey:GRANT });
  config({conversationLookupScreens:false});
  assert.equal(receipts.claim(principal, receipt), null);
  assert.equal(receipts.issue(principal, 'family-session', 'asset', GRANT), null);
});
