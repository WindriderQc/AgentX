'use strict';

// Exercise the actual Family stream, authorizations and editor with disposable
// storage. Replay a drawing in place of live inference and GPU admission.
const { strict: assert } = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const { randomUUID, createHash } = require('node:crypto');
const { once, EventEmitter } = require('node:events');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { PNG } = require('pngjs');
const { mount, picture } = require('./familyVisualJourney.cjs');
const { harness } = require('../../surfaces/household/test/fixtures/persona-journey.cjs');
const { journey } = require('../../surfaces/household/test/fixtures/family-drawing-router.cjs');
const { createConversationImages } = require('../../surfaces/household/conversation-images');
const library = require('../../src/services/images/visualLibrary');
const familyVisuals = require('../../src/services/images/familyVisuals');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function fixture() {
  const png = new PNG({ width: 800, height: 600 });
  const occupied = (x, y) => y >= 412 && y < 545 && (Math.abs(x - 224) < 62 || Math.abs(x - 576) < 62);
  for (let y = 0; y < png.height; y++) {
    const rgb = y < 180 ? [30,53,83] : y < 188 ? [25,78,185] : y < 270 ? [249,249,248]
      : y < 284 ? [251,191,15] : [210,230,251];
    for (let x = 0; x < png.width; x++) {
      png.data.set(occupied(x, y) ? [201,38,55,255] : [...rgb,255], 4*(y*png.width+x));
    }
  }
  return {
    sceneText: 'Dessine une patinoire', description: 'A colourful illustration of an indoor ice rink.',
    request: 'Dessine une patinoire Boréal vs Rive, avec Mont et Vague sur les bandes.',
    place: 'Ajoute les logos de Boréal et Rive sur la glace et Mont et Vague sur les bandes.',
    scene: PNG.sync.write(png), occupied,
    logos: ['Boréal','Rive','Mont','Vague'].map((name,i) => ({
      name, aliases: [], bytes: picture(140,140,[90+50*i,100,200-50*i],true)
    }))
  };
}

function replay(input) {
  const images = {}, requests = [], admissions = [], operations = new Map(), pending = new Set();
  const policy = journey({ root: path.resolve(__dirname,'../../..'), create: input.sceneText, busy:false,
    drawing: '<show kind="image" source="draw" title="Patinoire">' + input.description + '</show>' });
  const family = harness({ packId:'kidx_nestor', backend:'agentx', validClientTurnId: id => typeof id === 'string' && id.length === 36,
    conversationImages: images, conversationEnv:{ HOUSEHOLD_CONVERSATION_RELAY_ENABLED:'true' },
    continuityExecute: async (body, options) => {
      requests.push({ text:body.messages.at(-1).content, primary:options.requiresFamilyPrimary });
      return policy.runContinuity(body, options);
    } });
  family.conversations.acceptTurn = async () => ({ duplicate:false });
  family.conversations.settleTurn = row => family.conversations.recordTurn(row);
  const {width,height} = PNG.sync.read(input.scene);
  const preset = { id:'fixture', width, height };
  const service = {
    status: () => ({ configured:true, conversationProfile:preset, familyCreationProfile:preset }),
    listForConversation: async () => [],
    async accept(request, options) {
      assert.equal(options.conversation.sessionId, family.session.sessionId);
      admissions.push(request);
      const id = randomUUID();
      pending.add(id);
      operations.set(id, { id, state:'completed', runtimeRestored:true,
        artifact:{ width, height, sha256:hash(input.scene) } });
      return { id, state:'queued', runtimeRestored:false };
    },
    // The card must still open the collage when the receipt arrives after
    // the streaming turn has finished, including at least one pending poll.
    getForConversation: async id => pending.delete(id)
      ? { id, state:'generating', runtimeRestored:false } : operations.get(id),
    image: async () => ({bytes:input.scene,mimeType:'image/png'})
  };
  Object.assign(images, createConversationImages({conversations:family.conversations, service, logger:{info(){}}}));
  return { family, images, requests, admissions, events: new EventEmitter() };
}

async function seed(logos) {
  for (const {name,aliases,bytes} of logos) {
    const source = await library.save('create', null, { requestId:randomUUID(), category:'logo',
      name:'Test original', aliases:[], dataUrl:'data:image/png;base64,'+bytes.toString('base64') });
    await familyVisuals.save(source.id, { requestId:randomUUID(), expectedVersion:0, sourceVersion:1,
      name, aliases, uses:['sticker'] });
  }
}

async function verify(page, origin, world, input, out, label) {
  const errors = [], names = input.logos.map(row => row.name);
  const initial = world.admissions.length;
  page.setDefaultTimeout(9000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('dialog', d => d.accept());
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname.startsWith('/api/images')) {
      errors.push('Unexpected network request'); return route.abort();
    }
    return route.continue();
  });
  const pin = await page.request.post(origin+'/api/household/family-device/pin',{data:{label:'Test device'}});
  assert.equal(pin.status(),201);
  await page.goto(origin+'/panel');
  await page.waitForFunction(() => window.ready);
  await page.locator('#conversationLanguage input[value=fr]').evaluate(e => {
    e.checked=true; e.dispatchEvent(new Event('change',{bubbles:true}));
  });
  async function ask(text) {
    const message = page.locator('#conversationMessage');
    await message.fill(text);
    const [[frames]] = await Promise.all([
      once(world.events, 'turn', { signal: AbortSignal.timeout(10000) }), message.press('Enter')
    ]);
    assert(frames.some(row=>row.type==='done'), 'No completed conversation turn');
    return frames;
  }
  async function placed() {
    await page.waitForFunction(() => document.querySelector('#family-composer[open] #fc-layers')?.options.length===4
      && document.querySelector('#fc-save:enabled'));
    const layers = await page.locator('#fc-layers option').allTextContents();
    assert.deepEqual(layers, names.map((name,i)=>(i+1)+' · '+name));
    assert(await page.locator('#family-composer').evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  }
  const frames = await ask(input.request);
  const frame = frames.find(row=>row.type==='show' && row.logoPlan);
  assert(frame, 'No logo plan on the admitted drawing');
  assert.equal(frame.block.operation.state,'queued');
  assert.deepEqual(frame.logoPlan.items.map(i=>i.role),['team','team','board','board']);
  assert(!JSON.stringify(frames.find(row=>row.type==='done')).includes(frame.logoPlan.items[0].id));
  assert.equal(world.requests.at(-1).primary,true);
  assert(world.requests.at(-1).text.endsWith(input.sceneText));
  assert.equal(world.admissions.length,initial+1);
  assert(world.admissions.at(-1).prompt.includes('white rink boards'));
  for (const name of names) assert(!world.admissions.at(-1).prompt.includes(name));
  await placed();
  const dialog = page.locator('#family-composer');
  await page.mouse.move(0,0);
  if (out) await dialog.screenshot({path:path.join(out,label+'.png')});
  const file = page.waitForEvent('download');
  await page.click('#fc-save');
  const output = fs.readFileSync(await (await file).path());
  if (out) fs.writeFileSync(path.join(out,label+'-collage.png'),output);
  const base=PNG.sync.read(input.scene), png=PNG.sync.read(output);
  assert.equal(png.width,base.width); assert.equal(png.height,base.height);
  const zones=[0,0,0,0];
  const spans = [new Map(), new Map()];
  for (let i=0;i<base.width*base.height;i++) {
    if(base.data.readUInt32BE(i*4)===png.data.readUInt32BE(i*4)) continue;
    const x=i%base.width, y=Math.floor(i/base.width), side=x>=base.width/2?1:0;
    zones[side+(y>=base.height/2?2:0)]++;
    if (input.occupied && y>=base.height/2) {
      assert(!input.occupied(x,y), 'An emblem covered a foreground object');
      const rows=spans[side];
      rows.set(y,(rows.get(y)||0)+1);
    }
  }
  assert(zones.every(n=>n>50));
  // The two round test stickers should be foreshortened in the actual PNG.
  if (input.occupied) for (const rows of spans) {
    assert(rows.size > 0 && rows.size < Math.max(...rows.values())*.8);
  }
  await page.click('#fc-close');
  await page.click('.family-compose-open');
  await placed();
  await page.click('#fc-close');
  const placedAgain = await ask(input.place);
  assert(placedAgain.some(row=>row.type==='family-visuals' && row.plan));
  await placed();
  await page.click('#fc-close');
  assert.equal(world.admissions.length,initial+1);
  assert.equal(world.requests.length,initial+1);
  assert.equal(world.family.sent.length,0);
  assert.deepEqual(errors,[]);
  console.log(label, 'automatic placement, reopen and existing drawing passed',zones,hash(output));
  return hash(output);
}

async function run(input=fixture(),out=process.env.ATELIER_REPORT_DIR) {
  const mongo=await MongoMemoryServer.create({ instance:{ip:'127.0.0.1',dbName:'familyLogoTest'} });
  let browser,server;
  try {
    if (out) fs.mkdirSync(out,{recursive:true});
    await mongoose.connect(mongo.getUri());
    await seed(input.logos);
    const world=replay(input),app=express();
    app.use((req,res,next)=>{
      if (req.path.endsWith('/turns/text')) {
        const send = res.write.bind(res), frames = [];
        res.once('finish', () => world.events.emit('turn', frames));
        res.write = (chunk,...args) => { frames.push(JSON.parse(String(chunk))); return send(chunk,...args); };
      }
      next();
    });
    mount(app,world.family,world.images);
    server=app.listen(0,'127.0.0.1'); await once(server,'listening');
    const origin='http://127.0.0.1:'+server.address().port;
    browser=await chromium.launch({args:['--disable-gpu']});
    const hashes=[];
    for (const width of [1440,390]) {
      const page=await browser.newPage({viewport:{width,height:width===390?844:1050},hasTouch:width===390,serviceWorkers:'block'});
      try { hashes.push(await verify(page,origin,world,input,out,String(width))); }
      catch(e) {
        if(out) await page.screenshot({path:path.join(out,'failure-'+width+'.png')}).catch(()=>{});
        throw e;
      } finally {await page.close();}
    }
    assert.equal(hashes[0],hashes[1]);
    return world.admissions;
  } finally {
    await browser?.close(); server?.close(); await mongoose.disconnect(); await mongo.stop();
  }
}
module.exports={run};
if(require.main===module) run().catch(e=>{console.error(e);process.exitCode=1;});
