'use strict';
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs/promises'), path = require('node:path'), os = require('node:os');
const sharp = require('sharp');
const Cards = require('../../models/PhotoProcessingCard');
const Results = require('../../models/PhotoMediaAnalysis');
const control = require('../../src/services/photos/photoProcessingControl');
const { createMediaAnalysis } = require('../../src/services/photos/photoMediaAnalysis');
const { resolveMediaTarget } = require('../../src/services/photos/photoMediaAdmission');
const { createPhotoMediaBrowse } = require('../../src/services/photos/photoMediaBrowse');
const { createPhotoMediaInventory } = require('../../src/services/photos/photoMediaInventory');
const { createPhotoMediaPreview } = require('../../src/services/photos/photoMediaPreview');
const { validateRequest } = require('../../src/services/heavyWorkQueueContract');

const root = '/fixture/photos', libraryId = randomUUID(), host = 'http://10.0.0.4:11434';
const sha = data => createHash('sha256').update(data).digest('hex');
const proposal = { description:'Une image synthétique.', quality:'bonne', frameSuitability:'non',
  privacyReview:false, reasons:[], tags:[] };
const response = () => ({ok:true,body:{message:{content:JSON.stringify(proposal)}}});
const file = (name, data) => ({ path:root+'/'+name, size:data.length, mtime:12,
  sha256:sha(data), hash_fingerprint:data.length+':12' });
let dir, files, deps, execute, current, job, paused;
beforeEach(async () => {
  await Results.deleteMany({});
  await Cards.deleteMany({});
  const state = await control.status();
  if (!state.paused) await control.pause({requestId:randomUUID(),expectedRevision:state.revision}, 'test-owner');
  paused = await control.status();
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-pilot-'));
  await fs.mkdir(path.join(dir,'photos'));
  files = [];
  for (const color of ['red','green','blue']) {
    const raw = await sharp({ create:{ width:12, height:8, channels:3, background:color } }).png().toBuffer();
    const name = color+'.png';
    await fs.writeFile(path.join(dir,'photos',name), raw);
    files.push(file(name,raw));
  }
  const config = () => ({ libraryId, imageIndexRoot:root, nasHost:'http://10.0.0.3:8080' });
  const folders = {groups:async () => []};
  const excluded = () => [];
  const preview = createPhotoMediaPreview({config, folders, cards:Cards, excluded, settings:() => ({root,mountBase:dir})});
  current = {host, model:'fixture-pin', route:sha('fixture')};
  deps = {
    config, folders, cards:Cards, excluded, preview, target:jest.fn(async () => current),
    read:jest.fn(async () => ({response:{ok:true},body:{data:{files,pagination:{total:files.length}}}})),
    queue:{get:jest.fn(async () => job)}, vision:jest.fn(), inference:{execute:jest.fn(async () => response())},
  };
  execute = createMediaAnalysis(deps);
});
afterEach(async () => { await fs.rm(dir, {recursive:true,force:true}); });

async function dispatch(limit = 2) {
  const { plan, queue } = await execute({op:'plan', limit});
  const executor = {mode:'operator', receiptRef:'test:media'};
  validateRequest({...queue,executor,title:'Media fixture',source:{type:'operator',ref:'fixture'}});
  job = {...queue,id:randomUUID(),dispatchId:randomUUID(),state:'dispatching',executor,
    reservation:{start:new Date(Date.now()-60000).toISOString(),end:new Date(Date.now()+600000).toISOString()}};
  return {op:'run',plan,queueId:job.id,dispatchId:job.dispatchId,receiptRef:executor.receiptRef,
    confirmation:'ANALYZE_ONLY_SELECTED_MEDIA'};
}

test('planning reads one page without dispatch, excludes stale, hidden, unsupported and USB-owned content, and deduplicates copies',async () => {
  const [first, second, third] = files;
  files = [first, {...first,path:root+'/copy.png'}, second, third,
    {...file('old.jpg','stale'),hash_fingerprint:'old'}, file('photo.nef','raw'), file('SpotifyCache/foo.jpg','hidden')];
  await Cards.create([{_id:second.sha256, libraryId, metadata:{type:'IMAGE'},
    analysis:{state:'completed',card:{proposal}}}, {_id:third.sha256,libraryId,metadata:{type:'IMAGE'}}]);
  current = null;
  const result = await execute({op:'plan', page:1, limit:2});
  expect(result.plan.items).toEqual([first.sha256]);
  expect(result.queue).toBeNull();
  expect(result.pageSummary).toMatchObject({alreadyAnalyzed:1,unidentifiedPaths:1,eligible:1});
  expect(JSON.stringify(result)).not.toContain(root);
  expect(deps.read).toHaveBeenCalledTimes(1);
  expect(deps.queue.get).not.toHaveBeenCalled();
  expect(deps.inference.execute).not.toHaveBeenCalled();
  expect(await Results.countDocuments()).toBe(0);
  for (const invalid of [{limit:0},{limit:3},{page:1.1},{limit:1,host},{search:'foo\n'}])
    await expect(execute({op:'plan',...invalid})).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
});

test('interruption between images resumes only unstarted work and leaves the paused USB queue and decisions untouched',async () => {
  const input = await dispatch();
  const { plan } = input;
  deps.inference.execute.mockImplementationOnce(async () => { job.state = 'cancelled'; return response(); });
  await expect(execute(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  const progress = await execute({op:'status',plan});
  expect(progress.items.map(item => item.state)).toEqual(['completed','pending']);
  job.state = 'dispatching';
  expect((await createMediaAnalysis(deps)(input)).completed).toBe(2);
  job.state = 'completed';
  expect((await execute(input)).completed).toBe(2);
  expect(await control.status()).toEqual(paused);
  expect(await Cards.countDocuments()).toBe(0);
  expect(deps.inference.execute).toHaveBeenCalledTimes(2);
  const [req,options] = deps.inference.execute.mock.calls[0];
  expect(req).toMatchObject({callerDetail:'verified-media-photo',model:current.model});
  expect(options).toMatchObject({hostUrl:host,sourcePolicy:'local-only',consumerContract:'photo-analysis',
    attribution:{workItemId:input.queueId,correlationId:progress.items[0].analysisId}});
  expect((await sharp(Buffer.from(req.messages[1].images[0],'base64')).metadata()).format).toBe('jpeg');
  const receipt = await Results.findOne({sha256:files[0].sha256}).lean();
  expect(receipt.analysis.provenance.input).toMatch(/Media preview/);
  expect(JSON.stringify(receipt)).not.toContain(root);
  expect((await execute({op:'plan',limit:2})).plan.items).toEqual([files[2].sha256]);
});

test('coverage and the browser reuse saved descriptions, giving visible USB cards precedence and no credit to stale hashes',async () => {
  await execute(await dispatch(1));
  const first = files[0];
  files.push({...first,path:root+'/copy.png'}, {...first,path:root+'/old.png',hash_fingerprint:'stale'});
  const browse = createPhotoMediaBrowse(deps);
  const output = (await browse()).results;
  expect(output.map(row => row.state)).toEqual(['analyzed','pending','pending','analyzed','identity-unconfirmed']);
  expect(output[3]).toMatchObject({description:proposal.description, thumbnail:''});
  expect(output[4]).not.toHaveProperty('description');
  expect(JSON.stringify(output)).not.toContain(first.sha256);
  const inventory = createPhotoMediaInventory({...deps, read:async () => ({response:{ok:true},body:{status:'success',
    data:{total:5,skipped:0,unidentified:0,identities:[[first.sha256,2,1],[files[1].sha256,1,0],[files[2].sha256,1,0]]}}})});
  expect((await inventory()).coverage).toMatchObject({distinct:3,analyzed:1,pending:2,unconfirmed:1,duplicates:1});
  const group = sha('group');
  await Cards.create({_id:first.sha256,libraryId, metadata:{type:'IMAGE'}, projection:{relativePath:randomUUID()+'/'+group+'/img.jpg'},
    analysis:{state:'completed',card:{proposal:{description:'imported'}}}});
  expect((await inventory()).coverage.analyzed).toBe(1);
  expect((await browse()).results[0].description).toBe('imported');
  deps.folders.groups = async () => [group];
  expect((await inventory()).coverage).toMatchObject({analyzed:0,excluded:2});
  expect(JSON.stringify((await browse()).results)).not.toContain('imported');
});

test.each(['unknown','empty','malformed'])('uncertain or invalid inference %s cannot replay even from a new plan',async kind => {
  const input = await dispatch();
  deps.inference.execute.mockImplementationOnce(async () => {
    if (kind === 'unknown') throw Error('connection lost');
    return {ok:true,body:{response:kind === 'empty' ? JSON.stringify({...proposal,description:' '}) : 'invalid'}};
  });
  await expect(execute(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  await expect(execute(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  const status = await execute({op:'status',plan:input.plan});
  expect(status.items.map(row => row.state)).toEqual([kind === 'unknown' ? 'uncertain' : 'invalid','pending']);
  expect((await execute({op:'plan'})).plan.items).not.toContain(files[0].sha256);
  expect(deps.inference.execute).toHaveBeenCalledTimes(1);
});

test.each(['bytes','index','route','host','expiry','receipt','plan','pin','capability','USB'])(
  'refuses %s drift before dispatch or claim',async kind => {
    const input = await dispatch(1);
    if (kind === 'bytes') await fs.writeFile(path.join(dir,'photos','red.png'),'replacement');
    if (kind === 'index') files[0].mtime++;
    if (kind === 'route') current = null;
    if (kind === 'host') job.hosts = [host];
    if (kind === 'expiry') job.reservation.end = new Date(Date.now()+90000).toISOString();
    if (kind === 'receipt') input.receiptRef = 'unapproved';
    if (kind === 'plan') input.plan.items = [files[1].sha256];
    if (kind === 'pin') deps.target.mockResolvedValueOnce(current).mockResolvedValueOnce({...current,route:sha('new')});
    if (kind === 'capability') deps.vision.mockRejectedValueOnce(Error('no vision'));
    if (kind === 'USB') await Cards.create({_id:files[0].sha256,libraryId,metadata:{type:'IMAGE'}});
    await expect(execute(input)).rejects.toThrow();
    expect(deps.inference.execute).not.toHaveBeenCalled();
    expect(await Results.countDocuments()).toBe(0);
  });

test('simultaneous processes cannot dispatch the same identity twice',async () => {
  const input = await dispatch(1);
  const results = await Promise.allSettled([execute(input),createMediaAnalysis(deps)(input)]);
  expect(results.some(result => result.status === 'fulfilled')).toBe(true);
  expect(deps.inference.execute).toHaveBeenCalledTimes(1);
  expect((await execute({op:'status',plan:input.plan})).completed).toBe(1);
});

test('only the explicitly configured host and its primary pin can supply the Media target', async () => {
  const fixture = {registry:{load:jest.fn()},hosts:{getConfiguredHosts:() => [{id:'lane',url:host}]},
    prefs:{getByHost:jest.fn(async () => null),getPinnedEntries:pref => pref.pinnedModels}};
  expect(await resolveMediaTarget({},fixture)).toBeNull();
  expect(await resolveMediaTarget({mediaAnalysisHostId:'other'},fixture)).toBeNull();
  expect(await resolveMediaTarget({mediaAnalysisHostId:'lane'},fixture)).toBeNull();
  fixture.prefs.getByHost.mockResolvedValue({defaultModels:['legacy']});
  expect(await resolveMediaTarget({mediaAnalysisHostId:'lane'},fixture)).toBeNull();
  fixture.prefs.getByHost.mockResolvedValue({pinnedModels:[{model:'pinned',contextSize:2048},{model:'alternate'}]});
  expect(await resolveMediaTarget({mediaAnalysisHostId:'lane'},fixture)).toMatchObject({model:'pinned',host});
});

test('a lost save acknowledgement cannot launch a second inference',async () => {
  const input = await dispatch(1);
  const update = Results.updateOne.bind(Results);
  const write = jest.spyOn(Results,'updateOne').mockImplementationOnce(async (...args) => {
    await update(...args);
    throw Error('ack lost');
  });
  try { await expect(execute(input)).rejects.toThrow('ack lost'); }
  finally { write.mockRestore(); }
  expect((await execute({op:'status',plan:input.plan})).completed).toBe(1);
  expect((await execute(input)).completed).toBe(1);
  expect(deps.inference.execute).toHaveBeenCalledTimes(1);
});

test('abrupt stop after claim retains the original dispatch identity across a restart',async () => {
  const input = await dispatch(1);
  const insert = Results.create.bind(Results);
  const write = jest.spyOn(Results,'create').mockImplementationOnce(async (...args) => {
    await insert(...args);
    throw Error('process stopped');
  });
  try { await expect(execute(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'}); }
  finally { write.mockRestore(); }
  const again = createMediaAnalysis(deps);
  const {items} = await again({op:'status',plan:input.plan});
  expect(items[0]).toMatchObject({state:'running',queueId:input.queueId,dispatchId:input.dispatchId});
  await expect(again(input)).rejects.toMatchObject({code:'PHOTO_MEDIA_REFUSED'});
  expect(deps.inference.execute).not.toHaveBeenCalled();
});

function refusal(code, changes = {}) {
  const { TrustedRuntimeServiceError } = require('../../src/services/routing/trustedRuntimeError');
  const cause = Object.assign(new Error('local refusal'), {
    code, statusCode:503, retry:{attempts:1}, failure:{safeToRetry:true}, ...changes,
  });
  return new TrustedRuntimeServiceError('refused', {code,statusCode:503,cause});
}

test.each(['INFERENCE_CONTEXT_POLICY_UNAVAILABLE','RUNTIME_INFERENCE_ADMISSION_DENIED'])(
  'a certified %s refusal requires explicit admission again and preserves the refusal identity',async code => {
    const request = await dispatch(1);
    deps.inference.execute.mockRejectedValueOnce(refusal(code));
    await expect(execute(request)).rejects.toThrow('before dispatch');
    const observation = await execute({op:'status',plan:request.plan});
    expect(observation.items[0]).toMatchObject({state:'refused',refusal:code});
    const previous = observation.items[0].analysisId;
    expect((await execute({op:'plan'})).plan.items).toEqual(request.plan.items);
    job.state = 'cancelled';
    await expect(execute(request)).rejects.toThrow();
    expect(deps.inference.execute).toHaveBeenCalledTimes(1);
    job.state = 'dispatching';
    const attempts = await Promise.allSettled([execute(request),createMediaAnalysis(deps)(request)]);
    expect(attempts.some(result => result.status === 'fulfilled')).toBe(true);
    const record = await Results.findOne({sha256:request.plan.items[0]}).lean();
    expect(record.state).toBe('completed');
    expect(record.analysisId).not.toBe(previous);
    expect(record.refusals).toMatchObject([{code,analysisId:previous,dispatchId:request.dispatchId}]);
    expect(deps.inference.execute).toHaveBeenCalledTimes(2);
  });

test.each(['copied','lost','dispatched','quarantine','retry','timeout','unsafe'])(
  'ambiguous %s failure stays held even with a retry hint',async kind => {
    const code = 'RUNTIME_INFERENCE_ADMISSION_DENIED';
    const changes = { lost:{inferenceAdmissionLost:true}, dispatched:{inferenceWaits:{}},
      quarantine:{inferenceQuarantineError:Error()}, retry:{retry:{attempts:2}}, unsafe:{failure:{safeToRetry:false}} };
    const error = kind === 'copied' ? Object.assign(Error(),{code,statusCode:503,failure:{safeToRetry:true}})
      : refusal(kind === 'timeout' ? 'INFERENCE_TIMEOUT' : code,changes[kind]);
    const input = await dispatch(1);
    deps.inference.execute.mockRejectedValueOnce(error);
    await expect(execute(input)).rejects.toThrow();
    await expect(execute(input)).rejects.toThrow();
    expect((await execute({op:'status',plan:input.plan})).items[0].state).toBe('uncertain');
    expect(deps.inference.execute).toHaveBeenCalledTimes(1);
  });

describe('optional operator readiness gate', () => {
  const gate = '/agentx/media/ready';
  const ok = {contract:'agentx.media-analysis-readiness/v1', ready:true};
  const json = JSON.stringify(ok);
  let server, address, calls, respond, fixed;
  beforeEach(async () => {
    calls = [];
    respond = res => res.end(json);
    server = require('node:http').createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push({ method:req.method, path:req.url, body, cache:req.headers['cache-control'] });
      res.setHeader('Content-Type','application/json; charset=utf-8');
      respond(res);
    });
    await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
    address = 'http://127.0.0.1:'+server.address().port;
    fixed = { ...deps.config(), mediaAnalysisHostId:'dedicated', mediaAnalysisReadinessPath:gate };
    const registry = { load:async () => {} };
    const hosts = { getConfiguredHosts:() => [{id:'dedicated',url:address}] };
    const prefs = { getByHost:async () => ({pinnedModels:[{model:'fixture-pin'}]}), getPinnedEntries:p => p.pinnedModels };
    deps.config = () => fixed;
    deps.target = config => resolveMediaTarget(config,{registry, hosts, prefs});
    execute = createMediaAnalysis(deps);
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });

  test('a dedicated NAS data port frees inference on the NAS while preserving the queue and per-image gate', async () => {
    const { sameResources, runtimeOverlaps } = require('../../src/services/heavyWorkQueueService');
    const legacy = await dispatch(1);
    expect(job.hosts).toContain(fixed.nasHost);
    fixed.mediaAnalysisReadPort = 8181;
    const input = await dispatch(2);
    const data = 'http://10.0.0.3:8181';
    expect(input.plan.scope).toBe(legacy.plan.scope);
    expect(input.plan.route).not.toBe(legacy.plan.route);
    expect(job.hosts).toEqual([data, address.replace('127.0.0.1','localhost')].sort());
    const claim = {...job, resourceIds:[]};
    for (const endpoint of [fixed.nasHost, data, job.hosts.find(h => h !== data)]) {
      const other = {hosts:[endpoint],resourceIds:[]};
      expect(sameResources(claim, other)).toBe(endpoint !== fixed.nasHost);
      expect(runtimeOverlaps(claim, other)).toBe(endpoint !== fixed.nasHost);
    }
    const original = job.hosts;
    for (const wrong of [original.filter(h => h !== data), original.map(h => h === data ? fixed.nasHost : h)]) {
      job.hosts = wrong;
      await expect(execute(input)).rejects.toThrow('exact Media plan');
    }
    job.hosts = original;
    expect(calls).toHaveLength(0);
    expect((await execute(input)).completed).toBe(2);
    expect(calls).toHaveLength(2);
    expect(deps.inference.execute.mock.calls.map(([,opts]) => opts.hostUrl)).toEqual([address, address]);
    delete fixed.mediaAnalysisReadPort;
    expect((await execute({op:'status',plan:input.plan})).items.map(x => x.state)).toEqual(['completed','completed']);
  });

  test('a read port change invalidates dispatch even if the reservation has been edited to match', async () => {
    fixed.mediaAnalysisReadPort = 8181;
    const input = await dispatch(1);
    fixed.mediaAnalysisReadPort = 8182;
    job.hosts = job.hosts.map(h => h.replace(':8181',':8182'));
    await expect(execute(input)).rejects.toThrow('exact Media plan');
    expect(deps.inference.execute).not.toHaveBeenCalled();
  });

  test('separate reads require a valid, distinct port and a readiness gate', async () => {
    for (const port of [null, '8181', 0, -1, 65536, 1.5]) {
      fixed.mediaAnalysisReadPort = port;
      await expect(execute({op:'next'})).rejects.toThrow('read port');
    }
    fixed.nasHost = 'http://127.0.0.1:8080';
    fixed.mediaAnalysisReadPort = server.address().port;
    await expect(execute({op:'plan'})).rejects.toThrow('distinct');
    delete fixed.mediaAnalysisReadinessPath;
    fixed.mediaAnalysisReadPort = 8181;
    await expect(execute({op:'plan'})).rejects.toThrow('readiness gate');
  });

  test('each new image needs a fresh GET after verification, and a closed second gate leaves only that image pending',async () => {
    const input = await dispatch(2);
    const verify = jest.spyOn(deps.preview,'verified');
    expect(calls).toEqual([]);
    respond = res => {
      if (calls.length === 2) res.statusCode = 503;
      res.end(json);
    };
    await expect(execute(input)).rejects.toThrow('not ready');
    expect(verify).toHaveBeenCalledTimes(2);
    const progress = await execute({op:'status',plan:input.plan});
    expect(progress.items.map(row => row.state)).toEqual(['completed','pending']);
    expect(await Results.countDocuments()).toBe(1);
    expect(deps.inference.execute).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(Array(2).fill({method:'GET',path:gate,body:'',cache:'no-store'}));
    expect((await execute(input)).completed).toBe(2);
    expect(calls).toHaveLength(3);
    expect(deps.inference.execute).toHaveBeenCalledTimes(2);
    expect((await execute(input)).completed).toBe(2);
    expect(calls).toHaveLength(3);
    expect(await control.status()).toEqual(paused);
  });

  test('no probe for changed original, old plan or missing option',async () => {
    const input = await dispatch(1);
    const original = path.join(dir,'photos','red.png');
    const bytes = await fs.readFile(original);
    await fs.writeFile(original,'changed');
    await expect(execute(input)).rejects.toThrow('original changed');
    await fs.writeFile(original,bytes);
    fixed.mediaAnalysisReadinessPath = '/different';
    await expect(execute(input)).rejects.toThrow('exact Media plan');
    delete fixed.mediaAnalysisReadinessPath;
    await expect(execute(input)).rejects.toThrow('exact Media plan');
    const unguarded = await dispatch(1);
    expect(unguarded.plan.route).toBe(require('../../src/services/heavyWorkQueueContract')
      .digest(['dedicated', address, {model:'fixture-pin'}]));
    expect((await execute(unguarded)).completed).toBe(1);
    expect(calls).toEqual([]);
  });

  test('rejects paths that could select another origin, escape or be reinterpreted',async () => {
    for (const value of [null, false, '', {}, 'relative', 'https://example.invalid', '//example.invalid/path',
      '/a//b','/a/../b','/a/./b','/a%2fb','/x?y','/a#x','/a\\b','/foo\n','/trailing/','/'+'x'.repeat(128)]) {
      fixed.mediaAnalysisReadinessPath = value;
      await expect(execute({op:'plan'})).rejects.toThrow('Invalid Media readiness path');
    }
    expect(calls).toEqual([]);
  });

  test.each(['closed','wrong-contract','truthy','extra','html','invalid','oversized','redirect','partial','timeout'])(
    'a %s probe never claims the image',async kind => {
      const input = await dispatch(1);
      respond = res => {
        if (kind === 'timeout') return res.write('{');
        if (kind === 'partial') res.statusCode = 206;
        if (kind === 'redirect') {
          res.statusCode = 302;
          res.setHeader('Location',address+'/other');
        }
        if (kind === 'html') res.setHeader('Content-Type','text/html');
        const alternatives = { closed:{ready:false}, 'wrong-contract':{contract:'v2'}, truthy:{ready:1}, extra:{detail:1} };
        const data = JSON.stringify({...ok,...alternatives[kind]});
        res.end(kind === 'invalid' ? '{' : kind === 'oversized' ? ' '.repeat(1024)+data : data);
      };
      await expect(execute(input)).rejects.toThrow('not ready');
      expect(calls).toHaveLength(1);
      expect(deps.inference.execute).not.toHaveBeenCalled();
      expect(await Results.countDocuments()).toBe(0);
    });

  test('a reservation ending during the probe prevents the claim',async () => {
    const input = await dispatch(1);
    respond = res => { job.state = 'cancelled'; res.end(json); };
    await expect(execute(input)).rejects.toThrow('exact Media plan');
    expect(calls).toHaveLength(1);
    expect(deps.inference.execute).not.toHaveBeenCalled();
    expect(await Results.countDocuments()).toBe(0);
  });

  test('after a successful readiness check a generation 503 stays uncertain and cannot replay',async () => {
    const input = await dispatch(1);
    deps.inference.execute.mockResolvedValueOnce({ok:false,status:503});
    await expect(execute(input)).rejects.toThrow('original Media result');
    await expect(execute(input)).rejects.toThrow('unresolved image');
    expect((await execute({op:'status',plan:input.plan})).items[0].state).toBe('uncertain');
    expect(calls).toHaveLength(1);
    expect(deps.inference.execute).toHaveBeenCalledTimes(1);
  });
});
