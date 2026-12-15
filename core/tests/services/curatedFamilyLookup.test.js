'use strict';

const assert = require('node:assert/strict');
const sharp = require('sharp');
const preview = async () => ({
  contentType: 'image/jpeg',
  bytes: await sharp({ create: { width: 10, height: 10, channels: 3, background: 'red' } }).withMetadata().jpeg().toBuffer()
});
const { createPhotoFrameService } = require('../../src/services/photos/photoFrameService');
const uuid = n => '10000000-0000-0000-0000-00000000000' + n;
const photo = (id, fields) => ({
  id, type: 'IMAGE', visibility: 'timeline', isOffline: false, isTrashed: false, libraryId: uuid(2), originalFileName: 'renard.jpg',
  originalPath: '/fake/frame/renard.jpg', tags: [], ...fields
});

function fixture() {
  const state = { config: { source: 'directory-and-album', prefix: '/fake/frame', albumId: uuid(8),
    conversationLookup: { enabled: true, albumId: uuid(1) } },
    row: photo(uuid(4)), privateLibraryId: uuid(3), album: new Set([uuid(4)]), calls: [], images: [] };
  const frame = createPhotoFrameService({
    config: () => state.config, processingConfig: () => ({ libraryId: state.privateLibraryId }),
    client: { settings: () => ({ enabled: true }),
      async json(route, { body } = {}) {
        if (route.startsWith('/assets/')) return state.directRow || state.row;
        if (route === '/search/random') { state.frameFilter = body.filter; return state.row ? [state.row] : []; }
        assert.equal(route, '/search/metadata'); assert.equal(body.size, 1);
        const q = body.filter;
        const { row } = state;
        state.calls.push(q);
        if (q.id && !state.album.has(q.id.eq)) return { assets: { items: [] } };
        return { assets: { items: row ? [row] : [] } };
      },
      async image(route) { state.images.push(route); state.onImage?.(); return preview(); }
    }
  });
  return { state, frame };
}

test('search and delivery keep curated scope and suppress private ingest, pending and unrelated candidates', async () => {
  const { state, frame } = fixture();
  const { id, grantKey } = await frame.lookup('renard');
  assert.equal(id, uuid(4));
  assert.equal((await frame.conversationImage(id, grantKey)).contentType, 'image/png');
  assert.deepEqual(state.calls[0].albumIds, { any: [uuid(1)] });
  assert.deepEqual(state.calls[0].libraryId, { ne: uuid(3) });
  assert.deepEqual(state.calls[2].albumIds, { any: [uuid(1)] });
  assert.deepEqual(state.calls[2].libraryId, { ne: uuid(3) });
  for (const fields of [{ libraryId: uuid(3) }, { visibility: 'hidden' }, { isTrashed: true }, { isOffline: true }, { tags: [{ value: 'AgentX/Relecture/à relire' }] }, { tags: undefined },
    { tags: [{ value: '  AGENTX/RELECTURE/a   relire  ' }] }, { libraryId: '' }, { libraryId: 'not a UUID' },
    { libraryId: undefined }, { isOffline: undefined }, { isTrashed: undefined },
    { isOffline: 0 }, { isTrashed: 0 }]) {
    state.row = photo(uuid(4), fields);
    assert.equal(await frame.lookup('renard'), null);
    await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTOS_NOT_FOUND' });
  }
  state.row = photo(uuid(5));
  assert.equal(await frame.lookup('renard'), null, 'matching path alone cannot authorize album lookup');
  await assert.rejects(frame.conversationImage(uuid(5), grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.images.length, 1);
});

test('revocation between lookup and rendering fails, and broad or inferred opt-in never queries', async () => {
  const { state, frame } = fixture();
  const { grantKey } = await frame.lookup('renard');
  state.album.clear();
  await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.images.length, 0);
  for (const override of [{ conversationLookup: undefined }, { conversationLookup: { albumId: uuid(1) } },
    { conversationLookup: { enabled: true } }, { conversationLookup: { enabled: false, albumId: uuid(1) } }]) {
    const other = fixture();
    Object.assign(other.state.config, override);
    await assert.rejects(other.frame.lookup('renard'), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
    await assert.rejects(other.frame.conversationImage(uuid(4), grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
    assert.equal(other.state.calls.length, 0);
  }
});

test('the visible reply authorizes only the Family turn and never uses Web or filename in the card', async () => {
  const { reply } = require('../../surfaces/household/family-picture-lookup');
  const { familyFrameTurn } = require('../../surfaces/household/family-frame-access');
  const { frame, state } = fixture();
  const verified = { tokenHash: 'synthetic-pinned-device' };
  const ask = async (text, device, packId = 'kidx_nestor', scopeId = 'family') => reply({
    text, language: 'fr', turnId: 'synthetic', signal: new AbortController().signal,
    visuals: { sources: () => { throw Error('must not use Web'); } },
    frameAllowed: familyFrameTurn(device, packId, scopeId), frame: () => frame, issueFrameImage: () => '/api/photos/frame/lookup/synthetic-receipt/image'
  });
  const question = 'Montre-moi une photo de renard dans nos photos.';
  for (const [device, pack, scope] of [
    [undefined], [{ ...verified, unverified: true }], [{ ...verified, unlockedUntil: new Date() }],
    [verified, 'personal_operator', 'family'], [verified, 'kidx_nestor', 'personal']
  ]) {
    const refused = await ask(question, device, pack, scope);
    assert.match(refused.text, /pas accessible/); assert.deepEqual(refused.display, []);
  }
  assert.match((await ask('Montre-moi une photo de renard dans nos médias.', verified)).text, /pas accessible/);
  assert.equal(state.calls.length, 0);
  const found = await ask(question, verified);
  assert.match(found.text, /trouvé une photo/);
  assert.equal(found.display[0].image.url, '/api/photos/frame/lookup/synthetic-receipt/image');
  assert.doesNotMatch(JSON.stringify(found.display), /renard|libraryId|grantKey|\/fake/);
  state.row = null;
  assert.match((await ask(question, verified)).text, /pas trouvé/);
});

test('the shared preview route checks device, session, selection and current membership', async () => {
  const app = require('express')();
  const request = require('supertest')(app);
  const { frame, state } = fixture();
  const { familyFrameReceipts } = require('../../surfaces/household/family-frame-receipts');
  const session = { sessionId: 'synthetic-session', status: 'active', scopeId: 'family', packId: 'kidx_nestor' };
  const pin = { tokenHash: 'synthetic-one' };
  let device;
  app.use((req, _res, next) => { req.familyDevice = device; next(); });
  app.use('/api/photos', require('../../routes/photos').createPhotoRoutes({ service: {}, frame, readFrameSession: async () => session }));
  const { id, grantKey } = await frame.lookup('renard');
  const url = familyFrameReceipts.issue(pin, session.sessionId, id, grantKey);
  for (const other of [undefined, { ...pin, unverified: true }, { tokenHash: 'synthetic-two' }]) {
    device = other;
    await request.get(url).expect(404);
  }
  device = pin;
  session.scopeId = 'personal';
  await request.get(url).expect(404);
  session.scopeId = 'family';
  await request.get(url).expect(200).expect('Content-Type', 'image/png');
  const old = state.config.conversationLookup;
  state.config.conversationLookup = { ...old, albumId: uuid(9) };
  await request.get(url).expect(404);
  state.config.conversationLookup = old;
  state.directRow = photo(uuid(4), { visibility: 'hidden' });
  await request.get(url).expect(404);
  state.directRow = null;
  state.album.delete(uuid(4));
  await request.get(url).expect(404);
  assert.equal(state.images.length, 1);
});

test('frame keeps both its sources while conversation uses only its separate appointed album', async () => {
  const { state, frame } = fixture();
  assert.equal((await frame.next()).id, uuid(4));
  assert.deepEqual(state.frameFilter.or, [
    { originalPath: { startsWith: '/fake/frame/' } }, { albumIds: { any: [uuid(8)] } }
  ]);
  const { id, grantKey } = await frame.lookup('renard');
  assert.equal(id, uuid(4));
  assert.equal((await frame.conversationImage(id, grantKey)).contentType, 'image/png');
  assert.ok(state.calls.every(filter => !filter.originalPath && !filter.or && filter.albumIds.any[0] === uuid(1)));
  state.config.conversationLookup = { enabled: false, albumId: uuid(1) };
  const calls = state.calls.length;
  await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  assert.equal(state.calls.length, calls);
  assert.equal((await frame.next()).id, uuid(4));
});

test('invalid conversation opt-in in the instance file leaves valid mixed frame settings intact', () => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { loadFrameConfig } = require('../../src/services/photos/photoFrameService');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'synthetic-frame-grant-'));
  try {
    fs.mkdirSync(path.join(root, 'config'));
    const file = path.join(root, 'config/photo-frame.json');
    const frame = { version: 1, source: 'directory-and-album', originalPathPrefix: '/fake/frame', albumId: uuid(8) };
    for (const grant of [undefined, true, { enabled: true }, { enabled: true, albumId: 'not-a-uuid' }]) {
      fs.writeFileSync(file, JSON.stringify({ ...frame, conversationLookup: grant }));
      const parsed = loadFrameConfig({ AGENTX_INSTANCE_ROOT: root });
      assert.equal(parsed.source, frame.source);
      assert.equal(parsed.albumId, frame.albumId);
      assert.equal(parsed.conversationLookup, undefined);
    }
    fs.writeFileSync(file, JSON.stringify({ ...frame, conversationLookup: { enabled: true, albumId: uuid(1) } }));
    const parsed = loadFrameConfig({ AGENTX_INSTANCE_ROOT: root });
    assert.deepEqual(parsed.conversationLookup, { enabled: true, albumId: uuid(1) });
    assert.equal(parsed.albumId, frame.albumId);
    for (const conversationLookupEnabled of [false, true, 'true']) {
      fs.writeFileSync(file, JSON.stringify({ ...frame, conversationLookupEnabled, conversationLookup: { enabled: true, albumId: uuid(1) } }));
      const mixed = loadFrameConfig({ AGENTX_INSTANCE_ROOT: root });
      assert.equal(mixed.conversationLookup, undefined);
      assert.equal(mixed.conversationLookupEnabled, undefined);
      assert.equal(mixed.albumId, frame.albumId);
    }
  } finally { fs.rmSync(root, { recursive: true }); }
});


test('a missing private-library designation is a closed gate before any provider call', async () => {
  const { state, frame } = fixture();
  const grantKey = 'c'.repeat(64);
  state.privateLibraryId = undefined;
  await assert.rejects(frame.lookup('renard'), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  assert.equal(state.calls.length, 0);
  assert.equal(state.images.length, 0);
});

test('UUIDs compare canonically, excluding private library even when provider varies case', async () => {
  const { state, frame } = fixture();
  const privateId = 'DC5D46C0-7761-49B2-90A9-535CC811E29A';
  state.privateLibraryId = privateId;
  const { grantKey } = await frame.lookup('renard');
  state.row = photo(uuid(4), { libraryId: privateId.toLowerCase() });
  assert.equal(await frame.lookup('renard'), null);
  await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.calls.at(-1).libraryId.ne, privateId.toLowerCase());
  state.privateLibraryId = privateId.toLowerCase();
  state.row = photo(uuid(4), { libraryId: privateId });
  assert.equal(await frame.lookup('renard'), null);
  await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTOS_NOT_FOUND' });
  for (const invalid of ['', 'bogus', 42]) {
    state.privateLibraryId = invalid;
    await assert.rejects(frame.lookup('renard'), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
    await assert.rejects(frame.conversationImage(uuid(4), grantKey), { code: 'PHOTO_FRAME_NOT_CONFIGURED' });
  }
});

test('a stale filename index cannot return a photo no longer matching the lookup', async () => {
  const { state, frame } = fixture();
  state.directRow = photo(uuid(4), { originalFileName: 'hibou.jpg' });
  assert.equal(await frame.lookup('renard'), null);
  assert.equal(state.images.length, 0);
  state.directRow = null;
  assert.equal((await frame.lookup('renard')).id, uuid(4));
});

test('neither an album change nor a change of grant mode can reuse a receipt', async () => {
  const { state, frame } = fixture();
  const { id, grantKey } = await frame.lookup('renard');
  const original = state.config.conversationLookup;
  const calls = state.calls.length;
  for (const next of [
    { conversationLookup: { ...original, albumId: uuid(5) } },
    { conversationLookup: { enabled: true, source: 'owner-library', ownerId: uuid(5) } },
    { conversationLookupEnabled: true, source: 'album', albumId: original.albumId, prefix: '/fake/frame' },
  ]) {
    state.config = next;
    await assert.rejects(frame.conversationImage(id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  }
  state.config = { conversationLookup: original };
  state.privateLibraryId = uuid(9);
  await assert.rejects(frame.conversationImage(id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.calls.length, calls);
  assert.deepEqual(state.images, []);
});

test('a grant change while fetching the preview prevents delivery', async () => {
  const { state, frame } = fixture();
  const { id, grantKey } = await frame.lookup('renard');
  state.onImage = () => { state.config.conversationLookup.albumId = uuid(9); };
  await assert.rejects(frame.conversationImage(id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.equal(state.images.length, 1);
});

test('a frame receipt cannot switch to a broader directory or owner library', async () => {
  const { state, frame } = fixture();
  delete state.config.conversationLookup;
  state.config.conversationLookupEnabled = true;
  const { id, grantKey } = await frame.lookup('renard');
  state.config.prefix = '/fake';
  await assert.rejects(frame.conversationImage(id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  state.config = { conversationLookup: { enabled: true, source: 'owner-library', ownerId: uuid(5) } };
  await assert.rejects(frame.conversationImage(id, grantKey), { code: 'PHOTOS_NOT_FOUND' });
  assert.deepEqual(state.images, []);
});
