'use strict';
const {createPhotoSameScene,score,timeOf,minutePrefixes}=require('../../src/services/photos/photoSameScene');
const sha=i=>i.toString(16).padStart(64,'0'), asset=i=>i.toString(16).padStart(8,'0')+'-0000-4000-8000-000000000000';
const photo=(i,t,cam='camera')=>({_id:sha(i),assetId:asset(i),metadata:{exif:{dateTimeOriginal:t,model:cam}},
  analysis:{card:{proposal:{description:'Fixture '+i}}},frame:{selected:i===1}});
const anchor=photo(1,'2026-07-11T15:13:40.041+00:00');
const visual=(p,d,c)=>({phash:p,dhash:d,aspect:4/3,variance:200,colour:Array(48).fill(c)});
const known=visual('0000000000000000','0000000000000000',90);
const related=visual('0000000000000fff','00000000000001ff',97);
const far=visual('0000000000000000','0000000000000000',125);
const fixture=({a=anchor,before=[],after=[],omitted=[]}={})=>{
  const query=value=>({sort:()=>query(value),limit:()=>query(value),maxTimeMS:()=>query(value),lean:async()=>value});
  const cards={findOne:jest.fn(()=>query(a)),find:jest.fn(filter=>query(filter['metadata.exif.dateTimeOriginal'].$lte?before:after))};
  const client={image:jest.fn(async url=>{
    const id=Number.parseInt(url.match(/\/assets\/([0-9a-f]{8})-/)[1],16);
    if(id===8) throw Error('unavailable');
    return {bytes:id===1?known:id===4?far:related};
  })};
  const scene=createPhotoSameScene({config:()=>({libraryId:'library'}),cards,client,
    folders:{groups:async()=>[sha(91)]},excluded:()=>omitted,decisions:{find:()=>query([])},calculate:async v=>v});
  return {scene,cards,client};
};
test('same scene is broader than near duplicate but not broader than both capture time and visual evidence',()=>{
  expect(score(known,related,{camera:true,delta:19000})).not.toBeNull();
  expect(score(known,related,{camera:false,delta:19000})).toBeNull();
  expect(score(known,far,{camera:true,delta:1000})).toBeNull();
  expect(timeOf('2026-07-11T15:13:12')).toBeNaN();
  expect(minutePrefixes('2026-01-01T00:00:03Z').map(x=>x.source)).toEqual(['^2025-12-31T23:59:','^2026-01-01T00:00:','^2026-01-01T00:01:']);
});
test('selects the known burst, ignores unrelated photos and never edits Frame',async()=>{
  const f=fixture({before:[photo(2,'2026-07-11T15:13:21.661+00:00'),photo(3,'2026-07-11T15:13:35.579+00:00'),
    photo(4,'2026-07-11T15:13:39.999Z'),photo(5,'2026-07-11T15:13:38.999Z','another'),
    photo(6,'2026-07-11T15:13:01.999Z'),photo(8,'2026-07-11T15:13:39.999Z')],after:[photo(7,'2026-07-11T15:13:42.999Z')]});
  const value=await f.scene({sha256:sha(1)});
  expect(value.results.map(x=>x.sha256)).toEqual([sha(2),sha(3),sha(1),sha(7)]);
  expect(value.results.map(x=>x.frame.selected)).toEqual([false,false,true,false]);
  expect(value.unavailable).toBe(1);
  expect(f.cards.find.mock.calls[0][0]['projection.relativePath'].$nin).toHaveLength(1);
  expect(f.client.image).toHaveBeenCalledTimes(6);
});
test('hidden anchors and missing capture metadata never trigger preview reads',async()=>{
  const f=fixture({omitted:[sha(1)]});
  expect(await f.scene({sha256:sha(1)})).toMatchObject({state:'unavailable'});
  expect(f.cards.findOne).not.toHaveBeenCalled();
  const no=fixture({a:photo(1,'2026-07-11')});
  expect(await no.scene({sha256:sha(1)})).toMatchObject({state:'no-capture-time'});
  expect(no.client.image).not.toHaveBeenCalled();
  await expect(no.scene({sha256:'../other'})).rejects.toMatchObject({code:'INVALID_SCENE_ANCHOR'});
});
