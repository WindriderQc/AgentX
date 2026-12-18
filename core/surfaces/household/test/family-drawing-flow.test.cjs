'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { resolve } = require('node:path');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { setTimeout:sleep } = require('node:timers/promises');
const { journey } = require('./fixtures/family-drawing-router.cjs');
const core = resolve(__dirname + '/../../../..');
const routingRoot = core;
const { harness } = require(core + '/core/surfaces/household/test/fixtures/persona-journey.cjs');
const { createConversationImages } = require(core + '/core/surfaces/household/conversation-images');
const weather = 'Quelle température fait-il dehors ?';
const create = 'Dessine un bateau fictif drôle et joli.';
const ambiguous = 'Est-ce que tu peux me montrer une image d’un jeune homme ?';
const ordinary = 'Explique les nuages.';
const ordinaryReply = 'Les nuages sont faits de minuscules gouttes.';
const drawing = '<show kind="image" source="draw" title="Bateau">Un joli petit bateau rigolo et fictif sur un lac.</show>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCecAAAAASUVORK5CYII=', 'base64');
const pngSha = createHash('sha256').update(png).digest('hex');
const opId = '12345678-1234-4123-8123-123456789abc';
const id = number => 'c2345678-1234-4123-8123-' + String(number).padStart(12, '0');

function fixture({ drawInput = create, releaseAfter = 1246, grace = 1500, recovery = 'primary', refusal = 'active', acceptError = false, holdOrdinary = false, pictureOutput = drawing, busy = true, visuals = null, artx = null, illustrated = false, beforeSettle, beforeAdmission, onFrame, failContext, configured = true, terminalAdmission, legacy = false, continuityAvailable = true, graceEnabled = true } = {}) {
  const images = {}, admitted = [], routes = new Map(), scopeReads = [], accepted = new Set();
  const ordinaryStarted=Promise.withResolvers(), ordinaryRelease=Promise.withResolvers();
  const policy = journey({ root:routingRoot, weather, create:drawInput, drawing:pictureOutput, ordinary, ordinaryReply, releaseAfter, recovery, refusal, busy,
    whenOrdinary:async()=>{ ordinaryStarted.resolve(); if(holdOrdinary) await ordinaryRelease.promise; } });
  const world = harness({
    packId:'kidx_nestor', backend:'agentx', conversationImages:images, visuals, artx,
    validClientTurnId:x=>typeof x==='string' && x.length===36, continuityExecute:continuityAvailable ? policy.runContinuity : undefined, failContext,
    conversationEnv:{ HOUSEHOLD_CONVERSATION_RELAY_ENABLED:legacy ? 'false' : 'true', HOUSEHOLD_PRIMARY_RELEASE_GRACE_ENABLED:graceEnabled ? 'true' : 'false',
      HOUSEHOLD_PRIMARY_RELEASE_GRACE_MS:String(grace) }, response:legacy || !continuityAvailable ? pictureOutput : 'UNEXPECTED BASE EXECUTION'
  });
  // Keep router config process-global only for the real run (production reads config via call options, not trust of user input).
  const scoped = { surface:'household', sessionId:world.session.sessionId, packId:'kidx_nestor', scopeId:'family' };
  let operation;
  const service = {
    status:()=>({configured,conversationProfile:{id:'klein-fast',width:1024,height:1024},
      ...(illustrated && {illustrated:{worker:'fixture',profile:'klein-fast',spaces:['family']}})}),
    listForConversation:async scope=> { assert.deepEqual(scope,scoped); return operation ? [operation] : []; },
    accept:async(request, options)=>{
      admitted.push({request,options});
      assert.deepEqual(options.conversation,scoped);
      await beforeAdmission?.();
      if(acceptError==='unknown') throw Error('Synthetic transport error without acknowledgement');
      if(acceptError==='refused') throw Object.assign(Error('Synthetic workshop refusal'),{statusCode:503,code:'IMAGE_WORKER_INELIGIBLE'});
      operation={id:opId,state:terminalAdmission || 'queued',runtimeRestored:false};
      if(acceptError==='after_insert') {
        operation.state='unknown';
        throw Object.assign(Error('Enrolment unavailable after durable insert'),{statusCode:503});
      }
      return operation;
    },
    getForConversation:async (identifier, scope)=>{
      scopeReads.push(scope);
      if(identifier!==opId || !operation || JSON.stringify(scope)!==JSON.stringify(scoped))
        throw Object.assign(Error('fixture unknown'),{statusCode:404});
      return operation;
    },
    image:async()=>({mimeType:'image/png',bytes:png})
  };
  Object.assign(images,createConversationImages({conversations:world.conversations,service,logger:{info(){}}}));
  const add=(method, pattern, fn)=>routes.set(method+' '+pattern,fn);
  images.register({ get:(p,f)=>add('GET',p,f),post:(p,f)=>add('POST',p,f), delete:(p,f)=>add('DELETE',p,f), patch:(p,f)=>add('PATCH',p,f) });
  world.conversations.acceptTurn = async row=>{
    const key=[row.sessionId,row.packId,row.scopeId,row.clientTurnId].join(':');
    const duplicate=accepted.has(key); accepted.add(key); return {duplicate};
  };
  world.conversations.settleTurn=async row=>{ await beforeSettle?.(row); return world.conversations.recordTurn(row); };
  const turn=async (text,turnId,extra={})=>{
    const frames=[];
    const res={on(){},removeListener(){},headersSent:false,writableEnded:false,
      status(){return this;},set(){return this;},write(value){this.headersSent=true;const frame=JSON.parse(value);frames.push(frame);onFrame?.(frame);},
      end(){this.writableEnded=true;}};
    const started=Date.now();
    await world.handle({params:{sessionId:world.session.sessionId},body:{text,channel:'voice',stream:true,turnId,...extra}},res,
      'child',{browser:true,packId:'kidx_nestor',modeId:world.session.modeId,scopeId:'family'});
    return {frames,result:frames.find(x=>x.type==='done')?.data||res.payload,failure:res.failure,ms:Date.now()-started};
  };
  const route=async (suffix='/:id', scope='family', identifier=opId)=>{
    const response={statusCode:200,set(){return this;}, status(n){this.statusCode=n;return this;},json(b){this.body=b;return this;},send(b){this.body=b;return this;}};
    const handler=routes.get('GET /'+scope+'/sessions/:sessionId/images'+suffix);
    await handler({params:{sessionId:scoped.sessionId,id:identifier}}, response);
    return response;
  };
  return { ...world, ...policy, admitted, turn, route, scopeReads, routes, ordinaryStarted:ordinaryStarted.promise, releaseOrdinary:ordinaryRelease.resolve, ready(){
    operation={...operation,state:'completed',runtimeRestored:true,artifact:{sha256:pngSha}};
  }, fail(){ operation={...operation,state:'failed',runtimeRestored:true,error:'Synthetic render error'}; }};
}
function syntheticRenderer(world) {
  const root={}, holders=[], keys=new Set(), network=[];
  const document={createElement(tag){
    const listeners=new Map();
    return {tag,children:[],isConnected:true,setAttribute(){},append(...nodes){this.children.push(...nodes);},
      addEventListener(name,cb){listeners.set(name,cb);},dispatch(name){listeners.get(name)?.();},
      replaceChildren(...nodes){this.children=nodes;},remove(){this.isConnected=false;}};
  }};
  const fetcher=async url=>{
    network.push(url);
    const p=url.endsWith('/images') ? '' : '/:id';
    const res=await world.route(p);
    return {ok:res.statusCode===200,status:res.statusCode,json:async()=>res.body};
  };
  runInNewContext(readFileSync(core+'/core/surfaces/household/public/conversation-images.js','utf8'),
    {window:root,document,AbortController,AbortSignal,setTimeout,clearTimeout});
  const images=root.ConversationImages;
  const board={has:key=>keys.has(key),add:block=>{keys.add(block.key);holders.push(images.create(block,{space:'family',fetcher,delay:2}));}};
  return { images, board, holders, network, fetcher };
}
const assertNoLeak = result=>assert.doesNotMatch(JSON.stringify(result), /fixture-owner-private|fixture-owner-other-model|fixture-primary\.invalid|fixture-backup\.invalid/);

test('same Family voice session: weather → primary waits and clears +1.25s → one queued drawing → next ordinary turn while image active → ready artifact',{timeout:8000},async()=>{
  const h=fixture({holdOrdinary:true});
  const weatherTurn=await h.turn(weather,id(1));
  assert.match(weatherTurn.result?.reply.text,/quatre degrés/);
  const pic=await h.turn(create,id(2));
  assert.match(pic.result?.reply.text,/file d’attente/);
  assert.ok(pic.ms>=1170,'must not retry ahead of the synthetic release notification');
  assert.ok(h.db.length>0 && h.db.length<=2,'scoped release proof lookups stay bounded');
  assert.equal(pic.result.display[0].operation.id,opId);
  assert.equal(pic.frames.filter(x=>x.type==='show').length,1);
  assert.equal(pic.result.familyDrawing,true);
  assert.deepEqual(pic.frames.filter(x=>['delta','say_end','show','done'].includes(x.type)).map(x=>x.type),
    ['delta','say_end','show','done']);
  assert.equal(pic.frames.find(x=>x.type==='delta').delta,pic.result.reply.text);
  assert.equal(pic.frames.filter(x=>x.type==='status'&&x.phase==='waiting_host').length,1);
  assert.equal(h.admitted.length,1);
  assert.equal(h.admitted[0].request.profile, 'klein-fast');
  assert.match(h.admitted[0].request.prompt, /petit bateau rigolo/);
  assert.deepEqual(h.requests.map(x=>x.role),['primary','primary','primary']);
  assert.deepEqual(h.dispatches.map(x=>x.role),['primary','primary']);
  assert.equal((await h.route()).body.operation.state,'queued');
  assert.equal((await h.route('/:id/image')).statusCode,409);
  const normal=h.turn(ordinary,id(3));
  await h.ordinaryStarted;
  assert.equal((await h.route()).body.operation.state,'queued','ordinary inference entered while its earlier drawing was still queued');
  const browser=syntheticRenderer(h);
  const base='/api/voice-personas/family/sessions/synthetic-session';
  const card=pic.frames.find(x=>x.type==='show').block;
  assert.equal(browser.images.addExplicit(base, card, browser.board),true);
  assert.equal(browser.images.addExplicit(base, pic.result.display[0], browser.board),true);
  assert.equal(browser.holders.length,1);
  assert.match(browser.holders[0].children[0].textContent,/waiting its turn/);
  assert.equal(browser.holders[0]._presentationState(),'loading');
  h.ready();
  const ready=await h.route();
  assert.equal(ready.body.operation.state,'completed');
  assert.equal(ready.body.operation.runtimeRestored,true);
  assert.match(ready.body.operation.artifact.url,/\/family\/sessions\/synthetic-session\/images\//);
  const bytes = await h.route('/:id/image');
  assert.equal(bytes.statusCode,200); assert.deepEqual(bytes.body,png);
  assert.equal(ready.body.operation.artifact.sha256,pngSha);
  const holder=browser.holders[0];
  for(let i=0;i<100 && holder.children.length===1;i++) await sleep(2);
  assert.equal(holder.children.length,2);
  assert.equal(holder._presentationState(),'loading');
  const tag=holder.children[1].children[0];
  assert.equal(tag.tag,'img');
  assert.equal(tag.src,ready.body.operation.artifact.url);
  tag.dispatch('load');
  assert.equal(holder._presentationState(),'visible');
  assert.equal(browser.network.length,1);
  await browser.images.resume(base, block=>browser.images.addExplicit(base,block,browser.board), {fetcher:browser.fetcher});
  assert.equal(browser.holders.length,1);
  assert.match(browser.network.at(-1),/\/images$/);
  holder._dispose();
  h.releaseOrdinary();
  const next=await normal;
  assert.match(next.result?.reply.text,/minuscules gouttes/);
  assert.equal(h.dispatches.at(-1).role,'primary');
  assert.equal((await h.turn(create,id(2))).result?.replayed,false);
  assert.equal(h.admitted.length,1);
  assert.equal((await h.route('/:id','private')).statusCode,404);
  assert.equal((await h.route('/:id','family',id(9))).statusCode,404);
  assert.equal(h.routes.has('POST /family/sessions/:sessionId/images'),false);
  assertNoLeak([weatherTurn,pic,next,ready.body]);
});

test('sustained busy is truthful no queue, with no guardian or hidden fallback; ambiguity has no lookup or presentation',async()=>{
  const h=fixture({ releaseAfter:-1, grace:400 });
  const picture=await h.turn(create,id(1));
  assert.equal(picture.result?.reply.text,'Big Brain traite une autre demande. Je n’ai pas pu lancer ton dessin.');
  assert.equal(picture.frames.some(x=>x.type==='show'),false);
  assert.deepEqual(h.requests.map(x=>x.role),['primary']);
  assert.deepEqual(h.dispatches,[]);
  assert.equal(h.admitted.length,0);
  const exact=await h.turn(ambiguous,id(2));
  assert.match(exact.result?.reply.text,/catalogue d’images publiques|source publique.*approuvée/);
  assert.equal(exact.frames.some(x=>x.type==='show'),false);
  assert.equal(h.admitted.length,0);
  assert.equal(h.requests.length,1);
  assert.equal(h.sent.length,0);
  assertNoLeak([picture,exact]);
  assert.match((await h.turn(ordinary,id(3))).result?.reply.text,/minuscules gouttes/);
});

test('ambiguous infrastructure outcome does not start Gardien, retry a third time, or admit an image',async()=>{
  const h=fixture({ releaseAfter:0, recovery:'ambiguous' });
  const pic=await h.turn(create,id(1));
  assert.match(pic.result?.reply.text,/Aucune image n’a été lancée/);
  assert.equal(h.admitted.length,0);
  assert.deepEqual(h.requests.map(x=>x.role),['primary','primary']);
  assert.deepEqual(h.dispatches,[]);
  assertNoLeak(pic);
});

test('free primary: no draw marker, shortened marker, or raw premature promise never starts an image',async()=>{
  for(const pictureOutput of ['SENTINEL-MODEL: Ton dessin est prêt.', drawing.replace('</show>',''),
    'Ton dessin est prêt. Quelles étapes manquent ?', '<show kind="image" source="draw">Quelles étapes ?']) {
    const h=fixture({busy:false,pictureOutput});
    const result=await h.turn(create,id(4));
    assert.match(result.result?.reply.text,/Aucune image n’a été lancée/);
    assert.doesNotMatch(JSON.stringify(result),/SENTINEL-MODEL|Ton dessin est prêt/);
    assert.equal(h.admitted.length,0);
    assert.equal(result.frames.some(x=>x.type==='show'),false);
    assert.deepEqual(h.dispatches.map(x=>x.role),['primary']);
  }
});

test('a drawing clarification asks for missing details once without quoting model text or submitting', async () => {
  for (const [drawInput, pictureOutput, reply] of [
    ['Pourrais-tu me créer une image de notre recette ?', 'Quelles étapes du projet SENTINEL veux-tu représenter ?',
      'Quelles étapes veux-tu que je dessine, et dans quel ordre ?'],
    ['Could you draw our mascot?', 'What does your SENTINEL look like?', 'What would you like me to include in the drawing?']
  ]) {
    const h = fixture({ drawInput, busy: false, pictureOutput });
    const turn = await h.turn(drawInput, id(906));
    assert.equal(turn.result.familyDrawing, true);
    assert.equal(turn.result.reply.text, reply);
    assert.equal(h.turns[0].replyText, reply);
    assert.deepEqual(turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta), [reply]);
    assert.equal(turn.frames.filter(frame => frame.type === 'say_end').length, 1);
    assert.equal(turn.frames.some(frame => frame.type === 'show'), false);
    assert.doesNotMatch(JSON.stringify([turn, h.turns]), /SENTINEL/);
    assert.equal(h.requests.length, 1);
    assert.equal(h.admitted.length, 0);
  }
});

test('local refusal, lost accept after insertion and opaque transport failure remain distinct and never retry',async()=>{
  const refused=fixture({busy:false,configured:false});
  assert.match((await refused.turn(create,id(5))).result?.reply.text,/Aucune image n’a été lancée/);
  assert.equal(refused.admitted.length,0);
  for(const acceptError of ['after_insert','unknown']) {
    const h=fixture({busy:false,acceptError});
    const result=await h.turn(create,id(5));
    assert.match(result.result?.reply.text,/pas pu vérifier.*ne vais pas en lancer un autre/);
    assert.doesNotMatch(result.result?.reply.text,/attente|dessin est prêt|Aucune image n’a été lancée/);
    assert.equal(h.admitted.length,1);
    assert.equal(result.frames.some(x=>x.type==='show'&&x.block.operation?.id),false);
    assert.equal((await h.route()).statusCode,acceptError==='after_insert' ? 200 : 404);
    assert.equal((await h.turn(create,id(5))).result?.replayed,false);
    assert.equal(h.admitted.length,1);
  }
});

test('known failed, cancelled and archive_failed receipts do not deny dispatch',async()=>{
  for(const [state,phrase] of [['failed',/a échoué/],['cancelled',/a été annulée/],['archive_failed',/pas pu être enregistré/]]) {
    const h=fixture({busy:false,terminalAdmission:state});
    const result=await h.turn(create,id(7));
    assert.match(result.result?.reply.text,phrase);
    assert.doesNotMatch(result.result?.reply.text,/Aucune image n’a été lancée|file d’attente/);
    assert.equal(result.result.display[0].operation.state,state);
    assert.equal(h.admitted.length,1);
  }
});

test('later render failure remains a failed scoped receipt, never shows pixels, ordinary next reply works',async()=>{
  const h=fixture({busy:false});
  const result=await h.turn(create,id(6));
  assert.match(result.result?.reply.text,/file d’attente/);
  const renderer=syntheticRenderer(h), base='/api/voice-personas/family/sessions/synthetic-session';
  renderer.images.addExplicit(base, result.frames.find(x=>x.type==='show').block, renderer.board);
  h.fail();
  const status=await h.route();
  assert.equal(status.body.operation.state,'failed');
  assert.equal((await h.route('/:id/image')).statusCode,409);
  const view=renderer.holders[0];
  for(let i=0;i<100 && /waiting/.test(view.children[0].textContent);i++) await sleep(2);
  assert.equal(view.children.some(x=>x.children.some(child=>child.tag==='img')),false);
  assert.notEqual(view._presentationState(),'visible');
  view._dispose();
  assert.match((await h.turn(ordinary,id(7))).result?.reply.text,/minuscules gouttes/);
  assert.equal(h.admitted.length,1);
});

test('#1553 known public animal lookup stays separate from explicit creation',async()=>{
  const searches=[];
  const h=fixture({busy:false,visuals:{sources:()=>['web'],present:async(block,options)=>{
    searches.push({block,options});
    return {...block,status:'found',image:{url:'/synthetic/fox.png'}};
  }}});
  const found=await h.turn('Peux-tu me montrer une image de renard ?',id(8));
  assert.match(found.result?.reply.text,/trouvé une image/);
  assert.equal(searches.length,1);
  assert.equal(searches[0].block.source,'web');
  assert.match(searches[0].block.body,/renard/i);
  assert.deepEqual(h.dispatches,[]); assert.deepEqual(h.admitted,[]);
  const draw=await h.turn(create,id(9));
  assert.match(draw.result?.reply.text,/file d’attente/);
  assert.equal(searches.length,1); assert.equal(h.admitted.length,1);
});

test('a polite conditional drawing request goes directly to one receipt without a scene preamble', async () => {
  const drawInput = 'Est-ce que tu pourrais me dessiner une image de voilier ?';
  const h = fixture({ busy: false, drawInput });
  const turn = await h.turn(drawInput, id(905));
  assert.equal(turn.result.familyDrawing, true);
  assert.equal(h.admitted.length, 1);
  assert.equal(h.requests.length, 1);
  assert.deepEqual(turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta), [turn.result.reply.text]);
  assert.match(turn.result.reply.text, /file d’attente/);
});

test('qualified explicit draw does not request contextual scenes even if old mode is configured',async()=>{
  const h=fixture({busy:false,illustrated:true});
  const result=await h.turn(create,id(10));
  assert.match(result.result?.reply.text,/file d’attente/);
  assert.ok(h.requests[0].system.includes('exactly one complete source="draw"'));
  assert.doesNotMatch(h.requests[0].system,/Illustrated mode is on|source="scene"/);
  assert.equal(h.admitted.length,1);
});

test('voice acknowledgment follows verified acceptance but precedes durable turn closure',async()=>{
  const entered=Promise.withResolvers(), finish=Promise.withResolvers(), events=[];
  const h=fixture({busy:false,beforeSettle:async()=>{entered.resolve(); await finish.promise;},onFrame:frame=>events.push(frame)});
  const pending=h.turn(create,id(1));
  try {
    await entered.promise;
    assert.equal(h.admitted.length,1);
    assert.deepEqual(events.filter(x=>['delta','say_end','show','done'].includes(x.type)).map(x=>x.type),['delta','say_end','show']);
    assert.match(events.find(x=>x.type==='delta').delta,/file d’attente/);
  } finally {finish.resolve();}
  assert.equal((await pending).result.familyDrawing,true);
});

test('a standalone text drawing uses the principal once, without opening a view or re-admitting a duplicate',async()=>{
  const drawInput = 'Dessine une patinoire sur un lac gelé en hiver, avec deux buts rouges, des sapins et un chalet, '
    + 'des enfants qui jouent au hockey, des montagnes au loin et un ciel immense avec une aurore boréale. Style affiche de voyage, sans texte.';
  assert.ok(drawInput.length>220);
  const h = fixture({busy:false,drawInput});
  const typed = await h.turn(drawInput,id(1),{channel:'text'});
  assert.equal(typed.result?.familyDrawing,true);
  assert.equal(typed.result.handoff,undefined);
  assert.deepEqual(typed.result.display.map(b=>[b.kind,b.operation?.id]),[['image',opId]]);
  assert.equal(typed.frames.filter(frame=>frame.type==='show').length,1);
  assert.deepEqual(h.requests.map(x=>x.role),['primary']);
  assert.ok(h.requests[0].system.includes(require('../family-picture-intent').qualifierInstruction));
  await h.turn(drawInput,id(1),{channel:'text'});
  assert.equal(h.admitted.length,1);
  assert.equal(h.dispatches.length,1);
});

test('a busy principal cannot leave a typed creation to a relay that lacks drawing tools',async()=>{
  const h=fixture({releaseAfter:-1,grace:400});
  const typed=await h.turn(create,id(1),{channel:'text'});
  assert.match(typed.result.reply.text,/pas pu lancer ton dessin/);
  assert.deepEqual(h.requests.map(x=>x.role),['primary']);
  assert.equal(h.admitted.length,0);
  assert.equal(typed.frames.some(x=>x.type==='show'),false);
});

test('a typed drawing without a draw block cannot admit a picture',async()=>{
  const h=fixture({busy:false,pictureOutput:'Une réponse fictive sans demande de génération.'});
  const typed=await h.turn(create,id(1),{channel:'text'});
  assert.equal(typed.result?.familyDrawing,true);
  assert.match(typed.result.reply.text,/Aucune image/);
  assert.equal(h.admitted.length,0);
});

test('typed edits, lookups, mixed requests and untrusted inputs stay outside standalone drawing qualification',()=>{
  const {explicitCreation}=require('../family-picture-intent');
  const req={session:{packId:'kidx_nestor',scopeId:'family'},turnId:id(1),channel:'text',backend:'agentx',available:true,safety:{flagIds:[]}};
  for(const text of ['Draw a red bird.', 'Dessine une patinoire en 3D.', 'Peux-tu me dessiner un chat ?', 'Crée une image de lapin.']){
    assert.equal(explicitCreation({...req,text}),true,text);
  }
  for(const text of [ambiguous,'Montre la Terre en 3D.', 'Dessine un lapin et ouvre la Terre.',
    'Dessine un ours. Explique les saisons.', 'Dessine le même ours.', 'Dessine un lapin sur la photo précédente.', 'Draw a bird on picture 4.', 'Draw a lake like the previous picture.',
    'Dessine un hibou comme sur la photo.', 'Dessine un poisson sur la photo précédente.']){
    assert.equal(explicitCreation({...req,text}),false,text);
  }
  for(const change of [{available:false},{turnId:null},{backend:'openclaw'},{safety:{flagIds:['boundary']}},
    {session:{...req.session,ephemeral:true}},{session:{...req.session,scopeId:'personal'}}]){
    assert.equal(explicitCreation({...req,text:create,...change}),false);
  }
});

test('qualified drawing works while all irrelevant context dependencies reject', async ctx=>{
  const unavailable=()=>assert.fail('Irrelevant context cannot be read by a qualified drawing');
  const h=fixture({busy:false,failContext:unavailable});
  h.conversations.listTurns=unavailable;
  const spies=[
    ctx.mock.method(require('../family-pages'),'forTurn',unavailable),
    ctx.mock.method(require('../nestor-knowledge'),'retrieve',unavailable),
    ctx.mock.method(require('../living-source-context'),'prepareLivingSourceContext',unavailable)
  ];
  const result=await h.turn(create,id(3));
  assert.match(result.result?.reply.text,/file d’attente/);
  assert.equal(result.result.familyDrawing,true);
  assert.equal(h.admitted.length,1);
  for(const spy of spies)assert.equal(spy.mock.callCount(),0);
});

test('relay disabled or unavailable leaves direct legacy drawing behavior intact',async()=>{
  for(const choice of [{legacy:true},{continuityAvailable:false}]) {
    const h=fixture({busy:false,...choice});
    const result=await h.turn(create,id(4));
    assert.notEqual(result.result?.familyDrawing,true);
    assert.equal(result.result?.display[0].operation.state,'queued');
    assert.equal(h.admitted.length,1);
    assert.equal(h.dispatches.length,0);
  }
});

test('optional near-release grace off makes no busy retry but does not disable verified dedicated primary',async()=>{
  const free=fixture({busy:false,graceEnabled:false});
  assert.match((await free.turn(create,id(1))).result?.reply.text,/file d’attente/);
  const held=fixture({busy:true,graceEnabled:false});
  assert.equal((await held.turn(create,id(1))).result?.reply.text,'Big Brain traite une autre demande. Je n’ai pas pu lancer ton dessin.');
  assert.deepEqual(held.requests.map(row=>row.role),['primary']);
  assert.equal(held.admitted.length,0);
});

test('a conversational Family drawing refusal is spoken and retained before say_end', async () => {
  const h = fixture({ legacy: true, acceptError: 'unknown' });
  const turn = await h.turn('Peux-tu imaginer un petit bateau et me faire un joli dessin?', id(892));
  const spoken = turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta).join('');
  assert.match(spoken, /pas pu confirmer le lancement/);
  assert.match(turn.result.reply.text, /pas pu confirmer le lancement/);
  assert.match(turn.result.written.segments.at(-1).text, /pas pu confirmer le lancement/);
  const correction = turn.frames.findIndex(frame => frame.type === 'delta' && frame.delta.includes('pas pu confirmer'));
  assert.ok(correction < turn.frames.findIndex(frame => frame.type === 'say_end'));
  assert.equal(h.admitted.length, 1);
});

test('a refused conversational Family drawing is not presented as available and the next turn works', async () => {
  const h = fixture({ legacy: true, acceptError: 'refused' });
  const turn = await h.turn('Peux-tu imaginer un petit bateau et me faire un joli dessin?', id(893));
  assert.equal(turn.result.display[0].status, 'failed');
  assert.equal(turn.result.display[0].operation, undefined);
  assert.match(turn.result.reply.text, /pas réussi à lancer le dessin/);
  assert.doesNotMatch(turn.result.reply.text, /à l’écran/);
  assert.equal(h.admitted.length, 1);
  const next = await h.turn(ordinary, id(894));
  assert.ok(next.result?.reply.text);
  assert.equal(next.frames.filter(frame => frame.type === 'say_end').length, 1);
});

test('a 503 after durable insertion stays uncertain in the normal Family stream', async () => {
  const h = fixture({ legacy: true, acceptError: 'after_insert', pictureOutput: 'Bonne idée! ' + drawing });
  const turn = await h.turn('Peux-tu imaginer un petit bateau et me faire un joli dessin?', id(895));
  assert.equal(turn.result.display[0].status, 'unknown');
  assert.match(turn.result.reply.text, /pas pu confirmer le lancement/);
  assert.equal(h.admitted.length, 1);
  assert.equal((await h.route()).body.operation.state, 'unknown');
  const first = turn.frames.findIndex(f => f.type === 'delta' && f.delta.includes('Bonne'));
  const refusal = turn.frames.findIndex(f => f.type === 'delta' && f.delta.includes('pas pu confirmer'));
  assert.ok(first >= 0 && first < refusal);
  assert.equal(turn.frames.filter(f => f.type === 'say_end').length, 1);
});

test('ordinary Family draws read the scoped receipt instead of pointing at a missing picture', async () => {
  for (const [receipt, expected] of [
    ['cancelled', /annul/], ['queued', /file d['’]attente/], ['unknown', /pas pu vérifier/],
    ['failed', /échoué/], ['archive_failed', /enregistré/]
  ]) {
    const h = fixture({ legacy: true, terminalAdmission: receipt, pictureOutput: drawing + drawing });
    const turn = await h.turn('Peux-tu imaginer un petit bateau et me faire un joli dessin?', id(896));
    assert.equal(turn.result.display[0].operation.state, receipt);
    assert.equal(h.admitted.length, 1, 'redundant draw is not submitted');
    assert.match(turn.result.reply.text, expected);
    assert.doesNotMatch(turn.result.reply.text, /à l’écran|pas réussi à lancer/);
    const delta = turn.frames.filter(frame => frame.type === 'delta');
    assert.equal(delta.length, 1);
    assert.match(delta[0].delta, expected);
    const next = await h.turn(ordinary, id(897));
    assert.ok(next.result?.reply.text);
  }
});

function artxRounds(opening, answer, calls = 1) {
  const artx = { activity() {}, observe: () => ({ status: 'unavailable' }),
    read: () => ({ status: 'available', current: { snapshotId: 'synthetic-snapshot' } }),
    present: async () => ({ state: 'selected' }) };
  let round = 0;
  const pictureOutput = () => {
    const select = round++ < calls;
    const text = select ? opening : answer;
    return { ok: true, metadata: {}, completion: Promise.resolve({ completed: true, terminalComplete: true }),
      stream: (async function* () {
        for (const token of text.match(/[\s\S]{1,3}/g)) yield JSON.stringify({ message: { content: token } }) + '\n';
        if (select) yield JSON.stringify({ message: { tool_calls: [{ function: { name: 'artx_present', arguments: { mode: 'sky' } } }] } }) + '\n';
        yield '{"done":true}\n';
      })() };
  };
  return { legacy: true, artx, pictureOutput };
}

test('Family voice announces only the drawing receipt across an ArtX round', async () => {
  const opening = 'Je prépare un dessin de voilier.';
  const answer = opening + '\n\nVoici un dessin de chalutier :\n' + drawing;
  const h = fixture({ ...artxRounds(opening, answer), terminalAdmission: 'accepted' });
  const turn = await h.turn('Un petit voilier en image, ça serait possible ?', id(901), { artx: { displayId: 'synthetic-canvas' } });
  assert.deepEqual(turn.result.tools.receipts.map(row => [row.tool, row.status]), [['artx_present', 'completed']]);
  assert.equal(h.admitted.length, 1);
  const notice = 'Ta demande de dessin a été acceptée.';
  assert.deepEqual(turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta), [notice]);
  assert.equal(turn.frames.filter(frame => frame.type === 'say_end').length, 1);
  assert.equal(turn.result.reply.text, notice);
  assert.equal(h.turns[0].replyText, notice);
  const saved = require('../turn-presentation').presentationForTurn(h.turns[0], { childSafe: true });
  assert.equal(saved.written.status, 'complete');
  assert.deepEqual(saved.written.segments.filter(row => row.kind === 'display').map(row => row.blockId), [saved.display[0].id]);
  assert.equal(saved.display[0].operation.id, opId);
  assert.equal(saved.display[0].key, 'image:' + opId);
});

test('a second ArtX attempt is refused and speech reports an unconfirmed drawing only once', async () => {
  const h = fixture({ ...artxRounds('Je prépare une illustration du lac.', 'Voici une illustration : ' + drawing, 2), acceptError: 'after_insert' });
  const turn = await h.turn('Et un bateau sur le lac ?', id(902), { artx: { displayId: 'synthetic-canvas' } });
  assert.equal(h.admitted.length, 1);
  const spoken = turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta);
  assert.equal(spoken.length, 1);
  assert.match(spoken[0], /pas pu confirmer/);
  assert.equal(turn.result.reply.text, spoken[0]);
});

test('ordinary speech, repetitions outside drawing announcements and genuine explanations survive ArtX', async () => {
  const sentence = 'Bravo ! ';
  const h = fixture(artxRounds(sentence, sentence + 'Un voilier se déplace avec le vent. ' + drawing));
  const turn = await h.turn('Comment avance le voilier ?', id(903), { artx: { displayId: 'synthetic-canvas' } });
  const spoken = turn.frames.filter(frame => frame.type === 'delta').map(frame => frame.delta).join('');
  assert.match(spoken, /^Bravo ! Bravo ! Un voilier se déplace avec le vent\./);
  assert.match(spoken, /file d’attente/);
  const untouched = fixture(artxRounds('Je prépare une image mentale. ', 'Imagine un bateau bleu.'));
  const other = await untouched.turn('Un jeu de mémoire ?', id(904), { artx: { displayId: 'synthetic-canvas' } });
  assert.equal(other.result.reply.text, 'Je prépare une image mentale. Imagine un bateau bleu.');
  assert.equal(untouched.admitted.length, 0);
});

test('browser speech chunker can synthesize the first sentence while drawing admission is pending', { timeout: 3000 }, async () => {
  const { nextSpeechChunkLength } = require(core + '/core/public/js/voice/browser-conversation.js');
  const waiting = Promise.withResolvers(), release = Promise.withResolvers();
  const opening = 'Les bateaux flottent parce que leur coque déplace assez d’eau.';
  let pending = '';
  const ready = [];
  const h = fixture({ legacy: true, pictureOutput: opening + drawing, acceptError: 'refused',
    beforeAdmission: async () => { waiting.resolve(); await release.promise; },
    onFrame(frame) {
      if (frame.type === 'delta') {
        pending += frame.delta;
        let length;
        while ((length = nextSpeechChunkLength(pending, !ready.length))) {
          ready.push(pending.slice(0, length).trim());
          pending = pending.slice(length);
        }
      }
      if (frame.type === 'say_end' && pending.trim()) { ready.push(pending.trim()); pending = ''; }
    }
  });
  const turn = h.turn('Explique pourquoi ça flotte, puis fais-moi un dessin du bateau.', id(898));
  await waiting.promise;
  try { assert.deepEqual(ready, [opening]); } finally { release.resolve(); }
  const done = await turn;
  assert.match(ready[1], /pas réussi à lancer/);
  assert.equal(ready.length, 2);
  assert.equal(done.frames.filter(frame => frame.type === 'say_end').length, 1);
  assert.ok((await h.turn(ordinary, id(899))).result?.reply.text);
});

test('named logos use the primary for the scene alone and the active browser for the plan', async t => {
  const library = require('../../../src/services/images/familyVisuals');
  const rows = ['Mont', 'Vague'].map((name,i)=>({id:id(701+i),name,version:2,uses:['sticker']}));
  t.mock.method(library,'list',async use=>{assert.equal(use,'sticker');return rows;});
  for (const channel of ['text','voice']) {
    const h = fixture({ busy:false, drawInput:'dessine un bateau' });
    const turn = await h.turn('Nestor, dessine un bateau avec les logos Mont et Vague.', id(730), { channel });
    assert.equal(h.admitted.length,1);
    assert.match(h.admitted[0].request.prompt,/uncluttered space/);
    assert.equal(h.requests.length,1);
    assert.equal(h.requests[0].role,'primary');
    assert.doesNotMatch(h.requests[0].text,/Mont|Vague/);
    const show = turn.frames.find(frame=>frame.type==='show');
    assert.deepEqual(show.logoPlan,{layout:'frame',items:rows.map(({id,version})=>({id,version,role:'badge'}))});
    for(const row of rows) assert(!JSON.stringify([h.requests,h.turns,h.admitted,turn.result]).includes(row.id));
    await h.turn('Nestor, dessine un bateau avec les logos Mont et Vague.',id(730),{channel});
    assert.equal(h.admitted.length,1);
  }
});

test('unknown or ambiguous shares stop before inference, unavailable primary never supplies a plan',async t=>{
  const library = require('../../../src/services/images/familyVisuals');
  const rows = ['Mont','Mont','Vague'].map((name,i)=>({id:id(771+i),name,version:1,uses:['sticker']}));
  t.mock.method(library,'list',async()=>rows);
  const h = fixture({busy:false,drawInput:'Dessine un bateau'});
  const missing=await h.turn('Dessine un bateau avec les logos Inconnu et Vague.',id(761));
  assert.match(missing.result.reply.text,/trouve pas/);
  const duplicate=await h.turn('Dessine un bateau avec les logos Mont et Vague.',id(762));
  assert.match(duplicate.result.reply.text,/même nom/);
  assert.equal(h.admitted.length+h.requests.length,0);
  rows.shift();
  const unavailable=fixture({busy:false,drawInput:'Dessine un bateau',continuityAvailable:false});
  const blocked=await unavailable.turn('Dessine un bateau avec les logos Mont et Vague.',id(763));
  assert(!blocked.frames.some(frame=>frame.logoPlan));
  assert.equal(unavailable.sent.length+unavailable.admitted.length,0);
});
