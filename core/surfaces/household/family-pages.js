'use strict';
// Human page intent is authoritative. Model titles/history never choose a destination.
const fold=value=>String(value||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[’'_-]/g,' ').replace(/[^a-z0-9 ]/g,' ').replace(/\s+/g,' ').trim();
const NAV=/\b(?:ouvr(?:e|es|ir|ez)|montr(?:e|es|er|ez)|affich(?:e|es|er|ez)|visite|visiter|open|show|display)\b/;
const MATH_LAB_WORDS = /\b(?:math ?lab|atelier (?:de |des )?(?:maths?|mathematiques)(?: en)?(?: 3 ?d)?|atelier (?:en )?3 ?d (?:de |des )?(?:maths?|mathematiques))\b/;
// Natural invitations and the affirmative « on n’a pas un atelier ? » are
// requests for the visual activity, not any mention of maths or a drawing.
const MATH_LAB_INVITATION = /^(?:(?:hey|he|nestor|dis)(?: |$))*(?:on (?:fait|peut faire|joue (?:a|avec)) (?:des |les )?(?:maths?|mathematiques) (?:en )?3 ?d|(?:est ce qu )?on (?:n )?a pas (?:un|l) (?:atelier (?:3 ?d )?(?:de |des )?(?:maths?|mathematiques)(?: en)?(?: 3 ?d)?|math ?lab))(?: (?:s il te plait|svp|stp))?$/;
const MATH_LAB_NEGATION = /\b(?:ne|n) (?:veux|veut|voulons) pas\b|\b(?:sans (?:ouvrir|afficher|montrer)|(?:don t|do not) (?:open|show|display))\b/;
const ISS_TOPIC=/\b(?:iss|station (?:spatiale(?: internationale)?|internationale)|international space station)\b/;
const NO_ISS_DISPLAY=/\b(?:ne (?:me |nous )?(?:veux|veut|montre|affiche|ouvre) pas|(?:montre|affiche|ouvre)(?: moi| nous)? pas|sans (?:montrer|afficher|ouvrir)|(?:don t|do not) (?:show|open|display))\b/;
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
function direct(text){
 const value=fold(text).replace(/^(?:(?:non|stop)\s+)+/,'');
 if (MATH_LAB_INVITATION.test(value)) return {id:'math-lab',standalone:true};
 const tail=requestTail(text);if(!tail)return null;
 let id=ISS_TOPIC.test(tail)?'iss':null;
 const kids=/\b(?:taches?|routines?|missions?|corvees?)\b/.test(tail)&&/\b(?:enfants?|kids)\b/.test(tail)||/\b(?:salle des enfants|kids room)\b/.test(tail);
 const eco=/\b(?:ecosysteme|ecosystem|visite de la maison connectee)\b/.test(tail);
 const earth=!id&&/\b(?:terre|earth)\b/.test(tail);
 const math=MATH_LAB_WORDS.test(tail)&&!MATH_LAB_NEGATION.test(value);
 const ids=[id,kids?'kids-tasks':null,eco?'ecosystem':null,earth?'earth':null,math?'math-lab':null].filter(Boolean);
 const pageWords=/\b(?:page|site|vue|ecran)\b/.test(tail);
 if(!ids.length&&!pageWords)return null;
 const physical=PHYSICAL.test(value)||/\b(?:ouvre|ouvrir)\s+(?:(?:le|la|les|notre|un|une)\s+)?(?:garage|camera|portail|verrou)\b/.test(value);
 // Only a positive navigation grammar can bypass inference. Unknown content
 // stays with the model, including unrecognised second requests.
 const targetWords=ids[0]==='iss'?/\b(?:iss|station|spatiale|internationale|international|space|autour|table|terre)\b/g:ids[0]==='kids-tasks'?/\b(?:taches?|routines?|missions?|corvees?|enfants?|kids|room|salle)\b/g:ids[0]==='ecosystem'?/\b(?:ecosysteme|ecosystem)\b/g:ids[0]==='math-lab'?MATH_LAB_WORDS:/\b(?:terre|earth)\b/g;
 const allowed=new Set('est ce que tu vous peux pouvez pourrais pourriez pourrait veux veut je j aimerais aimeriez voudrais voudriez me moi nous te s il plait svp stp hey nestor please can could would you i want to ouvre ouvres ouvrir ouvrez montre montres montrer montrez affiche affiches afficher affichez visite visiter open show display la le les l un une du de des d au a pour page pages site vue ecran aujourd hui demain today tomorrow que qu m fais fasse fasses ferais ferait feriez faire petite guidee accompagnee notre nos'.split(' '));
 // "Show me where the station passes" requests the configured ISS view, not
 // a second task. Timing questions and compound turns still go to inference.
 const reduced=id==='iss'&&!/\b(?:aujourd hui|demain|today|tomorrow)\b/.test(value)
  ?value.replace(/\bou passe (?:(?:l|la) )?(?:iss|station (?:spatiale(?: internationale)?|internationale))\b/,'iss'):value;
 const remaining=reduced.replace(targetWords,' ');
 const standalone=ids.length===1&&!physical&&String(text).split(/[.!?;\n]/).filter(part=>part.trim()).length<=1&&remaining.trim().split(/\s+/).filter(Boolean).every(word=>allowed.has(word));
 return {id:ids.length===1?ids[0]:null,day:/\b(?:demain|tomorrow)\b/.test(tail)?'tomorrow':'today',standalone,ambiguous:ids.length>1};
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
 if(!intent)return null;
 const body=intent.id+(intent.id==='kids-tasks'?' day='+intent.day:'');
 const target=intent.id&&catalog.parse(body);
 return {...intent,contextual,target:target?catalog.canonical(target):null,title:target?catalog.label(target):'',unavailable:!target};
}
// One default scene for ISS conversation; spoken answers still go through inference.
function issDisplay(catalog){
 const target=catalog.parse('iss');
 return target?{id:'iss',standalone:false,target:catalog.canonical(target),title:catalog.label(target)}:null;
}
function issToolDisplay(text,catalog,evidence){
 if(NO_ISS_DISPLAY.test(fold(text))||evidence?.authority!=='agentx/core'||evidence.status!=='observed')return null;
 return evidence.receipts?.some(row=>row.tool==='iss_passes'&&row.status==='completed')?issDisplay(catalog):null;
}
// Remove only an opening verb whose own object is a screen/page. All other
// words still pass through the existing home-action safety classifier.
function safetyText(text){
 const value=fold(text);
 return value.replace(/\bouvre\s+(?:(?:moi|nous|aussi|le|la|les|l|un|une|cette|ce)\s+)*(?:page|site|vue|ecran|iss|station spatiale|station internationale)\b/g,match=>match.replace(/^ouvre\b/,'')).replace(/\bouvre\s+(?:(?:moi|nous|aussi|le|la|l|un|une|cet|cette|ce)\s+)*(?=(?:math ?lab|atelier (?:de |des )?(?:maths?|mathematiques)|atelier (?:en )?3 ?d (?:de |des )?(?:maths?|mathematiques))\b)/g,'');
}
async function forTurn(text,catalog,conversations,session){
 const rows=!direct(text)&&CONTEXTUAL.test(fold(text))?await conversations.listTurns({sessionId:session.sessionId,packId:session.packId,scopeId:session.scopeId},{sort:{createdAt:-1},limit:2}):[];
 return resolve(text,catalog,rows,Date.now(),session.sessionId);
}
// The family model cannot open a page itself (Core drops its page blocks), so it
// must never promise one. A probable missed request gets a phrase that works.
const PAGE_MENTION=/\b(?:ecosysteme|ecosystem|iss|station spatiale|station internationale|terre|earth|page|ecran)\b/;
function directive(intent,text='',{defaultInPolicy=false}={}){
 if(!intent){
  const value=fold(text),missed=NAV.test(value)&&(PAGE_MENTION.test(value)||MATH_LAB_WORDS.test(value))&&!/\b(?:pas|jamais|not|never)\b/.test(value);
  if(defaultInPolicy&&!missed)return '';
  return 'No family page opens on this turn. Do not open an unsolicited page, and never say that you open, are opening or will open a page.'
   +(missed?' If the person asked to see a page, say in one short sentence that it did not open this time and that a short request such as "Montre-moi l’écosystème" or "Montre-moi l’ISS" opens it.':'');
 }
 return intent.target?'The requested family destination is '+JSON.stringify(intent.target)+'. Its catalogue label is '+JSON.stringify(intent.title)+'. Present that destination only. Do not substitute an ecosystem tour, ask for another confirmation or describe a physical action. Answer any additional requested question normally. A page proposal is not proof of loading.':'No configured family destination matches this request. Say it is unavailable and open no other page. Never substitute the ecosystem tour.';
}
async function ensure(intent,display,visuals,event,language='fr'){
 if(!intent?.target||display.some(row=>row.kind==='page'))return display;
 const shown=await visuals.present({id:'b'+(display.length+1),kind:'page',title:intent.title,body:intent.target},{family:true,language});
 event('show',{block:shown});return [...display,shown];
}
async function reply(intent,visuals,event,language='fr'){
 return {replyText:intent.target?(language==='en'?'Opening ':'J’ouvre ')+intent.title+'.':language==='en'?'That page is not available in this space.':'Cette page n’est pas disponible dans cet espace.',display:await ensure(intent,[],visuals,event,language)};
}
const hasScreenOpening=text=>safetyText(text)!==fold(text);
// Preserve every original safety decision except the home-action word removed
// from an explicit screen opening. No caller-controlled permission or new grant.
function navigationSafety(text,safety,assess){
 if(!hasScreenOpening(text)||assess(safetyText(text)).flagIds.includes('home_action_requested'))return safety;
 return {...safety,flags:safety.flags.filter(flag=>flag.id!=='home_action_requested'),flagIds:safety.flagIds.filter(flag=>flag!=='home_action_requested')};
}
module.exports={resolve,forTurn,directive,ensure,reply,safetyText,hasScreenOpening,navigationSafety,issToolDisplay};
