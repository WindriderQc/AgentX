'use strict';
const { createPhotoMediaBrowse, currentHash } = require('../../src/services/photos/photoMediaBrowse');
const root = '/mnt/media/images', sha = i => i.toString(16).padStart(64,'0');
const record = (relative, body = {}) => ({path:root+'/'+relative, size:100, mtime:123, hash_fingerprint:'100:123', ...body});
function fixture(files, rows = [], groups = [], changes = {}) {
  const lean = jest.fn(async () => rows);
  const find = jest.fn(() => ({maxTimeMS: () => ({lean})}));
  const read = jest.fn(async () => ({ response:{ok:true}, body:{data:{files,pagination:{total:24962}}} }));
  const browse = createPhotoMediaBrowse({ config:() => ({ libraryId:'library', imageIndexRoot:root }), cards:{find},
    folders:{groups:async () => groups}, excluded:() => [sha(1)], previewLink:relative=>relative.endsWith('.nef')?'':'/preview?path='+encodeURIComponent(relative), read, ...changes });
  return {browse, find, read};
}
test('indexed photos are visible even without AgentX cards; stale hashes are not credited',async()=>{
  const { browse, find, read } = fixture([
    record('Famille/a.jpg',{sha256:sha(2)}),record('Famille/b.jpeg',{sha256:sha(3)}),
    record('Raw/c.nef'),record('Famille/d.jpg',{sha256:sha(2),hash_fingerprint:'100:122'}),
  ], [{_id:sha(2),assetId:'a-2',analysis:{state:'completed',card:{proposal:{description:'stored'}}}}]);
  const data = await browse({page:4,search:' Famille '});
  const [route, options] = read.mock.calls[0], q = new URLSearchParams(options.query);
  expect(route).toBe('/api/v1/storage/files/browse');
  expect([q.get('root'),q.get('page'),q.get('limit'),q.get('search')]).toEqual([root,'4','36','Famille']);
  expect(find.mock.calls[0][0]).toMatchObject({_id:{$in:[sha(2),sha(3)]},libraryId:'library'});
  expect(data.total).toBe(24962);
  expect(data.results.map(x=>x.state)).toEqual(['analyzed','pending','identity-unconfirmed','identity-unconfirmed']);
  expect(data.results[0]).toMatchObject({thumbnail:'/api/photos/assets/a-2/thumbnail',directory:'Famille'});
  expect(data.results[2].preview).toBe('');
  expect(currentHash(record('a.jpg',{sha256:sha(3),mtime:124}))).toBe('');
});
test('reject scope escapes, hidden source groups and indexed Spotify copies', async()=>{
  const group = sha(5);
  const {browse} = fixture([
    record('Moved/album.jpg',{sha256:sha(1),hash_fingerprint:'stale'}),
    record('Backup/com.spotify.music/files/a.jpg'),
    record('../images-secret/a.jpg'), record('fake.mp4'), record('a.jpg',{path:root+'-old/a.jpg'}),
    record('My/folder-hidden.jpg',{sha256:sha(9)}), record('Vacation/winner.jpg',{sha256:sha(3)}),
  ], [{_id:sha(9), projection:{relativePath:'f'.repeat(36)+'/'+group+'/x.jpg'}}], [group]);
  const data = await browse();
  expect(data.results.map(x=>x.name)).toEqual(['winner.jpg']);
  expect(data.results[0].preview).toContain('path=Vacation%2Fwinner.jpg');
  expect(JSON.stringify(data)).not.toContain(sha(3));
});

test('unavailable data is not an empty list; bounds apply before touching a source',async()=>{
  const {browse, read} = fixture([]);
  await expect(browse({page:Infinity})).rejects.toMatchObject({code:'INVALID_MEDIA_QUERY'});
  expect(read).not.toHaveBeenCalled();
  read.mockRejectedValueOnce(Error());
  await expect(browse()).resolves.toEqual({state:'unavailable'});
});
