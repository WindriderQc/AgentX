'use strict';
const { createHash } = require('node:crypto');
const { selection, readOriginal, assign } = require('../../public/image-lab/blind-review');
const original = '/images/labo/lots/fixture/one.png', second = '/images/labo/lots/fixture/two.png';
const permitted = path => [original, second].includes(path) ? path : '';
const sha256 = createHash('sha256').update('original bytes').digest('hex');
const firstItem = { id: 'one', original, sha256, title: 'private description', model: 'fixture' };
const secondItem = { original: second, src: '/images/labo/preview.png' };
const pair = [firstItem, secondItem];

afterEach(() => jest.restoreAllMocks());

test.each([
  ['identity', '  ', pair],
  ['pair', 'group', [firstItem]],
  ['pair', 'group', [null, secondItem]],
  ['original', 'group', [firstItem, { src: second }]],
  ['original', 'group', [firstItem, { original: 'https://external.invalid/img.png' }]],
  ['hash', 'group', [firstItem, { ...secondItem, sha256: 'short' }]],
  ['hash', 'group', [firstItem, { ...secondItem, sha256: 42 }]],
  ['duplicate', 'group', [firstItem, firstItem]]
])('rejects broken blind selection (%s) before any original fetch', (reason, group, items) => {
  const call = jest.spyOn(globalThis, 'fetch');
  expect(() => selection(group, items, permitted)).toThrow(reason);
  expect(call).not.toHaveBeenCalled();
});

test('only original files and their identities enter a vote, including legacy entries without IDs', async () => {
  const call = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('original bytes', {
    headers: { 'Content-Type': 'image/png' }
  }));
  const source = selection('id', [{ ...firstItem, sha256: sha256.toUpperCase() }, secondItem], permitted);
  const { signal } = new AbortController();
  const loaded = await Promise.all(source.entries.map(entry => readOriginal(entry, signal)));
  expect(call).toHaveBeenCalledWith(second, { mode: 'same-origin', redirect: 'error', cache: 'no-store', signal });
  expect(loaded[0].identity).toEqual({ selection: 'A', itemId: 'one', original, sha256, verifiedAgainstCatalogue: true });
  expect(loaded[1].identity).toEqual({ selection: 'B', itemId: null, original: second, sha256, verifiedAgainstCatalogue: false });
  expect(() => assign(loaded)).toThrow('duplicate');
});

test.each([
  ['original', 404, 'image/png'], ['original', 200, 'text/html'], ['original', 200, 'image/svg+xml'], ['hash', 200, 'image/png']
])('fails a stale or unsuitable original (%s, %i, %s)', async (reason, status, type) => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('other bytes', { status, headers: { 'Content-Type': type } }));
  await expect(readOriginal(selection('review', pair, permitted).entries[0])).rejects.toThrow(reason);
});
