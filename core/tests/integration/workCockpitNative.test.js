'use strict';

const Task = require('../../models/PipelineTask');
const {readPipeline} = require('../../surfaces/work-cockpit/pipeline');

test('only native metadata of the configured engineering service reaches the cockpit', async () => {
  const service = 'technical-qa';
  const baseline = {title:'Recorded task', service, status:'review', updatedAt:new Date(), spec:'excluded text'};
  await Task.collection.insertMany([
    {...baseline, pipelineId:'9001', assignee:'excluded identity', transitions:[{to:'review',reason:'excluded reason',at:new Date()}]},
    {...baseline, pipelineId:'9002', source:'idea-drop'},
    {...baseline, pipelineId:'9003', source:'household-panel'},
    {...baseline, pipelineId:'9004', service:'other'},
    {...baseline, pipelineId:'9005', service:'personal'}
  ]);
  const result = await readPipeline({services:[service]});
  expect(result.records.map(row=>row.pipelineId)).toEqual(['9001']);
  expect(result.records[0]).toMatchObject({title:'Recorded task',status:'review',assigned:true,relationships:null,attempts:null});
  expect(result.records[0].transitions[0].to).toBe('review');
  expect(JSON.stringify(result)).not.toContain('excluded');
  const two=await readPipeline({services:[service,'other']});
  expect(two.records.map(row=>row.pipelineId).sort()).toEqual(['9001','9004']);
  expect((await readPipeline({services:['personal']})).records).toEqual([]);
});

test('a full window reports truncation using the additional real row', async () => {
  const service='window-qa';
  await Task.collection.insertMany(Array.from({length:251},(_,i)=>({
    pipelineId:String(9100+i), title:'QA', status:'queued',service,updatedAt:new Date(1000*i)
  })));
  const result=await readPipeline({services:[service]});
  expect(result.hasMore).toBe(true);
  expect(result.records).toHaveLength(250);
  expect(result.records[0].pipelineId).toBe('9350');
});

test('the dock counts the scope exactly and lists only what waits for a human decision', async () => {
  const {readDock} = require('../../surfaces/work-cockpit/dock');
  const {taskNextAction} = require('../../src/services/pipelineNextAction');
  const service = 'dock-qa';
  const base = {service, updatedAt:new Date(), spec:'excluded spec text', feedback:[{message:'excluded feedback'}]};
  await Task.collection.insertMany([
    {...base, pipelineId:'9601', title:'Waits for review', status:'review', epic:'Station'},
    {...base, pipelineId:'9602', title:'Queued A', status:'queued', epic:'Station'},
    {...base, pipelineId:'9603', title:'Queued B', status:'queued', epic:'Station'},
    {...base, pipelineId:'9604', title:'Queued C', status:'queued', epic:'Voix'},
    {...base, pipelineId:'9605', title:'Blocked', status:'blocked', epic:''},
    {...base, pipelineId:'9606', title:'Delivered', status:'done', epic:'Station'},
    {...base, pipelineId:'9607', title:'Private', status:'review', service:'personal'},
    {...base, pipelineId:'9608', title:'Idea', status:'review', source:'idea-drop'},
  ]);
  const at = new Date();
  const dock = await readDock({services:[service]}, {now:() => at,
    heavyList:async () => ({summary:{schema:'agentx.heavy-work-summary/v1', observedAt:at.toISOString(), total:3, active:3,
      counts:{automatic_queue:2, action_required:0, dispatching:1, running:0, uncertain:0, finished:0, unknown:0},
      reservations:{total:0, upcoming:0, open:0, expired:0, invalid:0}}, jobs:[
      {id:'h1', title:'Same lot', kind:'image', state:'requested', presentation:{phase:'automatic_queue', startMode:'automatic', schedule:{state:'unreserved'}, nextAction:{code:'await_native_admission', actor:'core'}}},
      {id:'h2', title:'Same lot', kind:'image', state:'requested', presentation:{phase:'automatic_queue', startMode:'automatic', schedule:{state:'unreserved'}, nextAction:{code:'await_native_admission', actor:'core'}}},
      {id:'h3', title:'Running', kind:'benchmark', state:'dispatching', presentation:{phase:'dispatching', startMode:'manual', schedule:{state:'open'}, nextAction:{code:'await_executor', actor:'core'}}},
    ]}),
    overview:require('../../src/services/nestorWorkQueue').overview,
    executors:() => ({checkedAt:at.toISOString(), executors:[{id:'ugalien-opencode', label:'UGAlien', capacity:1, enabled:true, acceptNewWork:true, profiles:['code']}]})});
  expect(dock.counts).toEqual({queued:3, in_progress:0, review:1, blocked:1, done:1});
  expect(dock.piles).toEqual([{epic:'Station', count:2}, {epic:'Voix', count:1}]);
  // The sas count equals Core's own next action over the same open rows.
  const workerScope = require('../../src/helpers/workerTaskScope');
  const open = (await Task.find({$and:[workerScope(), {service, status:{$in:['queued','in_progress','review','blocked']}}]}).lean())
    .filter(task => { const next = taskNextAction(task, {now:at}); return next.attention && next.actor === 'human'; });
  expect(dock.waitingCount).toBe(open.length);
  expect(dock.waiting.map(row => row.pipelineId).sort()).toEqual(open.map(row => row.pipelineId).sort());
  const ranks = dock.waiting.map(row => row.nextAction.rank);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  expect(dock.waiting.find(row => row.pipelineId === '9601')).toMatchObject({epic:'Station', nextAction:{actor:'human', attention:true, reference:'/pipeline?task=9601'}});
  expect(dock.delivered).toMatchObject({count:1, recent:[{pipelineId:'9606'}]});
  expect(dock.heavyWork.convoys).toEqual([expect.objectContaining({title:'Same lot', requestCount:2, actor:'core'})]);
  expect(dock.heavyWork.live).toEqual([{id:'h3', title:'Running', phase:'dispatching', kind:'benchmark'}]);
  expect(dock.executors.executors).toEqual([{id:'ugalien-opencode', label:'UGAlien', capacity:1, enabled:true, acceptNewWork:true}]);
  expect(dock.observedAt).toBe(at.toISOString());
  expect(JSON.stringify(dock)).not.toMatch(/excluded|Private|Idea/);
});

test('the dock degrades to null sources when the queue or registry cannot be read', async () => {
  const {readDock} = require('../../surfaces/work-cockpit/dock');
  const dock = await readDock({services:['dock-empty']}, {heavyList:async () => { throw new Error('down'); },
    overview:require('../../src/services/nestorWorkQueue').overview, executors:() => { throw new Error('no bridge'); }});
  expect(dock).toMatchObject({counts:{queued:0, done:0}, waitingCount:0, heavyWork:null, executors:null});
});
