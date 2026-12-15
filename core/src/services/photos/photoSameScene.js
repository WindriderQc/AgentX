'use strict';
const { fingerprint, near } = require('./photoLibrarySimilarity');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const { groupPatterns } = require('./photoFolderVisibility');
const { fail } = require('./importFiles');
const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f-]{36}$/i;
const stamp = 'metadata.exif.dateTimeOriginal';
const WINDOW = 32e3, CANDIDATES = 12, SHOWN = 8;
const exif = card => card.metadata?.exif || {};

function timeOf(value) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    ? Date.parse(value) : NaN;
}
function device(card) {
  const {make,model} = exif(card);
  if (typeof model !== 'string' || !model.trim()) return '';
  return [typeof make === 'string' ? make.trim().toLowerCase() : '', model.trim().toLowerCase()].join('/');
}
function minutePrefixes(local) {
  const center = Date.parse(local.slice(0,16)+':00Z');
  return [-60000,0,60000].map(offset=>new Date(center+offset).toISOString().slice(0,16))
    .map(v=>new RegExp('^'+v+':'));
}
function hamming(a,b) {
  let xor=BigInt('0x'+a)^BigInt('0x'+b), count=0;
  while (xor) { count++; xor &= xor-1n; }
  return count;
}
function score(a,b,{camera,delta}) {
  if (!camera && (delta>10000 || !near(a,b,true))) return null;
  if (a.variance<100 || b.variance<100 || Math.abs(Math.log(a.aspect/b.aspect))>0.12) return null;
  const p=hamming(a.phash,b.phash),d=hamming(a.dhash,b.dhash);
  const c=a.colour.reduce((sum,x,i)=>sum+Math.abs(x-b.colour[i]),0)/48;
  return p<=14 && d<=14 && c<=16 ? p+d+c+delta/10000 : null;
}
function createPhotoSameScene({ config, cards, client, folders, decisions, excluded = loadExcludedGalleryContent,
  calculate = fingerprint } = {}) {
  let inflight = 0;
  const cache=new Map();
  async function visual(card) {
    if (!UUID.test(card.assetId || '')) return null;
    const key=card._id+':'+card.assetId, prior=cache.get(key);
    if(prior && prior.expires>Date.now()) return prior.value;
    const value=(async()=>{
      try { return await calculate((await client.image('/assets/'+card.assetId+'/thumbnail?size=preview')).bytes); }
      catch { return null; }
    })();
    cache.set(key,{value,expires:Date.now()+5*60e3});
    if(cache.size>100) cache.delete(cache.keys().next().value);
    const result=await value;
    if(!result && cache.get(key)?.value===value) cache.delete(key);
    return result;
  }
  const selection = {_id:1,assetId:1,metadata:1,projection:1,review:1,frame:1,pendingDecision:1,
    'analysis.analysisId':1,'analysis.card.proposal':1,'analysis.card.provenance.createdAt':1};
  function row(card, pending) {
    return {sha256:card._id,assetId:card.assetId,metadata:card.metadata,proposal:card.analysis.card.proposal,
      analyzedAt:card.analysis.card.provenance?.createdAt || null, source:card.projection,review:card.review,frame:card.frame,pendingDecision:!!card.pendingDecision,
      ...(pending && {pendingIntent:{writeId:pending._id,kind:pending.kind,expectedRevision:pending.expectedRevision,value:pending.value}})};
  }
  return async function scene({sha256}={}) {
    if(typeof sha256!=='string'||!SHA.test(sha256)) throw fail('INVALID_SCENE_ANCHOR','Expected a photo identity');
    const fixed=config();
    if(!fixed?.libraryId) throw fail('PHOTO_PROCESSING_NOT_CONFIGURED','Photo library is not configured');
    if(inflight>=2) return {state:'busy',results:[]};
    inflight++;
    try {
      const groups = await folders.groups(fixed.libraryId);
      const base={libraryId:fixed.libraryId,'metadata.type':'IMAGE','analysis.state':'completed',
        'analysis.card.proposal.description':{$type:'string'},
        ...(groups.length?{'projection.relativePath':{$nin:groupPatterns(groups)}}:{})};
      const skip=excluded();
      if(skip.includes(sha256)) return {state:'unavailable',results:[]};
      const anchor=await cards.findOne({...base,_id:sha256},selection).maxTimeMS(4000).lean();
      if(!anchor) return {state:'unavailable',results:[]};
      const local=exif(anchor).dateTimeOriginal, at=timeOf(local);
      if(!Number.isFinite(at)) return {state:'no-capture-time',results:[]};
      const prefix=minutePrefixes(local), camera=device(anchor);
      const scope={...base,_id:{$nin:[sha256,...skip]}};
      const [before,after]=await Promise.all([
        cards.find({...scope,[stamp]:{$in:prefix,$lte:local}},selection).sort({[stamp]:-1,_id:1}).limit(32).maxTimeMS(4000).lean(),
        cards.find({...scope,[stamp]:{$in:prefix,$gt:local}},selection).sort({[stamp]:1,_id:1}).limit(32).maxTimeMS(4000).lean(),
      ]);
      const candidates=[...before,...after].map(card=>{
        const other=device(card), delta=Math.abs(timeOf(exif(card).dateTimeOriginal)-at);
        return {card, delta, camera:!!(camera && other && camera===other), rejected:!!(camera && other && camera!==other)};
      }).filter(x=>!x.rejected && x.delta<=WINDOW).sort((l,r)=>l.delta-r.delta||l.card._id.localeCompare(r.card._id)).slice(0,CANDIDATES);
      const preferred=await visual(anchor);
      if(!preferred) return {state:'preview-unavailable',results:[]};
      const matches=[];
      let unavailable=0;
      // Two local previews at a time; no model, filesystem scan or persistent similarity index.
      for(let i=0;i<candidates.length;i+=2) {
        const batch=await Promise.all(candidates.slice(i,i+2).map(async x=>{
          const p=await visual(x.card);
          if(!p) {unavailable++;return null;}
          const rank=score(preferred,p,x);
          return rank===null ? null : {...x,rank};
        }));
        matches.push(...batch.filter(Boolean));
      }
      const chosen=[anchor,...matches.sort((a,b)=>a.rank-b.rank).slice(0,SHOWN-1).map(x=>x.card)]
        .sort((a,b)=>timeOf(exif(a).dateTimeOriginal)-timeOf(exif(b).dateTimeOriginal)||a._id.localeCompare(b._id));
      const ids=chosen.map(x=>x.pendingDecision).filter(Boolean);
      const intents=ids.length ? await decisions.find({_id:{$in:ids}}).maxTimeMS(4000).lean() : [];
      const byId=new Map(intents.map(x=>[String(x._id),x]));
      return {state:'ready',results:chosen.map(card=>row(card,byId.get(String(card.pendingDecision)))),
        compared:candidates.length-unavailable, unavailable};
    } finally {inflight--;}
  };
}
module.exports = { createPhotoSameScene, score, timeOf, minutePrefixes };
