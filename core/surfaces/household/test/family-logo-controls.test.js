'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {runInNewContext} = require('node:vm');

test('a late result cannot interrupt a later turn, open editor, hidden tab or a different drawing',()=>{
  const calls = [];
  const session = { sessionId:'first' };
  const statusUrl = '/api/voice-personas/family/sessions/first/images/80000000-0000-4000-8000-000000000001';
  const imageUrl = statusUrl + '/image';
  let current = true, editing = false, visible = imageUrl;
  const document = { createElement:()=>({setAttribute(){},addEventListener(){}}), querySelector:()=>editing };
  const window = { FamilyComposer: {open: payload => calls.push(payload)} };
  const card = { dataset:{selected:'true'}, querySelector:()=>({getAttribute:()=>visible}) };
  const host = { querySelector:selector=>({
    '[data-family-conversation]':{},'.conversation-toolbar':{append(){}},
    '.conversation-stage':{dataset:{shown:'visual'}},'#conversationVisual':{querySelectorAll:()=>[card]}
  })[selector] };
  runInNewContext(readFileSync(require.resolve('../public/family-visual-controls.js'),'utf8'), { window,document });
  const controls=window.FamilyVisualControls.mount({host,language:{value:'fr',addEventListener(){}},getSession:()=>session});
  const plan={layout:'frame',items:[]};
  const {openLogos}=controls.planned({operation:{statusUrl}},plan,()=>current);
  current=false; openLogos(imageUrl,true);
  current=true; editing=true; openLogos(imageUrl,true);
  editing=false; document.hidden=true; openLogos(imageUrl,true);
  document.hidden=false; visible=''; openLogos(imageUrl,true);
  visible=imageUrl; openLogos(imageUrl+'-other',true);
  assert.equal(calls.length,0);
  openLogos(imageUrl,true);
  current=false; openLogos(imageUrl,false);
  assert.equal(calls.length,2);
  assert(calls.every(payload=>payload.plan===plan && payload.imageUrl===imageUrl));
  session.sessionId='second'; openLogos(imageUrl,false);
  assert.equal(calls.length,2);
});
