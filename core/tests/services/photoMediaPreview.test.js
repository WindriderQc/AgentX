'use strict';
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const {createHash} = require('node:crypto');
const {createPhotoMediaPreview} = require('../../src/services/photos/photoMediaPreview');
const JPG = require('sharp');
const root = '/mnt/media/images', group = 'b'.repeat(64);
let dir, raw;
beforeEach(async()=>{
  dir=await fs.mkdtemp(path.join(os.tmpdir(),'media-preview-'));
  await fs.mkdir(path.join(dir,'photos'));
  raw=await JPG({create:{width:1500,height:1200,channels:3,background:'orange'}}).png().toBuffer();
  await fs.writeFile(path.join(dir,'photos','photo.png'),raw);
  await fs.writeFile(path.join(dir,'outside.png'),raw);
  await fs.symlink(path.join(dir,'outside.png'),path.join(dir,'photos','link.png'));
});
afterEach(async()=>fs.rm(dir,{recursive:true,force:true}));
function service({excluded = () => [], groupRows=[], activeGroup, ...deps}={}) {
  return createPhotoMediaPreview({config:()=>({libraryId:'x',imageIndexRoot:root}),settings:()=>({root,mountBase:dir}),
    excluded,folders:{groups:async()=>groupRows},cards:{findOne:()=>({maxTimeMS:()=>({lean:async()=>activeGroup})})},...deps});
}
const token = url => new URL(url,'https://example.test').searchParams.get('token');
test('explicit local preview works for unindexed content, sends smaller JPEG, and never returns the original',async()=>{
  const p=service();
  const resized=await p.read(token(p.link('photo.png',root)));
  const meta=await JPG(resized).metadata();
  expect([meta.format,meta.width,meta.height]).toEqual(['jpeg',1125,900]);
  expect(resized.equals(raw)).toBe(false);
});
test('refuses tampering, expiry, wrong root and outside symlinks',async()=>{
  let n=0;
  const p=service({now:()=>n});
  const value=token(p.link('photo.png',root));
  expect(p.link('../outside.png',root)).toBe('');
  expect(p.link('photo.png','/wrong')).toBe('');
  expect(await p.read(token(p.link('link.png',root)))).toBeNull();
  expect(await p.read((value[0]==='a'?'b':'a')+value.slice(1))).toBeNull();
  n=1800001;
  expect(await p.read(value)).toBeNull();
});
test('rechecks actual content against Spotify and manually hidden folders before resize',async()=>{
  const resize=jest.fn(async x=>x);
  const p=service({excluded:()=>[createHash('sha256').update(raw).digest('hex')],resize});
  expect(await p.read(token(p.link('photo.png',root)))).toBeNull();
  expect(p.link('Archives/com.spotify.music/image.png',root)).toBe('');
  const hidden=service({groupRows:[group],activeGroup:{projection:{relativePath:'a'.repeat(36)+'/'+group+'/image.png'}},resize});
  expect(await hidden.read(token(hidden.link('photo.png',root)))).toBeNull();
  expect(resize).not.toHaveBeenCalled();
});
