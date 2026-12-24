'use strict';
// Keep the existing ISS display policy and the read-only children's schedule.
// Other Family destinations are selected with family_open_view.
const { resolveView } = require('./family-display-tool');
const fold=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[’'_-]/g,' ').replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
const NAV=/\b(?:ouvr(?:e|es|ir|ez)|montr(?:e|es|er|ez)|affich(?:e|es|er|ez)|visite|visiter|open|show|display)\b/;
const ISS_TOPIC=/\b(?:iss|station (?:spatiale(?: internationale)?|internationale)|international space station)\b/;
const NO_ISS_DISPLAY=/\b(?:ne (?:me |nous )?(?:veux|veut|montre|affiche|ouvre) pas|(?:montre|affiche|ouvre)(?: moi| nous)? pas|sans (?:montrer|afficher|ouvrir)|(?:don t|do not) (?:show|open|display))\b/;
const KIDS_TOPIC = /\b(?:(?:taches?|routines?|missions?|corvees?) (?:des|de nos|de mes|pour (?:les|nos|mes)) enfants|(?:children|kids) (?:s )?(?:tasks?|chores?)|(?:tasks?|chores?) for (?:the )?(?:children|kids))\b/;
const KIDS_ROOM = /\b(?:salle des enfants|kids room)\b/;
const SCREEN_OPENING = new RegExp('\\bouvre\\s+(?:(?:moi|nous|aussi|le|la|les|l|un|une|cette|ce)\\s+)*'
  + '(?:page|site|vue|ecran|ecosysteme?|iss|station spatiale|station internationale|kid|' + KIDS_TOPIC.source + '|' + KIDS_ROOM.source + ')\\b', 'g');
const CHORE_DATE = '(?: (?:pour )?(?:aujourd hui|demain|today|tomorrow))?';
const COURTESY = '(?: s il te plait| svp| stp| please)?';
const KID_SHORTCUT = new RegExp(NAV.source + ' (?:moi |me )?(?:la page |the page )?kid' + COURTESY + '$');
const KIDS_SCHEDULE = new RegExp('^(?:peux tu me dire )?(?:(?:quelles? (?:sont )?|c est quoi |dis moi |parle moi d(?:e|es) |what are |tell me about )?'
  + '(?:les |la liste des |the |the list of )?kids-tasks'
  + '|(?:qu est ce que|que) (?:les|nos|mes) enfants (?:ont a faire|doivent faire)'
  + '|est ce que (?:les|nos|mes) enfants ont des (?:taches|corvees)'
  + '|quelles (?:taches|corvees) ont (?:les|nos|mes) enfants'
  + '|what (?:do|should) (?:the )?(?:children|kids) (?:have to )?do)' + CHORE_DATE + COURTESY + '$');
const PHYSICAL=/\b(?:allume|allumer|eteins|eteindre|deverrouille|deverrouiller|unlock|porte|door|turn on|turn off)\b/;
const CONTEXTUAL=/^(?:oui(?: s il te plait)?|yes(?: please)?|ok(?: vas y)?|d accord|vas y|pourquoi pas(?: tu peux me montrer ca)?|(?:montre|affiche|ouvre)(?: moi)? (?:ca|la|le)|show (?:it|that))(?: merci)?$/;
// Words allowed before the opening verb: politeness, "que tu m'…" and "faire
// une visite" ("Est-ce que tu me ferais une visite de l'écosystème?").
const POLITE=new Set('est ce que qu tu vous peux pouvez pourrais pourriez pourrait veux veut je j m aimerais aimeriez voudrais voudriez me moi nous te s il plait svp stp hey nestor please can could would you i want to fais fasse fasses ferais ferait feriez faire une petite'.split(' '));
// Spoken requests often follow unrelated words ("Ben non, au revoir, je veux
// que tu m'ouvres la page…"). Only the comma or sentence segment that holds the
// first opening verb must be a polite request; the destination is read from
// that segment onward. Returns that folded text, or null.
function requestTail(text){
 const segments=String(text||'').split(/[,.!?;\n]+/).map(part=>fold(part).replace(/^(?:(?:non|stop)\s+)+/,'')).filter(Boolean);
 const index=segments.findIndex(segment=>NAV.test(segment));if(index<0)return null;
 const segment=segments[index],command=segment.match(NAV);
 if(/^(?:(?:moi|nous|me|it|that)\s+)?(?:pas|jamais|not|never)\b/.test(segment.slice(command.index+command[0].length).trim()))return null;
 if(segment.slice(0,command.index).trim().split(' ').filter(Boolean).some(word=>!POLITE.has(word)))return null;
 return segments.slice(index).join(' ');
}
// Forge replaces the conversation. Only offer it when the speaker asks
// to open the editor itself, never on the strength of a model selection.
function requestsForge(text) {
  if (/[«»"“”\x60]/.test(text)) return false;
  const tail = requestTail(text);
  if (!tail) return false;
  const command = tail.match(NAV);
  const target = tail.slice(command.index + command[0].length).trim();
  return /^(?:(?:moi|nous|me|us) )?(?:(?:la|the) )?forge(?: 3 ?d)?(?:$| (?:et|and|pour|to|svp|stp|s il te plait|please|merci|now|maintenant)\b)/.test(target);
}
function direct(text){
 const value=fold(text).replace(/^(?:(?:non|stop)\s+)+/,'');
 if(String(text).trim()==='/kid'||KIDS_SCHEDULE.test(value.replace(KIDS_TOPIC,'kids-tasks')))return {id:'kids-tasks',day:choreDay(value),standalone:true,ambiguous:false};
 const tail=requestTail(text);if(!tail)return null;
 let id=ISS_TOPIC.test(tail)?'iss':null;
 const kids=KIDS_TOPIC.test(tail)||KIDS_ROOM.test(tail)||KID_SHORTCUT.test(tail);
 const ids=[id,kids?'kids-tasks':null].filter(Boolean);
 if(!ids.length)return null;
 const physical=PHYSICAL.test(value)||/\b(?:ouvre|ouvrir)\s+(?:(?:le|la|les|notre|un|une)\s+)?(?:garage|camera|portail|verrou)\b/.test(value);
 // Only a positive navigation grammar can bypass inference. Unknown content
 // stays with the model, including unrecognised second requests.
 const targetWords=ids[0]==='iss'?/\b(?:iss|station|spatiale|internationale|international|space|autour|table|terre)\b/g : /\b(?:taches?|routines?|missions?|corvees?|tasks?|chores?|enfants?|kid|kids|children|room|salle|liste|list|the|of|for|mes|s)\b/g;
 const allowed=new Set('est ce que tu vous peux pouvez pourrais pourriez pourrait veux veut je j aimerais aimeriez voudrais voudriez me moi nous te s il plait svp stp hey nestor please can could would you i want to ouvre ouvres ouvrir ouvrez montre montres montrer montrez affiche affiches afficher affichez visite visiter open show display la le les l un une du de des d au a pour page pages site vue ecran aujourd hui demain today tomorrow que qu m fais fasse fasses ferais ferait feriez faire petite guidee accompagnee notre nos'.split(' '));
 // "Show me where the station passes" requests the configured ISS view, not
 // a second task. Timing questions and compound turns still go to inference.
 const reduced=id==='iss'&&!/\b(?:aujourd hui|demain|today|tomorrow)\b/.test(value)
  ?value.replace(/\bou passe (?:(?:l|la) )?(?:iss|station (?:spatiale(?: internationale)?|internationale))\b/,'iss'):value;
 const remaining=reduced.replace(targetWords,' ');
 const standalone=ids.length===1&&!physical&&String(text).split(/[.!?;\n]/).filter(part=>part.trim()).length<=1&&remaining.trim().split(/\s+/).filter(Boolean).every(word=>allowed.has(word));
 return {id:ids.length===1?ids[0]:null,day:choreDay(tail),standalone,ambiguous:ids.length>1};
}
const choreDay = value => /\b(?:demain|tomorrow)\b/.test(value) ? 'tomorrow' : 'today';
// Reuse the existing display veto at tool execution, including when a model
// proposes the station after the speaker explicitly declined that view.
function declinedView(text){
 const value=fold(text);
 return ISS_TOPIC.test(value)&&NO_ISS_DISPLAY.test(value)?'iss':null;
}
function resolve(text,catalog,rows=[],now=Date.now(),sessionId=null){
 let intent=direct(text),contextual=false;
 const value=fold(text);
 if(intent?.id==='iss'&&NO_ISS_DISPLAY.test(value))return null;
 // Narrating a page opening that failed the direct-intent check is not about the station.
 const narratedOpening=!intent&&NAV.test(value)&&/\b(?:page|site)\b/.test(value);
 if(!intent&&!narratedOpening&&ISS_TOPIC.test(value)&&!NO_ISS_DISPLAY.test(value))return issDisplay(catalog);
 if(!intent&&CONTEXTUAL.test(fold(text))){
  for(const row of rows.slice(0,2)){
   if(row.packId!=='kidx_nestor'||row.scopeId!=='family'||sessionId&&row.sessionId!==sessionId)break;
   if((row.safetyFlags||[]).some(flag=>['home_action_requested','private_information','self_harm','abuse_or_threat','immediate_danger'].includes(flag)))break;
   const age=now-Date.parse(row.createdAt);if(!Number.isFinite(age)||age<0||age>120000)break;
   intent=direct(row.inputText);if(intent){if((row.display||[]).some(block=>block.kind==='page'&&catalog.parse(block.body)?.page===intent.id))return null;contextual=true;break;}
   if(!CONTEXTUAL.test(fold(row.inputText)))break;
  }
 }
 return intent ? presentation(intent,catalog,contextual) : null;
}
function presentation(intent,catalog,contextual=false){
 const body=intent.id+(intent.id==='kids-tasks'?' day='+intent.day:'');
 const target=intent.id&&resolveView(catalog,body);
 return {...intent,contextual,target:target?.target||null,title:target?.title||'',unavailable:!target};
}
function kidsTasksView(text, catalog) {
 const intent = direct(text);
 return intent?.id === 'kids-tasks' && catalog.PAGES?.['kids-tasks'] ? presentation(intent,catalog) : null;
}
// One default scene for ISS conversation; spoken answers still go through inference.
function issDisplay(catalog){
 const target=resolveView(catalog,'iss');
 return target?{...target,standalone:false}:null;
}
function issToolDisplay(text,catalog,evidence){
 if(NO_ISS_DISPLAY.test(fold(text))||evidence?.authority!=='agentx/core'||evidence.status!=='observed')return null;
 return evidence.receipts?.some(row=>row.tool==='iss_passes'&&row.status==='completed')?issDisplay(catalog):null;
}
// Remove only an opening verb whose own object is a screen/page. All other
// words still pass through the existing home-action safety classifier.
function safetyText(text){
 return fold(text).replace(SCREEN_OPENING,match=>match.replace(/^ouvre\b/,''));
}
async function forTurn(text,catalog,conversations,session,{companion=true,navigation}={}){
 const page=require('./direct-screen-view').directScreenView(text,catalog,{family:companion});
 if(page&&(companion||navigation?.has(page.id)))return page;
 const directIntent=direct(text);
 if(!companion&&!(directIntent?.standalone&&navigation?.has(directIntent.id)))return null;
 const rows=companion&&!directIntent&&CONTEXTUAL.test(fold(text))?await conversations.listTurns({sessionId:session.sessionId,packId:session.packId,scopeId:session.scopeId},{sort:{createdAt:-1},limit:2}):[];
 const intent=resolve(text,catalog,rows,Date.now(),session.sessionId);
 return intent?.id?intent:null;
}
// The family model cannot open a page itself (Core drops its page blocks), so it
// must never promise one without the scoped tool or a resolved destination.
const PAGE_MENTION=/\b(?:ecosysteme|ecosystem|iss|station spatiale|station internationale|terre|earth|page|ecran)\b/;
function directive(intent,text='',{defaultInPolicy=false}={}){
 if(!intent){
  const value=fold(text),missed=NAV.test(value)&&PAGE_MENTION.test(value)&&!/\b(?:pas|jamais|not|never)\b/.test(value);
  if(defaultInPolicy&&!missed)return '';
  return 'No family page opens on this turn. Do not open an unsolicited page, and never say that you open, are opening or will open a page.'
   +(missed?' If the person asked to see a page, say in one short sentence that it did not open. Do not suggest a special phrase.':'');
 }
 return intent.target?'The requested family destination is '+JSON.stringify(intent.target)+'. Its catalogue label is '+JSON.stringify(intent.title)+'. Present that destination only. Do not substitute an ecosystem tour, ask for another confirmation or describe a physical action. Answer any additional requested question normally. A page proposal is not proof of loading.':'No configured family destination matches this request. Say it is unavailable and open no other page. Never substitute the ecosystem tour.';
}
function openingText(intent,language='fr'){
 if(intent.target&&intent.id==='ecosystem')return language==='en'?'I’ll open the ecosystem page.':'J’ouvre la page de l’écosystème.';
 if(intent.target&&intent.id==='pipeline')return language==='en'?'I’ll open the Pipeline page.':'J’ouvre la page du Pipeline.';
 if(intent.id==='kids-tasks'&&intent.target)return language==='en'?'I’ll open the children’s tasks page.':'J’ouvre la page des tâches des enfants.';
 return intent.target?(language==='en'?'Opening ':'J’ouvre ')+intent.title+'.':language==='en'?'That page is not available in this space.':'Cette page n’est pas disponible dans cet espace.';
}
const hasScreenOpening=text=>safetyText(text)!==fold(text);
// Preserve every original safety decision except the home-action word removed
// from an explicit screen opening. No caller-controlled permission or new grant.
function navigationSafety(text,safety,assess,{modelNavigation=false}={}){
 // For a tool-only digital turn, the bare verb does not describe a physical
 // device. All other physical and private-data checks remain in force.
 const checked=modelNavigation?fold(text).replace(/\bouvre\b/g,''):safetyText(text);
 if(checked===fold(text)||assess(checked).flagIds.includes('home_action_requested'))return safety;
 return {...safety,flags:safety.flags.filter(flag=>flag.id!=='home_action_requested'),flagIds:safety.flagIds.filter(flag=>flag!=='home_action_requested')};
}
module.exports={requestsForge,declinedView,resolve,forTurn,kidsTasksView,directive,openingText,safetyText,hasScreenOpening,navigationSafety,issToolDisplay};
