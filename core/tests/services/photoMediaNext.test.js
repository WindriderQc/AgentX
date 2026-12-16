'use strict';
const { randomUUID } = require('node:crypto');
const Cards = require('../../models/PhotoProcessingCard');
const Results = require('../../models/PhotoMediaAnalysis');
const { resultId } = require('../../src/services/photos/photoMediaResults');
const { createMediaAnalysis } = require('../../src/services/photos/photoMediaAnalysis');
const { keyFor } = require('../../src/services/photos/photoMediaAdmission');
const { validateRequest } = require('../../src/services/heavyWorkQueueContract');

const libraryId = randomUUID(), root = '/fixture/media';
const sha = n => n.toString(16).padStart(64,'0');
const file = (n, extras = {}) => ({ path:root+'/'+n+'.jpg', sha256:sha(n), size:20, mtime:10, hash_fingerprint:'20:10', ...extras });
const stale = n => ({ ...file(n), hash_fingerprint:'20:9' });
const files = (size, generator = stale) => Array.from({length:size},(_,i) => generator(i+1));
const proposal = { description:'Fixture', quality:'bonne', frameSuitability:'non', privacyReview:false, reasons:[], tags:[] };
const empty = {plan:null,queue:null,pageSummary:null};
let fixed, data, deps, execute, reads;

beforeEach(async () => {
  await Promise.all([Results.deleteMany({}), Cards.deleteMany({})]);
  fixed = { libraryId, imageIndexRoot:root, nasHost:'http://10.0.0.2:3000' };
  reads = [];
  data = [];
  deps = {
    config:() => fixed, excluded:() => [sha(91)], folders:{groups:async () => []},
    target:jest.fn(async () => ({ host:'http://10.0.0.5:11434', route:sha(300), model:'fixture' })),
    queue:{get:jest.fn()}, preview:{verified:jest.fn(async () => Buffer.from('jpeg fixture'))}, vision:jest.fn(),
    inference:{ execute:jest.fn(async () => ({ok:true, body:{response:JSON.stringify(proposal)}})) },
    read:jest.fn(async (route,{query}) => {
      const q = new URLSearchParams(query), page = Number(q.get('page')), limit = Number(q.get('limit'));
      reads.push({route,page,limit,search:q.get('search')});
      return {response:{ok:true}, body:{data:{files:data.slice((page-1)*limit,page*limit),pagination:{total:data.length}}}};
    }),
  };
  execute = createMediaAnalysis(deps);
});

test('next skips existing attempts, USB, stale, excluded, unsupported and duplicate files without opening an attempt',async () => {
  const states = ['running','uncertain','invalid','refused','completed'];
  await Results.create(states.map((state,i) => ({_id:resultId(libraryId,sha(i+1)),libraryId,
    sha256:sha(i+1), state, analysisId:randomUUID(), ...(state === 'completed' && {analysis:{proposal}})})));
  await Cards.create([{_id:sha(6),libraryId,metadata:{type:'IMAGE'}},
    {_id:sha(7),libraryId,metadata:{type:'IMAGE'},analysis:{state:'completed',card:{proposal}}}]);
  data = [...files(7,file),file(8,{path:root+'/raw.nef'}),file(91),file(93,{path:root+'/SpotifyCache/a.png'}),
    file(94,{size:0,hash_fingerprint:'0:10'}),...files(25),file(12),file(11),file(11,{path:root+'/copy.png'})];
  const before = await Results.find().lean();
  const output = await execute({op:'next',search:'fixture',limit:2});
  expect(output).toMatchObject({plan:{items:[sha(11),sha(12)],page:2,search:'fixture'},pagesRead:2,
    passComplete:true,nextCursor:null,queue:{key:keyFor(output.plan),kind:'other',estimatedMinutes:10}});
  expect(reads).toEqual([1,2].map(page=>({route:'/api/v1/storage/files/browse',page,limit:36,search:'fixture'})));
  expect(await Results.find().lean()).toEqual(before);
  expect(deps.target).toHaveBeenCalledTimes(1);
  for (const operation of [deps.queue.get,deps.preview.verified,deps.vision,deps.inference.execute])
    expect(operation).not.toHaveBeenCalled();
  // A known refusal is still selectable by the explicit operator.
  expect((await execute({op:'plan'})).plan.items).toEqual([sha(4)]);
});

test('a saved cursor does not depend on rank, previously chosen work completing or the input order of tied items',async () => {
  data = [file(5),file(2),file(7),file(2),file(3)];
  const first = await execute({op:'next'});
  expect(first.plan.items).toEqual([sha(2)]);
  expect(first.passComplete).toBe(false);
  data.reverse();
  const second = await createMediaAnalysis(deps)({op:'next',cursor:first.nextCursor,limit:2});
  expect(second.plan.items).toEqual([sha(3),sha(5)]);
  data.shift(); // 3 disappears before the next read
  const replay = await execute({op:'next',cursor:second.nextCursor});
  expect(replay).toMatchObject({plan:{items:[sha(7)]},passComplete:true,nextCursor:null});
  expect((await execute({op:'next',cursor:null})).plan.items).toEqual([sha(2)]);
});

test('bounded empty slices advance across pages and distinguish exhaustion from an unavailable index',async () => {
  data = [...files(36*10),file(500)];
  const initial = await execute({op:'next'});
  expect(initial).toMatchObject({...empty,pagesRead:8,passComplete:false});
  expect(typeof initial.nextCursor).toBe('string');
  const input = {op:'next',maxPages:2,cursor:initial.nextCursor};
  deps.read.mockRejectedValueOnce(Error('offline'));
  await expect(execute(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  const step = await execute(input);
  expect(step).toMatchObject({...empty,pagesRead:2,passComplete:false});
  expect(deps.target).not.toHaveBeenCalled();
  const result = await execute({op:'next',cursor:step.nextCursor});
  expect(result).toMatchObject({plan:{page:11,items:[sha(500)]},passComplete:true,pagesRead:1,nextCursor:null});
  expect(reads.map(r=>r.page)).toEqual([1,2,3,4,5,6,7,8,9,10,11]);
  data = [];
  expect(await execute({op:'next'})).toEqual({...empty,pagesRead:1,passComplete:true,nextCursor:null});
});

test('a native next plan executes as-is and neither a covered copy nor a lost inference is selected again',async () => {
  data = [file(1),...files(35),file(1),file(2),file(3)];
  async function run(batch) {
    const executor = {mode:'operator',receiptRef:'fixture:next'};
    validateRequest({...batch.queue,executor,title:'Fixture next',source:{type:'operator',ref:'fixture'}});
    const job = {...batch.queue,id:randomUUID(),dispatchId:randomUUID(),state:'dispatching',executor,
      reservation:{start:new Date(Date.now()-1000).toISOString(),end:new Date(Date.now()+600000).toISOString()}};
    deps.queue.get.mockResolvedValue(job);
    return execute({op:'run',plan:batch.plan,queueId:job.id,dispatchId:job.dispatchId,
      receiptRef:executor.receiptRef,confirmation:'ANALYZE_ONLY_SELECTED_MEDIA'});
  }
  const first = await execute({op:'next',limit:2});
  expect(first.plan.items).toEqual([sha(1)]);
  expect((await run(first)).completed).toBe(1);
  const second = await execute({op:'next',cursor:first.nextCursor});
  expect(second.plan.items).toEqual([sha(2)]);
  deps.inference.execute.mockRejectedValueOnce(Error('lost'));
  await expect(run(second)).rejects.toThrow('Observe');
  const receipt = await execute({op:'status',plan:second.plan});
  expect(receipt.items[0].state).toBe('uncertain');
  expect((await createMediaAnalysis(deps)({op:'next',cursor:null})).plan.items).toEqual([sha(3)]);
  expect(await execute({op:'status',plan:second.plan})).toEqual(receipt);
  expect(deps.inference.execute).toHaveBeenCalledTimes(2);
});

test('a missing target never triggers a queue fallback, and malformed or unrelated cursors refuse before Data reads',async () => {
  data = [file(1),file(2)];
  deps.target.mockResolvedValue(null);
  const batch = await execute({op:'next'});
  expect(batch.plan).toMatchObject({route:null,items:[sha(1)]});
  expect(batch.queue).toBeNull();
  const cursor = batch.nextCursor;
  for (const invalid of [{page:1},{limit:3},{limit:0},{maxPages:0},{maxPages:25},{maxPages:1.1},
    {cursor:''},{cursor:'garbage'},{cursor:cursor+'x'},{cursor,search:'changed'},{search:'a\n'},{host:'other'}])
    await expect(execute({op:'next',...invalid})).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  fixed = {...fixed,libraryId:randomUUID()};
  await expect(execute({op:'next',cursor})).rejects.toThrow('original Media cursor');
  expect(deps.read).toHaveBeenCalledTimes(1);
});

test('CLI stdin resumes a bounded read in a fresh process without a model, mounted photos or a queue',async () => {
  const {execFile} = require('node:child_process');
  const fs = require('node:fs/promises'), path = require('node:path');
  const temp = await fs.mkdtemp(path.join(require('node:os').tmpdir(),'next-media-'));
  const server = require('node:http').createServer((req,res) => {
    const url = new URL(req.url,'http://localhost');
    const page = Number(url.searchParams.get('page'));
    reads.push([req.method,url.pathname,page]);
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({status:'success',data:{files:page === 1 ? files(36) : [file(51)],pagination:{total:37}}}));
  });
  try {
    const directory = path.join(temp,'config','photo-import');
    await fs.mkdir(directory,{recursive:true});
    await fs.writeFile(path.join(directory,'processing.json'), JSON.stringify({...fixed,version:1,
      sshTarget:'fixture',originalPathPrefix:'/fixture/imports',identityFile:'/unused',knownHostsFile:'/unused'}));
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    const env = {NODE_ENV:'test',AGENTX_INSTANCE_ROOT:temp,MONGODB_URI:process.env.MONGODB_URI_TEST,
      DATAAPI_BASE_URL:'http://127.0.0.1:'+server.address().port};
    const run = cursor => new Promise((resolve,reject) => {
      const child = execFile(process.execPath,[path.resolve(__dirname,'../../scripts/photo-media-analysis.cjs')],
        {cwd:temp, env, timeout:10000},(error,stdout) => error ? reject(error) : resolve(stdout));
      child.stdin.end(JSON.stringify({op:'next',cursor,maxPages:1}));
    });
    const first = JSON.parse(await run(null));
    expect(first).toMatchObject({...empty,pagesRead:1,passComplete:false});
    const second = JSON.parse(await run(first.nextCursor));
    expect(second).toMatchObject({plan:{page:2,items:[sha(51)]},queue:null,nextCursor:null,passComplete:true});
    expect(reads).toEqual([1,2].map(n => ['GET','/api/v1/storage/files/browse',n]));
    expect(await Results.countDocuments()).toBe(0);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await fs.rm(temp,{recursive:true,force:true});
  }
},25000);
