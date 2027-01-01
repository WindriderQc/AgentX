(function (root) {
  'use strict';
  const catalog = root.NerveSettingsCatalog;
  const api = '/api/nerve-center/settings';
  const e = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"':'&quot;', "'":'&#39;' })[c]);
  const weekdays = ['Lundi','Mardi','Mercredi','Jeudi','Vendredi','Samedi','Dimanche'];
  const fmt = v => v === true ? 'Oui' : v === false ? 'Non' : v == null ? 'Défaut' :
    typeof v === 'object' ? [({weekly:weekdays[v.weekday],daily:'Chaque jour',weekdays:'En semaine',interval:'Toutes les',cron:'Cron'})[v.type],
      v.cron || v.at || (v.minutes + ' min'), v.timezone].filter(Boolean).join(' ') : String(v);
  const date = s => s && Number.isFinite(Date.parse(s)) ? new Date(s).toLocaleString('fr-CA') : '—';
  const text = s => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
  const tabs = { overview:'Vue d’ensemble', features:'Fonctionnalités', technical:'Réglages techniques', jobs:'Automatisations', services:'Consoles', history:'Historique' };
  const states = ['Actif','Utilisable','Partiel','Inactif','Indisponible','Inconnu'];
  const button = (act,label,attrs = '') => '<button type="button" data-do="'+act+'" '+attrs+'>'+e(label)+'</button>';
  const option = (v,label,current,disabled) => '<option value="'+e(v)+'" '+(v===current?'selected ':'')+(disabled?'disabled':'')+'>'+e(label)+'</option>';
  const badge = state => '<span class="ncs-tag" data-state="'+e(state)+'">'+e(state)+'</span>';
  const link = (id,label) => button('select',label,'data-id="'+e(id)+'"');
  const cell = (label,value) => '<div><small>'+e(label)+'</small><strong>'+e(fmt(value))+'</strong></div>';
  const base = document.getElementById('nc-settings'), legacy = document.getElementById('nc-legacy-config');
  if (!base || !legacy) return;
  const $ = selector => base.querySelector(selector);
  const rawSetting = new URLSearchParams(location.search).get('setting');
  const setting = /^[A-Z][A-Z0-9_]{0,120}$/.test(rawSetting || '') ? rawSetting : '';
  let tab = setting ? 'technical' : 'overview', query = setting || '', filter = '', area = '', selected = '';
  let reference, extra;
  const comparable = r => r.comparable || (r.field && !r.field.unavailable &&
    ['boolean','number'].includes(typeof r.value));
  const differs = r => comparable(r) && reference?.values.has(r.id) && r.value !== reference.values.get(r.id);
  const snapshot = () => ({ schema:'agentx.settings-comparison/v1', at:data.generatedAt,
    values:Object.fromEntries(rows.filter(comparable).map(r=>[r.id,r.value])) });
  function importReference(payload) {
    if (payload?.schema!=='agentx.settings-comparison/v1' || !Number.isFinite(Date.parse(payload.at)) ||
        !payload.values || typeof payload.values!=='object' || Array.isArray(payload.values)) throw new Error();
    const values=new Map();
    for(const row of rows.filter(comparable)) {
      const v=payload.values[row.id];
      if (v===undefined) continue;
      if (typeof v!==typeof row.value || typeof v==='string' && !(row.plan?.choices?.includes(v) ||
        /^\d{1,12}(?:\.\d{1,6})?$/.test(v)) || typeof v==='number' && !Number.isFinite(v)) throw new Error();
      values.set(row.id,v);
    }
    if (!values.size) throw new Error();
    reference={ at:payload.at, values };
  }
  let reports, data, jobs, rows = [], changes = [], epoch = 0, timer, pending, writing = false, message = '';
  async function read(url, body) {
    const res = await fetch(url, { cache:'no-store', signal:AbortSignal.timeout(12000),
      ...(body && { method:'POST', headers:{ 'Content-Type':'application/json', 'X-AgentX-Settings':'1' }, body:JSON.stringify(body) }) });
    if (!res.ok) throw Object.assign(new Error(), { status:res.status });
    const json = await res.json();
    return json.data || json.config || json;
  }
  let closeVoice, monitor;
  function stopAccess() {
    clearInterval(monitor);
    closeVoice?.();
    closeVoice=null;
  }
  async function checkSession() {
    if (document.hidden || (!data?.expiresAt && !closeVoice)) return;
    const cycle=epoch;
    try {
      await read(api+'/session');
      // An existing tab can regain focus after a SuperDad unlock in Nestor.
      if (cycle===epoch && !data && closeVoice) await load(true);
    } catch { if (cycle===epoch && data?.expiresAt) lock('Accès expiré ou interrompu.'); }
  }
  document.addEventListener('visibilitychange',checkSession);
  root.addEventListener('focus',checkSession);
  async function lock(reason,offer=true) {
    stopAccess();
    ++epoch; clearTimeout(timer); message=''; reference=extra=null; filter=area=''; query=setting; selected=''; tab=setting?'technical':'overview'; pending = data = jobs = null; rows = []; changes = []; legacy.hidden = false;
    base.innerHTML = '<div class="ncs-bar"><b>Gestion privée</b><span>'+e(reason)+'</span>'+
      button('refresh','Vérifier l’accès')+'</div><div role="status" id="ncs-access"></div>';
    if(!offer)return;
    const note=$('#ncs-access'), cycle=epoch;
    try {
      const {method}=await read(api+'/access');
      if (cycle!==epoch || !note.isConnected) return;
      if (method==='superdad') closeVoice=root.nerveSuperDad(note,()=>load(true));
      else if (method==='host') note.innerHTML=button('access','Autoriser ce navigateur');
      else if (method==='owner') note.textContent='Utilisez votre session propriétaire.';
    } catch { if (cycle===epoch) note.textContent='Accès privé indisponible.'; }
  }
  async function load(reload,receipt) {
    closeVoice?.(); closeVoice=null;
    const cycle = ++epoch;
    pending = null;
    try {
      const info = await read(api);
      if (cycle !== epoch) return;
      if (!Array.isArray(info.scopes)) return lock('Relevé incompatible.');
      const optional = url => read(url).catch(() => null);
      const [env,schedule,voice,pin,backup,watch] = await Promise.all([
        reload ? read('/api/nerve-center/config-status') : reports,
        optional(api+'/jobs'),optional('/api/voix/settings'),optional('/api/voice-personas/private/hermes-profile'),
        optional('/api/operations/backup/config'),optional('/api/nerve-center/ops-watch')]);
      if (cycle !== epoch) return;
      reports = env; data = info; jobs = schedule?.jobs ? schedule : null;
      extra = { voice, pin, backup:backup?.policyEvidence?.schedule, retentionDays:backup?.retentionDays, watch };
      rows = catalog.build(data, reports.services, jobs, extra);
      if (receipt) {
        const row=rows.find(x=>x.id===receipt.scope+'/'+receipt.key);
        const actual=receipt.field==='schedule' ? row?.job?.schedule : row?.value;
        const matches=receipt.field==='schedule' ? Object.entries(receipt.to).every(([k,v])=>actual?.[k]===v) : actual===receipt.to;
        if (!row || row.job?.stale || row.revision!==receipt.revision || !matches) {
          return lock('Écriture reçue, valeur actuelle non confirmée. Relisez la source et l’historique avant toute autre action.');
        }
        message='Modification confirmée · '+row.title+' · rév. '+receipt.revision+
          (receipt.auditUnavailable?' · Historique indisponible.':'');
      }
      changes = data.scopes.flatMap(s => s.changes.map(c => ({ ...c, scope:s.name }))).concat(jobs?.changes || [])
        .sort((a,b) => Date.parse(b.at)-Date.parse(a.at));
      clearTimeout(timer);
      const ttl = info.expiresAt ? Date.parse(info.expiresAt)-Date.now() : 900000;
      if (ttl <= 0) return lock('Autorisation expirée.');
      timer = setTimeout(() => lock('Autorisation expirée.'),ttl);
      clearInterval(monitor);
      if(info.expiresAt) monitor=setInterval(checkSession,15000);
      legacy.hidden = true;
      if (setting && !selected) selected = rows.find(r=>r.key===setting)?.id || '';
      render();
    } catch (err) { if (cycle === epoch) lock(err.status === 403 ? 'Accès propriétaire requis pour gérer.' : 'Relevé indisponible.'); }
  }
  function render() {
    pending = null;
    const p = data.policy, alerts = rows.filter(x => x.reason || x.state === 'Indisponible');
    const heading = '<div class="ncs-bar"><b>Réglages et effets réels</b><small>'+e(date(data.generatedAt))+' · nouveaux fils</small>'+
      (data.expiresAt?'<small>Accès jusqu’à '+e(new Date(data.expiresAt).toLocaleTimeString('fr-CA',{hour:'2-digit',minute:'2-digit'}))+'</small>':'')+
      button('refresh','Actualiser')+button('lock',data.expiresAt?'Reverrouiller':'Fermer')+'</div>'+
      '<div class="ncs-tabs">'+Object.entries(tabs).map(([id,label])=>button('tab',label,'data-tab="'+id+'" aria-pressed="'+(tab===id)+'"')).join('')+'</div>'+
      '<details class="ncs-compare" '+(reference?'open':'')+'><summary>Comparer deux installations</summary>'+
      '<p>Exporter un relevé sur l’autre installation, puis le lire ici. Seulement les valeurs techniques simples admises et les préférences numériques ou oui/non. Aucun envoi au serveur.</p>'+
      '<div class="ncs-bar">'+button('export','Exporter ce relevé')+'<label>Lire un relevé local<input type="file" accept=".json" id="ncs-reference"></label>'+
      (reference?button('diff',rows.filter(differs).length+' écarts · '+date(reference.at))+button('clear','Retirer la référence'):'')+'</div></details>'+
      '<p role="status" id="ncs-note">'+e(message)+'</p>';
    if (tab==='history') {
      base.innerHTML = heading+'<p>Changements des préférences structurées et des horaires gérés ici. Les instructions privées et les secrets sont exclus. Un retour exige une nouvelle simulation.</p>'+
        '<div class="ncs-log">'+(changes.map((c,i)=>{
          const row=rows.find(x=>x.id===c.scope+'/'+c.key);
          return '<div><small>'+e(date(c.at))+' · '+e(row?.source || c.scope)+' · rév. '+e(c.revision)+'</small><b>'+e(row?.title || c.key)+'</b><p>'+
            e(fmt(c.from))+' → '+e(fmt(c.to))+'</p>'+(row && row.revision===c.revision ? button('undo','Préparer le retour','data-undo="'+i+'"') : 'Révision passée · relire la fiche')+'</div>';
        }).join('') || 'Aucun changement enregistré.')+'</div>';
      return;
    }
    const list = rows.filter(r=>tab==='overview' || r.section===tab || tab==='features' && r.feature);
    const sources = [...new Set(list.map(x=>x.source))];
    const overview = tab==='overview' ? '<div class="ncs-tiles">'+
      link('core/HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY','Entrée explicite · '+(p.explicit?'oui':'non'))+
      link('core/HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND','Nestor · '+p.personal)+
      link('core/HOUSEHOLD_FAMILY_CONVERSATION_BACKEND','Famille · '+p.family)+
      button('alerts',alerts.length+' points à vérifier')+'</div>'+
      '<p>Priorité aux blocages. Une préférence enregistrée peut rester sans effet. Une lecture réussie ne confirme que le résultat indiqué.</p>' : '';
    const info = tab==='services' ? '<p>Les consoles inscrites dans Playground gardent leurs propres validations. Elles se chargent uniquement à votre demande.</p>' : tab==='jobs' ? '<p>'+(jobs ? 'Relevé du '+e(date(jobs.observedAt)) : 'Lecture des horaires indisponible.')+
      ' · <a href="/automations">Historique des exécutions</a> · <a href="/automations?view=calendar">Calendrier et ressources</a></p>' : '';
    base.innerHTML = heading+overview+info+
      '<div class="ncs-bar"><input type="search" aria-label="Rechercher un réglage" placeholder="Rechercher un réglage ou un effet" value="'+e(query)+'">'+
      '<select aria-label="Source" id="ncs-area">'+option('','Toutes les sources',area)+sources.map(s=>option(s,s,area)).join('')+'</select>'+
      '<select aria-label="État" id="ncs-state">'+option('','Tous les états',filter)+option('alerts','À vérifier',filter)+(reference?option('diff','Écarts',filter):'')+states.map(s=>option(s,s,filter)).join('')+'</select>'+
      button('reset','Effacer')+'</div><div class="ncs-grid"><div><small id="ncs-count" role="status"></small><div id="ncs-list"></div></div>'+
      '<article id="ncs-detail" tabindex="-1"></article></div>';
    const search = $('input[type=search]');
    search.oninput = () => { query=search.value; update(); };
    $('#ncs-area').onchange = event => { area=event.target.value; update(); };
    $('#ncs-state').onchange = event => { filter=event.target.value; update(); };
    function update() {
      pending = null;
      const matches = list.filter(r=>(!filter || (filter==='alerts' ? alerts.includes(r) : filter==='diff' ? differs(r) : r.state===filter)) &&
        (!area || area===r.source) && text([r.title,r.key,r.desc,r.reason,r.source].join(' ')).includes(text(query.trim())));
      if (tab==='overview') matches.sort((a,b)=>Number(alerts.includes(b))-Number(alerts.includes(a)));
      if (!matches.some(r=>r.id===selected)) selected = matches[0]?.id || '';
      $('#ncs-count').textContent = matches.length+' sur '+list.length;
      $('#ncs-list').innerHTML = matches.map(r=>'<button type="button" data-do="row" data-id="'+e(r.id)+'" aria-current="'+(r.id===selected)+'">'+
        '<span><b>'+e(r.title)+'</b><small>'+e(r.source)+' · '+e(fmt(r.value))+(differs(r)?' · Écart':'')+'</small></span>'+badge(r.state)+'</button>').join('');
      detail();
    }
    update();
  }
  function editor(r) {
    const f=r.field, job=r.job;
    if (f?.unavailable || !f && !job?.toggle && !job?.cadence && !r.plan) return '';
    let control;
    if (r.plan) {
      const values = r.plan.choices;
      control = values ? '<select name="value">'+values.map(v=>option(v,v,r.value)).join('')+'</select>'
        : '<input name="value" type="number" min="0" step="any" required value="'+e(r.value)+'">';
    } else if (f?.type==='number') {
      control = '<input name="value" type="number" step="'+e(f.step)+'" min="'+e(f.min)+'" max="'+e(f.max)+'" value="'+e(r.value)+'" required>';
    } else if (f?.type==='enum') control = '<select name="value">'+f.choices.map(c=>option(c.value,c.label,r.value,c.disabled)).join('')+'</select>';
    else control = '<select name="value">'+option('true','Activé',r.value?'true':'false')+option('false','Désactivé',!r.value?'false':'true')+'</select>';
    let result = job && !job.toggle ? '' : '<form data-edit="value"><label>'+(r.plan?'Proposition de déploiement':'Nouvelle valeur')+control+
      '</label><button type="submit">Simuler</button>'+(f?.overridden ? button('default','Rétablir le défaut'):'')+'</form>';
    if (job?.cadence) {
      const s=job.schedule;
      result+='<form data-edit="schedule"><label>Cadence · '+e(s.timezone)+'<select name="type">'+
        Object.entries({daily:'Quotidien',weekdays:'En semaine',weekly:'Hebdomadaire',interval:'Intervalle'}).map(([k,t])=>option(k,t,s.type)).join('')+'</select></label>'+
        '<label>Heure<input name="at" type="time" value="'+e(s.at || '03:00')+'"></label>'+
        '<label>Jour<select name="weekday">'+weekdays.map((v,i)=>option(i,v,s.weekday)).join('')+'</select></label>'+
        '<label>Minutes<input name="minutes" type="number" min="5" max="1440" value="'+e(s.minutes || 60)+'"></label><button>Simuler la cadence</button></form>';
    }
    return result;
  }
  const current = () => rows.find(x=>x.id===selected);
  function detail() {
    pending=null;
    const r=current(), panel=$('#ncs-detail');
    if (!r) { panel.textContent='Aucun résultat. Modifiez la recherche ou les filtres.'; return; }
    const dep=rows.find(x=>x.id===r.depends || x.key===r.depends);
    const related=rows.filter(x=>x.depends===r.key || x.depends===r.id);
    panel.innerHTML='<div class="ncs-bar"><h3>'+e(r.title)+'</h3>'+badge(r.state)+'</div><code>'+e(r.key)+'</code>'+
      '<div class="ncs-values">'+cell('Défaut',r.initial)+cell('Source',r.source)+cell('Valeur lue',r.value)+(reference?cell('Référence',reference.values.get(r.id) ?? 'Non comparé'):'')+'</div>'+
      (r.job?.schedule?'<p>'+e(fmt(r.job.schedule))+'</p>':'')+
      (r.reason?'<div class="ncs-warning">'+e(r.reason)+'</div>':'')+
      '<p>'+e(r.desc)+'</p><p>'+e(r.origin)+'</p><p>'+e(r.effect)+'</p>'+
      (dep?'<div>Voir aussi · '+link(dep.id,dep.title)+'</div>':'')+
      (related.length?'<details><summary>Effets liés · '+related.length+'</summary>'+related.map(x=>link(x.id,x.source+' · '+x.title)).join('')+'</details>':'')+
      (destination(r)?.embedded ? button('console','Ouvrir ici')+' ' : '')+
      (r.href?'<a href="'+e(r.href)+'" '+(r.href.startsWith('#')?'data-section-link':'target="_blank" rel="noopener"')+'>'+
        (r.href.startsWith('#')?'Voir la section':'Ouvrir dans un onglet ↗')+'</a>':'')+
      (r.plan?'<p>Plan à remettre au responsable du déploiement. Aucun fichier actif ne sera modifié.</p>':'')+
      editor(r)+'<div id="ncs-preview" role="status"></div>'+
      (r.undo?'<details><summary>Retour arrière</summary>'+e(r.undo)+'</details>':'');
    for (const form of panel.querySelectorAll('form')) {
      const cadence = form.dataset.edit==='schedule', fields=form.elements;
      if (cadence) {
        const sync=()=>{ for (const k of ['at','weekday','minutes']) {
          const type=fields.type.value, hidden=k==='at'?type==='interval':k==='minutes'?type!=='interval':type!=='weekly';
          fields[k].disabled=hidden; fields[k].closest('label').hidden=hidden;
        }};
        fields.type.onchange=sync; sync();
      }
      form.oninput=()=>{pending=null; $('#ncs-preview').replaceChildren();};
      form.onsubmit=event=>{
        event.preventDefault();
        const value=Object.fromEntries(new FormData(form));
        if (cadence) {
          for (const k of ['minutes','weekday']) if(k in value) value[k]=Number(value[k]);
          preview(r,{ ...value, timezone:r.job.schedule.timezone });
        } else preview(r,r.plan || r.field?.type==='enum' ? value.value : r.field?.type==='number' ? Number(value.value) : value.value==='true');
      };
    }
  }
  function destination(row) {
    if (!row.href || row.href.startsWith('#')) return null;
    return row.dest || data.destinations?.find(d=>d.href===row.href);
  }
  function openConsole(row) {
    const dest=destination(row);
    const frame=dest && root.AgentXSettingsFrame(dest);
    if(!frame) { $('#ncs-note').textContent='Utilisez le lien vers la console dans un onglet.'; return; }
    pending=null;
    base.innerHTML='<div class="ncs-bar">'+button('back','← Réglages')+'<b>'+e(dest.label)+'</b>'+
      '<a target="_blank" rel="noopener" href="'+e(dest.href)+'">Nouvel onglet ↗</a>'+button('lock','Fermer')+'</div>'+
      '<p>Les confirmations et le retour arrière relèvent de cette console. Enregistrez votre travail avant de quitter.</p>';
    base.append(frame);
    $('[data-do=back]').focus();
  }
  function warning(err,apply) {
    if (err.status===409) return 'Révision modifiée. Actualisez avant de préparer un autre changement.';
    if (err.status===400 || err.status===422) return 'Valeur identique ou non admise. Vérifiez la sélection.';
    if (err.status===403) return 'Accès refusé. Vérifiez votre autorisation.';
    return apply?'Résultat incertain. Vérifiez le reçu et actualisez avant toute autre action.':'Lecture indisponible. Réessayez après vérification.';
  }
  async function effects(r,plan) {
    if (!r.field && !r.plan) return '';
    const info=structuredClone(data), services=structuredClone(reports.services);
    if (r.field) info.scopes.find(s=>s.name===r.scope).fields.find(f=>f.key===r.key).value=plan.to;
    if (r.plan) {
      const variable=services.find(s=>s.service===r.source).variables.find(v=>v.name===r.key);
      variable.value=plan.to; variable.set=true;
      if (r.simulate) info.policy=await read(api+'/simulate',{key:r.key,value:plan.to});
    }
    const updated=catalog.build(info,services,jobs,extra);
    const changes=[];
    if (r.simulate) {
      for(const [key,label] of [['personal','Nestor'],['family','Famille'],['familyReady','Profil familial configuré']]) {
        if(data.policy[key]!==info.policy[key]) changes.push(label+' · '+fmt(data.policy[key])+' → '+fmt(info.policy[key]));
      }
    }
    const prior=new Map(rows.map(row=>[row.id,row]));
    for (const after of updated) {
      const before=prior.get(after.id);
      if (before && before.state!==after.state) changes.push(after.source+' · '+after.title+' · '+before.state+' → '+after.state);
    }
    return changes.length?'<p>Effets prévus selon les règles connues</p><ul>'+changes.map(t=>'<li>'+e(t)+'</li>').join('')+'</ul>':'';
  }
  async function preview(r,value) {
    const node=$('#ncs-preview');
    if (!node || writing) return;
    const input={ scope:r.scope, key:r.key, revision:r.revision, value };
    const draft={ input, row:r }; pending=draft;
    node.textContent='Vérification en cours…';
    try {
      if (r.plan && (value===String(r.value) || !value)) throw { status:400 };
      const plan = r.plan ? {from:r.value,to:value} : await read(api+'/preview',input);
      const impact=await effects(r,plan);
      if (draft!==pending || !node.isConnected) return;
      const reason = catalog.consequences[r.key] || r.effect;
      node.innerHTML='<h4>Simulation · aucun changement appliqué</h4><p>'+e(fmt(plan.from))+' → '+e(fmt(plan.to))+(plan.reset?' · défaut':'')+'</p>'+
        impact+'<p>'+e(reason)+'</p>'+(r.reason?'<p>À vérifier · '+e(r.reason)+'</p>':'')+
        (r.plan?button('download','Télécharger le plan et le retour'):button('apply','Confirmer et appliquer'))+button('cancel','Annuler');
    } catch(err) { if (draft===pending) { pending=null; node.textContent=warning(err,false); } }
  }
  function download(r,value) {
    const overlay = v=>({ services:{ [r.source]:{ environment:{ [r.key]:v } } } });
    const plan={ type:'agentx.deployment-review/v1', observedAt:reports.generatedAt, service:r.source, key:r.key,
      before:r.plan.set?r.plan.before:null, proposed:overlay(value), rollback:r.plan.set?overlay(r.plan.before):{removeOverride:r.key},
      impact:catalog.consequences[r.key] || r.desc, instructions:r.effect,
      review:'Comparer à la source installée avant toute intervention. Conserver la valeur antérieure et les autres paramètres. Ce document ne déploie rien.' };
    saveJSON(plan,'plan-'+r.source+'-'+r.key+'.json');
  }
  function saveJSON(plan,filename) {
    const a=document.createElement('a');
    a.href=URL.createObjectURL(new Blob([JSON.stringify(plan,null,2)],{type:'application/json'}));
    a.download=filename; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href),1000);
  }
  function select(id) {
    selected=id; query=area=filter=''; tab='overview'; render();
    const active=$('[aria-current=true]');
    if(active) $('#ncs-list').scrollTop = active.offsetTop;
    $('#ncs-detail').focus({preventScroll:true});
    $('#ncs-detail').scrollIntoView({block:'nearest'});
  }
  base.addEventListener('change',async event=>{
    if(event.target.id!=='ncs-reference' || writing)return;
    const file=event.target.files[0], cycle=epoch;
    if(!file)return;
    try {
      if(file.size>128*1024)throw new Error();
      const raw=await file.text();
      if(cycle!==epoch || writing)return;
      importReference(JSON.parse(raw));
      message=reference.values.size+' valeurs comparables.';filter='';render();
    } catch { if(cycle===epoch) $('#ncs-note').textContent='Relevé incompatible ou trop volumineux.'; }
  });
  base.addEventListener('click',async event=>{
    const anchor=event.target.closest('[data-section-link]');
    if (anchor) {
      const section=document.getElementById(anchor.hash.slice(1));
      if(section?.classList.contains('collapsed')) section.querySelector('.nc-section-toggle')?.click();
    }
    const btn=event.target.closest('button[data-do]');
    if (!btn || writing) return;
    const a=btn.dataset.do;
    if (a==='console') openConsole(current());
    else if(a==='back') { message=''; await load(true); }
    else if (a==='export') saveJSON(snapshot(),'agentx-comparaison.json');
    else if (a==='clear') { reference=null;filter=message='';render(); }
    else if (a==='diff') { tab='overview';filter='diff';query=area=selected=message='';render(); }
    else if (a==='access') {
      const note=$('#ncs-access');
      try {
        const reply=await read(api+'/access',{});
        if (!/^[a-f0-9]{64}$/.test(reply.challenge)) throw new Error();
        note.innerHTML='<p>Depuis le terminal privé du conteneur Core, autorisez uniquement le navigateur devant vous. Puis cliquez sur « Vérifier l’accès ». Durée maximale de 15 minutes. HTTPS requis.</p><code>node scripts/approve-settings.js '+reply.challenge+'</code>';
      } catch { note.textContent='Utilisez la session propriétaire de votre installation.'; }
    } else if (a==='lock') {
      lock('Fermeture…',false);
      try {
        const result=await read(api+'/lock',{});
        if(result.family) return location.assign('/panel');
        lock('Gestion fermée.');
      } catch { lock('Fermeture non confirmée. Vérifiez votre session.'); }
    } else if (a==='refresh') { message=''; await load(true); }
    else if (a==='tab' || a==='reset' || a==='alerts') {
      if(a==='tab')tab=btn.dataset.tab;
      query=area=selected=message='';filter=a==='alerts'?'alerts':'';render();
    } else if (a==='select') select(btn.dataset.id);
    else if (a==='row') {
      selected=btn.dataset.id;
      base.querySelectorAll('[aria-current]').forEach(b=>b.setAttribute('aria-current',String(b===btn)));
      detail();
      if (innerWidth<850) $('#ncs-detail').scrollIntoView({block:'nearest'});
    } else if (a==='undo') {
      const c=changes[Number(btn.dataset.undo)];
      select(c.scope+'/'+c.key);
      await preview(current(),c.from);
    } else if (a==='default') await preview(current(),null);
    else if (a==='cancel') detail();
    else if (a==='download' && pending?.row.plan) download(pending.row,pending.input.value);
    else if (a==='apply' && pending && !pending.row.plan) {
      writing=true;
      const before=pending, cycle=epoch;
      pending=null; btn.disabled=true;
      $('#ncs-preview').textContent='Enregistrement en cours…';
      try {
        const receipt=await read(api+'/apply',{...before.input,confirmed:true});
        if(cycle!==epoch)return;
        await load(true,receipt);
      } catch(err) {
        if (cycle===epoch) {
          $('#ncs-preview').textContent=warning(err,true);
          if (![400,422].includes(err.status)) lock(warning(err,true));
        }
      } finally { writing=false; }
    }
  });
  root.addEventListener('pagehide',()=>lock('Gestion fermée.',false));
  root.addEventListener('pageshow',event=>{ if(event.persisted)load(true); });
  root.NerveSettings = { mount(payload) {
    reports=payload;
    load(false);
  } };
})(window);
