'use strict';

const assert = require('node:assert/strict');
const sharp = require('sharp');
const preview = async () => ({
  contentType: 'image/jpeg',
  bytes: await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).withMetadata().jpeg().toBuffer()
});
const { randomUUID } = require('node:crypto');
const { conversationGrant } = require('../../src/services/photos/conversationPhotoLibrary');
const { createPhotoFrameService } = require('../../src/services/photos/photoFrameService');

function fixture() {
  const owner = randomUUID(), other = randomUUID();
  const mine = { id: randomUUID(), ownerId: owner, libraryId: null, type: 'IMAGE', originalFileName: 'Triangle.png',
    isTrashed: false, isOffline: false, visibility: 'archive' };
  const partner = { ...mine, ownerId: other, id: randomUUID() };
  const state = { me: owner, direct: mine, grant: { enabled: true, source: 'owner-library', ownerId: owner },
    queries: [], bytes: [] };
  const frame = createPhotoFrameService({ config: () => ({ conversationLookup: state.grant }),
    processingConfig: () => { throw Error('The independent album workflow must not run'); },
    client: { settings: () => ({ enabled: true }), async json(route, { body } = {}) {
      if (route === '/users/me') return { id: state.me };
      if (route === '/assets/' + mine.id) return state.direct;
      assert.equal(route, '/search/metadata'); state.queries.push(body);
      assert.equal(body.filter.albumIds, undefined);
      assert.equal(body.filter.visibility.in.includes('locked'), false);
      return { assets: { items: body.cursor ? [mine] : [partner], nextCursor: body.cursor ? null : 'second' } };
    }, async image(route) { state.bytes.push(route); return preview(); } } });
  return { owner, other, mine, partner, state, frame };
}

test('independent library grant includes an unshared owner upload outside albums; partner rows are skipped', async () => {
  const { state, frame, mine } = fixture();
  const result = await frame.lookup('triangle');
  assert.equal(result.id, mine.id);
  assert.equal(state.queries.length, 2);
  const clean = await frame.conversationImage(result.id, result.grantKey);
  assert.equal(clean.contentType, 'image/png');
  assert.equal((await sharp(clean.bytes).metadata()).exif, undefined);
  assert.equal(state.bytes.length, 1);
});

test('ownership, account and asset eligibility are rechecked at byte delivery', async () => {
  const { owner, other, mine, state, frame } = fixture();
  const { grantKey } = await frame.lookup('triangle');
  for (const invalid of [{ ownerId: other }, { ownerId: null }, { id: randomUUID() }, { isTrashed: true },
    { isOffline: true }, { visibility: 'locked' }, { visibility: undefined }]) {
    state.direct = { ...mine, ...invalid };
    assert.equal(await frame.lookup('triangle'), null);
    await assert.rejects(frame.conversationImage(mine.id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  }
  state.direct = mine;
  state.me = other;
  await assert.rejects(frame.lookup('triangle'), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  await assert.rejects(frame.conversationImage(mine.id, grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  state.me = owner; state.grant.enabled = false;
  await assert.rejects(frame.conversationImage(mine.id, grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  assert.deepEqual(state.bytes, []);
});

test('neither a bare opt-in nor a mixed owner-and-album grant authorizes a library', () => {
  const ownerId = randomUUID(), albumId = randomUUID();
  for (const grant of [{ enabled: true }, { enabled: true, ownerId }, { enabled: true, source: 'owner-library' },
    { enabled: true, source: 'owner-library', ownerId, albumId }, { enabled: true, source: 'unknown', albumId },
    { enabled: true, source: 'owner-library', ownerId, extra: true }]) {
    assert.equal(conversationGrant(grant), null);
  }
  assert.deepEqual(conversationGrant({ enabled: true, albumId }), { enabled: true, albumId });
});

test('hidden uploads require the exact same owner at lookup and delivery', async () => {
  const { mine, other, state, frame } = fixture();
  mine.visibility = 'hidden';
  const { grantKey } = await frame.lookup('triangle');
  assert.equal((await frame.conversationImage(mine.id, grantKey)).contentType, 'image/png');
  state.me = other;
  state.grant.ownerId = other;
  state.direct = { ...mine, ownerId: other };
  await assert.rejects(frame.conversationImage(mine.id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  await assert.rejects(frame.conversationImage(mine.id), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.bytes.length, 1);
});

test('a switched account cannot supply an owner result, even to the same device', async () => {
  const { other, state, frame } = fixture();
  state.me = other;
  await assert.rejects(frame.lookup('triangle'), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  assert.deepEqual(state.queries, []);
});

test('repeated owner cursors do not silently report an empty search', async () => {
  const ownerId = randomUUID();
  const frame = createPhotoFrameService({
    config: () => ({ conversationLookup: { enabled: true, source: 'owner-library', ownerId } }),
    client: { settings: () => ({ enabled: true }), json: async path => path === '/users/me'
      ? { id: ownerId } : { assets: { items: [], nextCursor: 'same' } } }
  });
  await assert.rejects(frame.lookup('triangle'), { code: 'PHOTO_FRAME_INVALID_RESULT' });
});
