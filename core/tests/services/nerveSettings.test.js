'use strict';
const request = require('supertest');
const express = require('express');
const mongoose = require('mongoose');
const { createConversationPreferences } = require('../../src/services/conversationPreferences/service');
const { createContextualIllustrationSettings } = require('../../src/services/conversations/contextualIllustrationSettings');
const { approve } = require('../../src/services/settingsAccess');
const router = require('../../routes/nerve-settings');
const Model = require('../../models/ConversationPreferences');
const store = createConversationPreferences({ env: {} });
const nestor = store.forOwner({ ownerId: 'default', surface: 'nestor' });
const family = store.forOwner({ ownerId: 'default', surface: 'family',
  switches: [{ key: 'tool_hidden', unavailable: true }] });
const images = createContextualIllustrationSettings({ preferenceStore: store, options: () => ({
  sizes: new Map([['768x768', { width: 768, height: 768 }]]), defaultSize: '768x768', intervalSeconds: 60
}) });
const resolve = () => ({ verified: true, role: 'owner', ownerId: 'operator' });
function app({ resolver = resolve, pinned = false, profile = 'full' } = {}) {
  const server = express();
  server.locals.agentxProfile = profile;
  server.locals.agentxResolveOwner = resolver;
  server.locals.agentxConversationEnv = { HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true', HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: 'true' };
  server.locals.householdSettings = { nestor: { service: nestor, onSaved: jest.fn() }, family: { service: family }, images: { service: images } };
  server.use(express.json(), require('cookie-parser')());
  if (pinned) server.use((req,res,next) => { req.familyDevice = { unlockedUntil: new Date() }; next(); });
  server.use(router);
  return server;
}
const post = (server,path,body) => request(server).post(path).set('X-AgentX-Settings','1').send(body);
beforeEach(async () => {
  await Model.deleteMany({});
  await mongoose.connection.db.collection('nerve_schedule_receipts').deleteMany({});
});
test('fails closed for unidentified clients, unverified actors, Family, demo and foreign writes', async () => {
  for (const opts of [{resolver:null},{resolver:()=>({...resolve(),verified:false})},{pinned:true},{profile:'demo'}]) {
    await request(app(opts)).get('/').set('x-owner','true').expect(403);
    await post(app(opts),'/apply',{}).expect(403);
  }
  await request(app()).post('/apply').send({}).expect(403);
  await post(app(),'/apply',{}).set('sec-fetch-site','cross-site').expect(403);
  await post(app(),'/apply',{}).set('origin','https://invalid.example').expect(403);
  expect(await Model.countDocuments()).toBe(0);
});
test('host approval is browser-bound, expiring, revocable and never a settings write', async () => {
  const server=app({resolver:null});
  const {body,headers}=await post(server,'/access',{}).expect(200);
  const cookie=headers['set-cookie'][0].split(';')[0];
  expect(headers['set-cookie'][0]).toMatch(/HttpOnly.*Secure.*SameSite=Strict/);
  await request(server).get('/').set('Cookie',cookie).expect(403);
  await approve(body.challenge);
  await request(server).get('/').expect(403);
  const view=await request(server).get('/').set('Cookie',cookie).expect(200);
  expect(view.body.data.policy).toMatchObject({ explicit:true,local:true,personal:'agentx',family:'agentx' });
  await post(server,'/lock',{}).set('Cookie',cookie).expect(200);
  await request(server).get('/').set('Cookie',cookie).expect(403);
  expect(await Model.countDocuments()).toBe(0);
});
test('preview does not write, apply preserves siblings and reset is a new native revision', async () => {
  const server=app();
  await nestor.save({revision:0,values:{memoryContext:false}});
  const body={scope:'nestor',key:'historyContext',value:false,revision:1};
  await post(server,'/preview',body).expect(200);
  await post(server,'/apply',body).expect(400);
  expect((await nestor.read()).revision).toBe(1);
  await post(server,'/apply',{...body,confirmed:true}).expect(200);
  expect(server.locals.householdSettings.nestor.onSaved).toHaveBeenCalledTimes(1);
  await post(server,'/apply',{...body,confirmed:true}).expect(409);
  expect((await nestor.inspect()).changes.at(-1)).toMatchObject({key:body.key,from:null,to:false,revision:2});
  await post(server,'/apply',{...body,value:null,revision:2,confirmed:true}).expect(200);
  expect((await nestor.read()).overrides).toEqual({memoryContext:false});
  expect((await family.read()).revision).toBe(0);
});
test('server refuses unavailable, arbitrary and private fields and never projects prompt text', async () => {
  const server=app();
  await images.save({revision:0,values:{prompt:'private-fixture'}});
  const view=await request(server).get('/').expect(200);
  expect(JSON.stringify(view.body)).not.toContain('private-fixture');
  for(const [scope,key,revision] of [['family','tool_hidden',0],['images','prompt',1],['nestor','noSuchField',0],['constructor','abc',0]]) {
    await post(server,'/apply',{scope,key,revision,value:true,confirmed:true}).expect(400);
  }
  await post(server,'/apply',{scope:'images',key:'turns',value:7,revision:1,confirmed:true}).expect(200);
  expect((await images.read()).values).toMatchObject({prompt:'private-fixture',turns:7});
  expect(JSON.stringify((await images.inspect()).changes)).not.toContain('private-fixture');
});
test('policy preview uses a detached environment and only the reviewed switches', async () => {
  const server=app();
  const key='HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY';
  await post(server,'/simulate',{key:'UNREVIEWED',value:'true'}).expect(400);
  const view=await post(server,'/simulate',{key,value:'false'}).expect(200);
  expect(view.body.data.local).toBe(false);
  expect(server.locals.agentxConversationEnv[key]).toBe('true');
  expect(await Model.countDocuments()).toBe(0);
});
test('cadence validation matches native weekday numbering and rejects extraneous values and unknown receipts', async () => {
  const server=app();
  const job={id:'sample',kind:'ordinary',owner:'operations',enabled:true,schedule:{type:'daily',at:'09:30',minutes:null,weekday:null,timezone:'UTC'}};
  const snapshot={operationsAvailable:true,revision:3,sources:[{id:'operations',available:true}],jobs:[job]};
  const patch=jest.fn(async()=>({jobId:'wrong',revision:4}));
  server.locals.settingsOperations={read:async()=>snapshot,patch};
  const input={scope:'jobs',key:'sample',revision:3,confirmed:true};
  for (const value of [{type:'daily',at:'06:00',weekday:2},{type:'weekly',at:'06:00',weekday:7},
    {type:'interval',minutes:4},{type:'interval',minutes:1441},{type:'daily',at:'09:30'}]) {
    await post(server,'/preview',{...input,value:{...value,timezone:'UTC'}}).expect(400);
  }
  const body={...input,value:{type:'weekly',weekday:0,at:'08:00',timezone:'UTC'}};
  const plan=await post(server,'/preview',body).expect(200);
  expect(plan.body.data.from).toEqual({type:'daily',timezone:'UTC',at:'09:30'});
  await post(server,'/apply',body).expect(503);
  expect((await request(server).get('/jobs')).body.data.changes).toHaveLength(0);
});
test('Operations owns changes, rechecks freshness and never runs a job', async () => {
  const server=app();
  const job={id:'sample',kind:'local-wrapper',owner:'operations',enabled:true};
  const snapshot={operationsAvailable:true,revision:3,sources:[{id:'operations',available:true}],jobs:[job]};
  const patch=jest.fn(async()=>({jobId:job.id,revision:4}));
  server.locals.settingsOperations={read:async()=>snapshot,patch};
  const input={scope:'jobs',key:'sample',value:false,revision:3,confirmed:true};
  await post(server,'/preview',input).expect(200);
  expect(patch).not.toHaveBeenCalled();
  job.stale=true;
  await post(server,'/apply',input).expect(400);
  job.stale=false;
  await post(server,'/apply',{...input,revision:2}).expect(409);
  await post(server,'/apply',input).expect(200);
  expect(patch).toHaveBeenCalledWith('sample',{revision:3,enabled:false});
  const list=await request(server).get('/jobs').expect(200);
  expect(list.body.data.changes[0]).toMatchObject({from:true,to:false,revision:4});
});
test('service reports require matching scopes and do not expose free-form environment values', async () => {
  const { report }=require('../../../shared/configReport');
  const { serviceStatus }=require('../../routes/nerve-center-config');
  const domain=report('data',{DATA_BACKGROUND_JOBS_ENABLED:'true',NETWORK_SCAN_CIDR:'private-fixture'});
  expect(JSON.stringify(domain)).not.toContain('private-fixture');
  const reply=async()=>({ok:true,json:async()=>domain});
  expect((await serviceStatus('rag','http://local.invalid',reply)).reported).toBe(false);
  const result=await serviceStatus('data','http://local.invalid',reply);
  expect(result.variables.find(x=>x.name==='DATA_BACKGROUND_JOBS_ENABLED').value).toBe('true');
});
