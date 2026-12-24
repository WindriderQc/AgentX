'use strict';
const express = require('express'), request = require('supertest');
const Cards = require('../../models/PhotoProcessingCard');
const { createPhotoMediaInventory } = require('../../src/services/photos/photoMediaInventory');
const { createPhotoProcessingService } = require('../../src/services/photos/photoProcessingService');
const { registerPhotoProcessing } = require('../../surfaces/diskx/photo-processing');

const sha = n => n.toString(16).padStart(64,'0');
const config = () => ({ libraryId:'main', imageIndexRoot:'/fixture/photos' });
const folders = { groups:async () => [sha(22)] };
const excluded = () => [sha(8)];
const data = { total:16, skipped:1, unidentified:1,
  identities:[[sha(1),2,1],[sha(2),2,0],[sha(3),1,0],[sha(4),1,0],[sha(5),1,0],[sha(6),1,0],[sha(7),1,0],[sha(8),1,2],[sha(9),0,1]] };
const project = value => ({response:{ok:true,status:200}, body:{status:'success',data:value}});
const complete = { state:'completed', card:{proposal:{description:'sensitive text'}} };
const row = (n, updates={}) => ({ _id:sha(n), libraryId:'main', metadata:{type:'IMAGE'}, analysis:complete, ...updates });
const measure = (read, changes={}) => createPhotoMediaInventory({config, cards:Cards, folders, excluded, read, ...changes});

beforeEach(async () => { await Cards.deleteMany({}); });
test('counts visible, current, unique Media content independently of review, duplicates, stale fingerprints and other libraries', async () => {
  await Cards.create([
    row(1), row(3,{analysis:{state:'queued'}}), row(4,{analysis:{state:'completed'}}),
    row(5,{libraryId:'other'}), row(6,{metadata:{type:'VIDEO'}}),
    row(7,{projection:{relativePath:'a'.repeat(36)+'/'+sha(22)+'/x.jpg'}}), row(8), row(9), row(10),
  ]);
  const read = jest.fn(async () => project(data));
  const inventory = measure(read);
  const before = await Cards.find().lean();
  const result = await inventory();
  expect(result).toEqual({state:'indexed',total:16,
    coverage:{distinct:6,analyzed:1,pending:5,unconfirmed:3,duplicates:2,excluded:5}});
  expect(read).toHaveBeenCalledTimes(1);
  expect(read.mock.calls[0][0]).toBe('/api/v1/storage/files/image-identities');
  expect(new URLSearchParams(read.mock.calls[0][1].query).get('root')).toBe(config().imageIndexRoot);
  expect(await Cards.find().lean()).toEqual(before);
  await Cards.updateOne({_id:sha(1)},{$set:{'review.approved':true}});
  expect(await inventory()).toEqual(result);
  await Cards.create(row(2));
  expect((await inventory()).coverage).toMatchObject({analyzed:2,pending:4,duplicates:2});
});
test('a last-batch card beyond 2000 identities is counted once, with no identifiers in the HTTP response',async()=>{
  const identities = Array.from({length:2001},(_,i)=>[sha(i+1),1,0]);
  await Cards.create(row(2001));
  const service = createPhotoProcessingService({config, fetchData:async()=>project({total:2001,skipped:0,unidentified:0,identities})});
  const app = express();
  registerPhotoProcessing({app,express,service});
  const response = await request(app).post('/api/phone-media/processing').send({op:'mediaInventory'}).expect(200);
  expect(response.body.data).toEqual({state:'indexed', total:2001, coverage:{
    distinct:2001, analyzed:1, pending:2000, duplicates:0, excluded:0, unconfirmed:0 }});
  await request(app).post('/api/phone-media/processing').send({op:'mediaInventory',root:'/other'}).expect(400);
});
test('unknown coverage never turns into a zero or a partial answer',async()=>{
  const zero = {total:0,skipped:0,unidentified:0,identities:[]};
  expect((await measure(async()=>project(zero))()).coverage).toMatchObject({pending:0,distinct:0});
  expect((await measure(async()=>project({...zero,total:1,unidentified:1}))()).coverage).toMatchObject({unconfirmed:1,distinct:0});
  for (const value of [
    {...data,total:17}, {...data,skipped:-1}, {...data,identities:[[sha(1),13,0],[sha(1),1,0]]},
    {...data,identities:[['bad',14,0]]}, {...data,identities:[[sha(2),15,-1]]},
  ]) {
    expect(await measure(async()=>project(value))()).toEqual({state:'indexed',total:value.total});
  }
  expect(await measure(async()=>project(data),{cards:{aggregate(){throw Error('offline');}}})()).toEqual({state:'indexed',total:16});
  expect(await measure(async()=>{throw Error('offline');})()).toEqual({state:'unavailable'});
  const read = jest.fn();
  expect(await measure(read,{config:()=>null})()).toEqual({state:'unconfigured'});
  expect(read).not.toHaveBeenCalled();
});
test.each([404,422])('Data HTTP %i keeps legacy raw total separate from unknown progress',async status=>{
  const read = jest.fn().mockResolvedValueOnce({response:{ok:false,status}})
    .mockResolvedValueOnce({response:{ok:true},body:{data:{pagination:{total:40}}}});
  expect(await measure(read)()).toEqual({state:'indexed',total:40});
  expect(read.mock.calls[1][0]).toBe('/api/v1/storage/files/browse');
});
test('concurrent reads share only the in-flight index and retry after a failure',async()=>{
  const read = jest.fn().mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(project(data));
  const inventory = measure(read);
  expect(await Promise.all([inventory(),inventory()])).toEqual([{state:'unavailable'},{state:'unavailable'}]);
  expect(read).toHaveBeenCalledTimes(1);
  // With no cards yet, there is no evidence linking a hash to a hidden folder.
  expect((await inventory()).coverage.pending).toBe(7);
  expect(read).toHaveBeenCalledTimes(2);
});
