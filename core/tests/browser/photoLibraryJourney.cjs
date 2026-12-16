'use strict';
const assert = require('node:assert/strict'), path = require('node:path'), fs = require('node:fs/promises'), os = require('node:os');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { registerPhone } = require('../../surfaces/diskx/phone');
const { query } = require('../../src/services/photos/photoLibraryBrowse');
(async () => {
  const calls = [], writes = new Map(), rows = Array.from({ length: 82 }, (_, i) => ({
    sha256: i.toString(16).padStart(64,'0'), assetId: 'fixture-'+i,
    proposal: { description: i === 81 ? '<img onerror=alert(1)> Un souvenir de la montagne' : 'Un paysage de démonstration '+(i+1),
      tags: ['nature', 'demo'], quality: i >= 60 || i % 3 ? 'bonne' : 'moyenne', frameSuitability: i >= 60 ? 'oui' : 'non',
      privacyReview: i === 80, reasons: ['Composition de démonstration'] },
    metadata: { type: 'IMAGE', exif: { city: 'Ville de démonstration', dateTimeOriginal: '2026-01-02T12:00:00Z' } },
    review: { revision: 0, approved: false }, frame: { revision: 0, selected: false },
  }));
  const folder = {group:'a'.repeat(64),label:'Exemple/Cache',count:1,frameCount:0};
  rows[0].source = {runId:'synthetic-run',relativePath:'opaque/cache/image.jpg'};
  let folderHidden = false;
  let effects = 0, mediaPreviews = 0, lose = true, unavailable = false;
  const paused = { paused: true, revision: 5, inFlight: [] };
  function library(input) {
    const q=query(input);
    const eligible=r=>r.proposal.frameSuitability==='oui'&&!r.proposal.privacyReview&&!r.frame.selected&&!r.frame.revision;
    const groupId=r=>[60,61,...(q.similarity==='relaxed'?[62]:[])].some(i=>rows[i].sha256===r.sha256)?rows[60].sha256:r.sha256;
    const matches = rows.filter(r => (!folderHidden || r !== rows[0] || input.filter === 'frame') && (!input.search || r.proposal.description.toLowerCase().includes(input.search.toLowerCase()))
      && (!input.quality || input.quality === 'all' || r.proposal.quality === input.quality)
      && (!q.group || groupId(r)===q.group)
      && (!input.filter || input.filter === 'all' || input.filter === 'suggested' && eligible(r)
        || input.filter === 'frame' && r.frame.selected || input.filter === 'review' && !r.review.approved
        || input.filter === 'reviewed' && r.review.approved || input.filter === 'privacy' && r.proposal.privacyReview));
    const grouped=q.similarity!=='all'&&!q.group,groups=new Map();
    for(const r of matches){const key=grouped?groupId(r):r.sha256;const prior=groups.get(key);if(prior)prior.similarity.size++;
      else groups.set(key,{...r,suggestion:{eligible:eligible(r)},similarity:{groupId:groupId(r),size:1}});}
    const visible=[...groups.values()];
    return { configured: true, frameEnabled: true, control: paused, total: visible.length, offset: input.offset || 0, limit: input.limit || 60,
      similarity:{mode:grouped?'grouped':'all',relaxedAvailable:true,relaxed:q.similarity==='relaxed',indexed:rows.length,total:rows.length,images:matches.length,observedAt:new Date().toISOString()},
      summary: { total: rows.length, suggested: rows.filter(eligible).length,
        frame: rows.filter(r => r.frame.selected).length, review: rows.filter(r => !r.review.approved).length,
        reviewed: rows.filter(r => r.review.approved).length, privacy: 1 },
      results: structuredClone(visible.slice(input.offset || 0, (input.offset || 0)+(input.limit || 60))) };
  }
  let inventoryState = 'complete';
  const processing = {
    mediaInventory:async()=>{
      if (inventoryState === 'offline') return {state:'unavailable'};
      if (inventoryState === 'legacy') return {state:'indexed',total:24962};
      if (inventoryState === 'unknown') return {state:'indexed',total:35,
        coverage:{distinct:0, analyzed:0, pending:0, duplicates:0, unconfirmed:35, excluded:0}};
      return {state:'indexed',total:24962,coverage:{distinct:2000,analyzed:450,pending:1550,duplicates:710,
        unconfirmed:22000,excluded:252}};
    },
    mediaPreview:async token=>{ assert.equal(token,'fixture'); mediaPreviews++; return null; },
    mediaBrowse:async input=>{
      calls.push(input);
      return {state:'indexed',page:input.page,limit:36,total:100,
        results:[{name:input.page===1?'avant-analyse.jpg':'page-suivante.jpg',directory:'Démo',
          state:'pending',preview:'/api/phone-media/processing/media-preview?token=fixture'},
          {name:'deja-analysee.jpg',directory:'Démo',state:'analyzed',description:'<img> Plage de démonstration'}]};
    },
    folders:async()=>folderHidden?[folder]:[],
    folderPreview:async input=>{assert.equal(input.sha256,rows[0].sha256);return folder;},
    folderHide:async input=>{assert.deepEqual(input.expected,{group:folder.group,count:1,frameCount:0});folderHidden=true;return folder;},
    folderRestore:async input=>{assert.equal(input.group,folder.group);folderHidden=false;return {restored:true};},
    status: () => ({ configured: true }), control: async () => paused,
    library: async input => { calls.push(input); if (unavailable) throw Error('Fixture offline'); return library(input); },
    scene:async ({sha256})=>{assert.equal(sha256,rows[0].sha256);return {state:'ready',results:structuredClone([rows[1],rows[2],rows[0]]),unavailable:0};},
    frame: async input => {
      calls.push(input); const row = rows.find(r => r.sha256 === input.sha256);
      if (writes.has(input.writeId)) return writes.get(input.writeId);
      effects++; row.frame = { selected: input.selected, revision: input.expectedRevision+1 };
      writes.set(input.writeId, row.frame);
      if (lose) { lose = false; throw Error('Fixture lost reply'); }
      return row.frame;
    },
    review: async input => {
      calls.push(input); const row = rows.find(r => r.sha256 === input.sha256);
      row.review = { approved: input.approved, description: input.description, tags: input.tags, revision: input.expectedRevision+1 }; return row.review;
    },
  };
  const app = express();
  app.use('/assets/diskx', express.static(path.join(__dirname,'../../surfaces/diskx/public')));
  app.get('/api/photos/assets/:id/thumbnail', (req,res) => {
    const i = Number(req.params.id.replace('fixture-','')) || 0, hue = (i*17)%80;
    res.type('svg').send(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 480"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="hsl(${hue+170},35%,78%)"/><stop offset="1" stop-color="#f7e9c5"/></linearGradient></defs><rect width="640" height="480" fill="url(#s)"/><circle cx="${440+i%70}" cy="110" r="48" fill="#fff4c9"/><path d="M0 390L200 140L440 430L600 210L640 400V480H0" fill="hsl(${hue+90},18%,43%)"/><path d="M0 460L280 310L640 450V480H0" fill="hsl(${hue+100},20%,27%)"/></svg>`);
  });
  registerPhone({ app, express, processing, bridge: { call: async () => { throw Error('Phone must not be accessed'); } } });
  const server = await new Promise(resolve => { const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
  const browser = await chromium.launch({ headless:true, ...(process.env.AGENTX_BROWSER_EXECUTABLE ? { executablePath:process.env.AGENTX_BROWSER_EXECUTABLE } : {}) });
  const report = process.env.AGENTX_BROWSER_REPORT_DIR || path.join(os.tmpdir(),'agentx-photo-library'); await fs.mkdir(report,{recursive:true});
  try {
    const page = await browser.newPage({ viewport:{width:1440,height:1100}, reducedMotion:'reduce' }), errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    const url=`http://127.0.0.1:${server.address().port}/diskx/photos`;
    await page.goto(url); await page.locator('.global-photo').first().waitFor();
    assert.equal(await page.locator('.global-photo').count(),60);
    assert.equal(await page.locator('#total-count').textContent(),'82');
    await page.locator('#media-inventory').filter({hasText:/24[\s\u00a0]962 fichiers image indexés/}).waitFor();
    const pending = page.locator('#media-pending-count');
    assert.match(await pending.textContent(),/^1\s550$/);
    assert.equal(await page.locator('#review-count').textContent(),'82');
    assert.match(await page.locator('#media-inventory').textContent(),/22\s000 fichiers à identifier/);
    assert.match(await page.locator('#analysis-control').textContent(),/Analyses en pause pour les imports USB/);
    await page.screenshot({path:path.join(report,'photo-library-desktop.png'),fullPage:false});
    assert(!calls.some(c=>c.op==='mediaBrowse'));
    await page.getByRole('link',{name:'Images sur Media',exact:true}).click();
    await page.getByText('avant-analyse.jpg',{exact:true}).waitFor();
    await page.getByText('À analyser dans AgentX',{exact:true}).waitFor();
    await page.locator('#media-cards summary',{hasText:'Description proposée'}).click();
    await page.getByText('<img> Plage de démonstration',{exact:true}).waitFor();
    assert.equal(await page.locator('#media-cards details img').count(),0);
    assert.equal(mediaPreviews,0);
    await page.getByRole('button',{name:'Voir la photo',exact:true}).click();
    await page.locator('#media-viewer-body').filter({hasText:'Aperçu indisponible'}).waitFor();
    assert.equal(mediaPreviews,1);
    await page.locator('#media-viewer-close').click();
    assert.equal(await page.locator('#collection').isVisible(),false);
    await page.locator('#media-next').click();
    await page.getByText('page-suivante.jpg',{exact:true}).waitFor();
    await page.locator('#media-query').fill('vacances');
    await page.locator('#media-search').evaluate(form=>form.requestSubmit());
    await page.locator('#media-status').filter({hasText:'pour cette recherche'}).waitFor();
    assert.deepEqual(calls.filter(c=>c.op==='mediaBrowse').map(c=>[c.page,c.search]),[[1,''],[2,''],[1,'vacances']]);
    await page.getByRole('link',{name:'Imports analysés et Cadre',exact:true}).click();
    await page.locator('#media-collection').waitFor({state:'hidden'});
    assert.equal(await page.locator('#frame-count').textContent(),'0');
    await page.locator('.compare-photo').first().click(); await page.locator('#global-next').click();
    await page.waitForFunction(()=>document.getElementById('library-status').textContent.startsWith('61–82'));
    assert.equal(await page.locator('.global-photo').count(),22);
    await page.locator('.compare-photo').first().click();
    await page.locator('#show-comparison').click(); assert.equal(await page.locator('.library-comparison figure').count(),2);
    await page.locator('#detail-close').click();
    await page.locator('#global-previous').click();
    await page.waitForFunction(()=>document.querySelectorAll('.global-photo').length===60);
    await page.getByRole('button',{name:'Même scène',exact:true}).first().click();
    await page.locator('#detail-title').filter({hasText:'Même scène · 3 prises'}).waitFor();
    assert.equal(await page.locator('.same-scene-comparison figure').count(),3);
    assert.equal(await page.locator('.same-scene-comparison').evaluate(e=>getComputedStyle(e).gridTemplateColumns.split(' ').length),3);
    assert.equal(await page.getByText('12:00:00 · Photo de départ',{exact:true}).count(),1);
    assert.equal(await page.locator('#total-count').textContent(),'82');
    assert(!calls.some(c=>['frame','review'].includes(c.op)));
    await page.locator('#detail-close').click();
    paused.inFlight = [{ state: 'UNKNOWN' }]; await page.locator('#refresh-library').click();
    await page.locator('#analysis-control').filter({hasText:'attend réconciliation'}).waitFor();
    await page.locator('[data-filter=suggested]').click(); await page.waitForFunction(()=>document.getElementById('library-status').textContent.includes('sur 20 groupes'));
    await page.locator('#global-similarity').selectOption('relaxed');
    await page.waitForFunction(()=>document.getElementById('library-status').textContent.includes('sur 19 groupes'));
    assert.equal(effects,0);
    await page.locator('#global-similarity').selectOption('grouped');
    await page.waitForFunction(()=>document.getElementById('library-status').textContent.includes('sur 20 groupes'));
    assert.equal(await page.locator('.global-photo').count(),20); assert.equal(await page.locator('#total-count').textContent(),'82');
    await page.getByRole('button',{name:'Voir les 2 photos proches',exact:true}).click();
    await page.waitForFunction(()=>document.querySelectorAll('.global-photo').length===2);
    await page.getByRole('button',{name:'Revenir à la collection',exact:true}).click();
    await page.waitForFunction(()=>document.querySelectorAll('.global-photo').length===20);
    await page.locator('#global-similarity').selectOption('all');
    await page.waitForFunction(()=>document.querySelectorAll('.global-photo').length===21);
    await page.locator('.frame-choice').first().click();
    await page.getByRole('button',{name:'Réessayer l’ajout',exact:true}).waitFor();
    await page.getByRole('button',{name:'Réessayer l’ajout',exact:true}).click();
    await page.locator('[data-filter=frame]').click();await page.locator('.photo-open').first().click();
    await page.getByRole('button',{name:'Retirer du Cadre Photo',exact:true}).waitFor();
    assert.equal(effects,1); const attempts=calls.filter(x=>x.op==='frame'); assert.equal(attempts.length,2); assert.deepEqual(attempts[0],attempts[1]);
    assert.equal(await page.locator('#frame-count').textContent(),'1');
    await page.locator('summary').filter({hasText:'Relire et corriger'}).click();
    await page.getByLabel('Ta description',{exact:true}).fill('Description corrigée de démonstration');
    page.once('dialog',d=>d.dismiss()); await page.keyboard.press('Escape'); assert.equal(await page.locator('#photo-detail').evaluate(d=>d.open),true);
    await page.getByRole('button',{name:'Enregistrer ma relecture',exact:true}).click();
    await page.locator('.detail-feedback').filter({hasText:'Relecture enregistrée'}).waitFor();
    assert.equal(await page.locator('#review-count').textContent(),'81');
    assert.match(await pending.textContent(),/^1\s550$/);
    lose = true;
    const dialog = page.locator('#photo-detail');
    await dialog.getByRole('button',{name:'Retirer du Cadre Photo',exact:true}).click();
    await dialog.getByRole('button',{name:'Réessayer le retrait',exact:true}).click();
    await dialog.getByRole('button',{name:'Ajouter au Cadre Photo',exact:true}).waitFor();
    const removal = calls.filter(x=>x.op==='frame').slice(-2);
    assert.equal(effects,2); assert.equal(removal[0].selected,false); assert.deepEqual(removal[0],removal[1]);
    await page.locator('#detail-close').click();
    await page.locator('[data-filter=suggested]').click();
    await page.locator('.dismiss-suggestion').first().waitFor();
    const rejected=await page.locator('.global-photo').first().getAttribute('data-sha256');
    await page.locator('.dismiss-suggestion').first().click();
    await page.locator('#library-feedback').filter({hasText:'Photo écartée'}).waitFor();
    assert.equal(await page.locator('.global-photo[data-sha256="'+rejected+'"]').count(),0);
    assert.equal(rows.find(r=>r.sha256===rejected).frame.selected,false);
    await page.locator('[data-filter=all]').click();
    await page.locator('#global-search').fill('montagne'); await page.locator('#library-search').evaluate(f=>f.requestSubmit());
    await page.waitForFunction(()=>document.getElementById('library-status').textContent.includes('sur 1 image'));
    assert.equal(await page.locator('.global-photo').count(),1);
    assert.equal(await page.locator('.global-photo h3 img').count(),0); assert.match(await page.locator('.global-photo h3').textContent(),/<img/);
    assert.match(page.url(),/search=montagne/);
    await page.reload(); await page.locator('.global-photo').first().waitFor(); assert.equal(await page.locator('.global-photo').count(),1);
    unavailable=true; await page.locator('#refresh-library').click(); await page.locator('#library-error').waitFor(); assert.equal(await page.locator('.global-photo').count(),0);
    assert.match(await page.locator('#analysis-control').textContent(),/indisponible/);
    unavailable=false; await page.locator('#retry-library').click(); await page.locator('.global-photo').first().waitFor();
    await page.locator('#reset-filters').click(); await page.waitForFunction(()=>document.querySelectorAll('.global-photo').length===60);
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(()=>scrollTo(0,0));
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:path.join(report,'photo-library-mobile.png'),fullPage:false});
    await page.locator('.photo-open').first().click();
    assert.equal(await page.locator('#photo-detail').evaluate(d=>d.scrollWidth<=d.clientWidth+1),true);
    await page.locator('#detail-close').click();
    await page.locator('.global-photo[data-sha256="'+rows[0].sha256+'"] .photo-open').click();
    await page.locator('#photo-detail summary').filter({hasText:'Métadonnées et origine'}).click();
    let pendingDialog = page.waitForEvent('dialog');
    await page.getByRole('button',{name:'Exclure ce dossier',exact:true}).click();
    const cancelled = await pendingDialog;
    assert.match(cancelled.message(),/Exemple\/Cache/); await cancelled.dismiss();
    assert.equal(folderHidden,false);
    pendingDialog = page.waitForEvent('dialog');
    await page.getByRole('button',{name:'Exclure ce dossier',exact:true}).click();
    await (await pendingDialog).accept();
    await page.locator('#library-feedback').filter({hasText:'Dossier exclu'}).waitFor();
    assert.equal(await page.locator('.global-photo[data-sha256="'+rows[0].sha256+'"]').count(),0);
    await page.locator('#excluded-folders summary').click();
    await page.getByRole('button',{name:'Rétablir Exemple/Cache',exact:true}).click();
    await page.locator('.global-photo[data-sha256="'+rows[0].sha256+'"]').waitFor();
    for (const [mode, text] of [['offline','Index Media indisponible'],['legacy','à analyser est indisponible'],['unknown','35 fichiers à identifier']]) {
      inventoryState = mode;
      await page.locator('#refresh-library').click();
      await page.locator('#media-inventory').filter({hasText:text}).waitFor();
      assert.equal(await pending.textContent(),'—');
      assert.equal(await page.locator('#review-count').textContent(),'81');
    }
    inventoryState = 'complete';
    await page.locator('#review-imports').click();
    await page.locator('[data-filter="review"][aria-pressed="true"]').waitFor();
    await pending.filter({hasText:/1\s550/}).waitFor();
    assert.equal(await page.locator('#global-search').inputValue(),'');
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    assert.deepEqual(errors,[]); assert(calls.every(x=>['library','frame','review','mediaBrowse'].includes(x.op)));
    console.log(JSON.stringify({passed:true,globalPagination:true,crossPageComparison:true,gridFrameChoice:true,reversibleSimilarGroups:true,lostDecisionReconciled:true,desktopMobile:true,pausePreserved:true,modelOrPhoneCalls:0}));
  } finally { await browser.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(error=>{console.error(error);process.exitCode=1;});
