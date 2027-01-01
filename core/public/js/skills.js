(() => {
  'use strict';
  const $ = id => document.getElementById('sk-' + id);
  const titles = { product: 'AgentX', instance: 'Instance privée', local: 'Ajout local',
    bundled: 'Hermes intégré', optional: 'Hermes facultatif', former: 'Ancien lot Hermes', unknown: 'Non répertorié' };
  const state = { data: null, profile: null, rows: [], selection: '', view: 'origin', epoch: 0, request: 0 };
  const node = (tag, text, cls = '') => {
    const n = document.createElement(tag);
    n.textContent = text;
    n.className = cls;
    return n;
  };
  const short = digest => digest ? digest.slice(0, 12) : 'Indisponible';
  const when = iso => new Date(iso).toLocaleString('fr-CA', { dateStyle: 'medium', timeStyle: 'short' });
  function facts(parent, pairs) {
    const list = node('dl', '');
    for (const [label, value] of pairs) {
      if (value !== undefined && value !== null) list.append(node('dt', label), node('dd', value));
    }
    parent.append(list);
  }
  async function json(url) {
    const res = await fetch(url, { cache: 'no-store', redirect: 'error', credentials: 'same-origin' });
    if (!res.ok) throw Error('HTTP ' + res.status);
    return res.json();
  }
  function native(profile, name) {
    const params = new URLSearchParams({ profile });
    if (name) params.set('name', name);
    return '/hermes/api/skills' + (name ? '/content' : '') + '?' + params;
  }
  function summary() {
    const rows = state.rows;
    const metrics = [
      [state.connected ? rows.filter(r => r.live?.enabled).length : '—', 'Activés dans Hermes'],
      [rows.filter(r => r.source === 'product').length, 'Fournis par AgentX'],
      [rows.filter(r => r.custom || r.source === 'instance').length, 'Propres au profil'],
      [rows.filter(r => r.attention).length, 'À vérifier']
    ];
    $('summary').replaceChildren(...metrics.map(([count, label]) => {
      const card = node('div', '');
      card.append(node('b', count), node('small', label));
      return card;
    }));
  }
  function filtered() {
    const text = $('find').value.trim().toLowerCase();
    const source = $('source').value;
    const mode = $('filter').value;
    return state.rows.filter(r => {
      const pass = { visible: !state.connected || r.live, review: r.attention,
        adapted: r.custom || r.source === 'instance', inactive: r.live?.enabled === false,
        disk: state.connected && !r.live, all: true };
      return pass[mode] && (!source || source === r.source) &&
        [r.name, r.live?.description, r.live?.category, titles[r.source]].join(' ').toLowerCase().includes(text);
    });
  }
  function results(reset = false) {
    const rows = filtered();
    if (!rows.some(r => r.name === state.selection)) {
      state.selection = rows[0]?.name || '';
      state.view = 'origin';
    }
    $('count').textContent = rows.length + (rows.length === 1 ? ' fiche' : ' fiches');
    const controls = rows.map(r => {
      const b = node('button', '', 'sk-item');
      b.type = 'button';
      b.dataset.skill = r.name;
      b.setAttribute('aria-pressed', String(r.name === state.selection));
      b.append(node('strong', r.name), node('small', titles[r.source] + (r.attention ? ' · À vérifier' : ''),
        r.attention ? 'attention' : ''), node('span', r.live?.usage ?? '—'));
      b.onclick = () => {
        state.selection = r.name;
        for (const el of $('list').querySelectorAll('button')) el.setAttribute('aria-pressed', String(el === b));
        details();
        if (window.innerWidth <= 780) $('card').scrollIntoView({ block: 'start' });
      };
      return b;
    });
    $('list').replaceChildren(...(rows.length ? controls : [node('p', 'Aucune fiche. Essaie un autre filtre.', 'empty')]));
    if (reset) $('list').scrollTop = 0;
    details();
  }
  function origin(row, pane) {
    const tag = row.live?.provenance;
    facts(pane, [
      ['Origine vérifiée', titles[row.source]],
      ['Emplacement', row.path && (row.local ? 'Profil / skills / ' : 'Dossier partagé / ') + row.path],
      ['Classement Hermes', tag], ['Catégorie', row.live?.category],
      ['Empreinte de la fiche', row.hash], ['Activité Hermes', row.live?.usage]
    ]);
    if (row.custom) pane.append(node('p', 'La description contient une adaptation locale.', 'hint'));
    if (row.shadowed || (row.local && tag === 'external')) pane.append(node('p',
      'Le profil possède une copie locale prioritaire. Vérifie aussi le répertoire externe.', 'alert'));
    if (!row.local && row.path) pane.append(node('p', 'Cette fiche provient du dossier partagé. Une édition directe peut toucher plusieurs clients.', 'alert'));
    if (row.source === 'former') pane.append(node('p', 'Le manifeste garde cette fiche. La version Hermes installée ne fournit plus de base comparable.', 'hint'));
    if (row.release) {
      const files = row.release.files;
      pane.append(node('h3', 'Paquet de la maison'));
      facts(pane, [
        ['Version Core', short(state.data.revision)], ['Version livrée', short(row.release.revision)],
        ['Adaptations', files.filter(f => f.custom).length + ' fichiers'],
        ['À mettre à jour', files.filter(f => f.update).length + ' fichiers'],
        ['Écarts depuis la livraison', files.filter(f => f.changed).length]
      ]);
    }
  }
  function lineDiff(parent, source, current) {
    const a = source.split('\n'), b = current.split('\n');
    const block = node('pre', '', 'block');
    // Limit quadratic work for unusually large editor files.
    if (a.length * b.length > 250000 || a.length + b.length > 5000) {
      parent.append(node('p', 'Fichier trop long pour la comparaison par ligne. Utilise le paquet et Hermes.'));
      return;
    }
    const size = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
      size[i][j] = a[i] === b[j] ? size[i+1][j+1]+1 : Math.max(size[i+1][j], size[i][j+1]);
    }
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { i++; j++; continue; }
      const add = i === a.length || (j < b.length && size[i][j+1] > size[i+1][j]);
      block.append(node('span', (add ? '+ ' + b[j++] : '− ' + a[i++]) + '\n', add ? 'plus' : 'minus'));
    }
    parent.append(block);
  }
  function draft(row, parent, before, initial, restore = null) {
    if (!state.profile.release || !row.local || !row.live || !crypto.randomUUID) return;
    const form = node('details', '');
    const target = 'skills/' + row.path;
    form.append(node('summary', restore ? 'Préparer une demande de restauration' : 'Préparer une modification'));
    form.append(node('p', 'Le fichier sera enregistré sur cet appareil. Seul un opérateur indépendant peut soumettre le brouillon et recueillir ton accord. Aucune modification immédiate.', 'hint'));
    const reason = node('input', '');
    reason.placeholder = 'Motif de la demande';
    reason.setAttribute('aria-label', 'Motif de la demande');
    reason.maxLength = 500;
    const editor = node('textarea', '');
    if (!restore) {
      editor.value = initial;
      editor.setAttribute('aria-label', 'Version proposée de SKILL.md');
      editor.spellcheck = false;
      form.append(editor);
    }
    const save = node('button', 'Télécharger le brouillon privé');
    const status = node('p', '', 'hint');
    status.setAttribute('role','status');
    save.onclick = () => {
      if (!reason.value.trim() || (!restore && (editor.value === initial ||
          !editor.value.trim() || new TextEncoder().encode(editor.value).length > 131072))) {
        status.textContent = 'Saisis le motif et une version modifiée valide de 128 Kio au maximum.';
        return;
      }
      const id = crypto.randomUUID();
      const body = { id, profile: state.profile.name, target, before, reason: reason.value.trim(),
        ...(restore ? { mode: 'restore', restore } : { mode: 'edit', change: editor.value }) };
      const link = node('a', '');
      link.href = URL.createObjectURL(new Blob([JSON.stringify(body)], { type: 'application/json' }));
      link.download = 'skill-' + id + '.json';
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 3000);
      status.textContent = 'Brouillon ' + id + ' préparé. Aucune demande transmise.';
    };
    form.append(reason, save, status);
    parent.append(form);
  }
  async function content(row, pane, token) {
    if (!row.live) return;
    const status = node('p', 'Lecture de la fiche auprès de Hermes…', 'hint');
    pane.append(status);
    try {
      const result = await json(native(state.profile.name, row.name));
      if (typeof result.content !== 'string' || result.name !== row.name) throw Error();
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(result.content));
      const digest = Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, '0')).join('');
      if (token !== state.request) return;
      status.textContent = row.hash === digest ? 'La fiche actuelle correspond au relevé.' : 'La fiche diffère du relevé ou vient d’apparaître. Nouvelle vérification nécessaire.';
      if (row.hash !== digest) status.className = 'alert';
      if (row.release && result.content !== state.data.entry) {
        pane.append(node('h3', 'SKILL.md · différences'), node('p', '− Paquet Core   /   + Copie actuelle', 'hint'));
        lineDiff(pane, state.data.entry, result.content);
      }
      const d = node('details', '');
      d.append(node('summary', 'Lire la fiche actuelle'), node('pre', result.content, 'block'));
      pane.append(d);
      if (row.hash === digest) draft(row, pane, digest, result.content);
    } catch {
      if (token === state.request) status.textContent = 'Lecture directe indisponible. Vérifie la session Hermes.';
    }
  }
  function compare(row, pane, token) {
    if (row.release) {
      pane.append(node('h3', 'Fichiers du paquet'), node('p', 'Les adaptations livrées sont distinguées des changements intervenus depuis le dernier déploiement.', 'hint'));
      for (const f of row.release.files) {
        const d = node('details', '');
        const flags = [f.custom && 'adapté', f.retained && 'conservé', f.changed && 'écart local', f.update && 'nouvelle base'].filter(Boolean);
        d.append(node('summary', f.name + ' · ' + (flags.join(', ') || 'identique'), f.changed || f.update ? 'attention' : ''));
        facts(d, [['Core actuel', f.upstream || 'Absent'], ['Livraison', f.expected || 'Absent'], ['Relevé', f.actual || 'Absent']]);
        pane.append(d);
      }
    } else if (row.referenceHash) {
      pane.append(node('p', row.modified ? 'Ce dossier diffère du lot Hermes installé. Les références annexes sont incluses.' : 'Le dossier est identique au lot Hermes installé.'));
      facts(pane, [['Lot Hermes', row.referenceHash], ['Profil', row.packageHash]]);
    } else pane.append(node('p', 'Aucune référence indépendante pour ce dossier dans le lot Hermes.'));
    void content(row, pane, token);
  }
  function history(row, pane) {
    const folder = row.path?.replace(/SKILL\.md$/, '');
    const receipts = state.profile.history.filter(r => folder && r.target.startsWith(folder));
    if (row.release) {
      pane.append(node('h3', 'Dernière livraison du paquet'));
      facts(pane, [['Version produit', row.release.revision], ['Version privée', row.release.homeRevision], ['Empreinte', row.release.digest]]);
    }
    pane.append(node('h3', 'Reçus de l’opérateur'));
    if (!receipts.length) pane.append(node('p', 'Aucun reçu pour cette fiche dans le relevé.', 'hint'));
    for (const v of receipts) {
      const card = node('details', '');
      card.append(node('summary', when(v.time * 1000) + ' · ' + v.state));
      facts(card, [['Cible', v.target], ['Identifiant', v.id], ['Décision liée à', v.digest],
        ['Avant', v.before], ['Après', v.after], ['Vérifié et libéré', v.verified && v.released ? 'Oui' : 'Non confirmé']]);
      if (v.target === row.path && v.verified && v.released && v.state === 'applied' && row.hash === v.after) {
        draft(row, card, v.after, '', v.id);
      }
      pane.append(card);
    }
    pane.append(node('p', 'L’opérateur vérifie la différence et recueille ton accord pour chaque changement ou restauration. Une édition directe dans Hermes suit son propre parcours.', 'hint'));
  }
  function details() {
    const token = ++state.request;
    const card = $('card'), pane = $('content');
    const r = state.rows.find(x => x.name === state.selection);
    card.replaceChildren();
    pane.replaceChildren();
    $('tabs').hidden = !r;
    if (!r) { card.append(node('p', 'Sélectionne une fiche.')); return; }
    const badges = node('div', '', 'sk-tags');
    badges.append(node('span', titles[r.source]), node('span', r.live ?
      (r.live.enabled ? 'Activé' : 'Désactivé') : state.connected ? 'Hors catalogue' : 'État inconnu'));
    card.append(node('h2', r.name), badges);
    if (r.live?.description) card.append(node('p', r.live.description.slice(0, 240) + (r.live.description.length > 240 ? '…' : '')));
    for (const tab of $('tabs').children) tab.setAttribute('aria-pressed', String(tab.dataset.view === state.view));
    ({ origin, changes: compare, history })[state.view](r, pane, token);
  }
  function reset() {
    $('source').value = '';
    $('filter').value = 'visible';
    $('find').value = '';
    results(true);
    summary();
  }
  async function load(renew) {
    const epoch = ++state.epoch;
    ++state.request;
    $('app').hidden = $('native').hidden = true;
    $('state').textContent = 'Lecture du catalogue…';
    $('refresh').disabled = true;
    try {
      const desired = $('profile').value;
      if (renew) {
        const {data} = await json('/api/operator-skill/catalog');
        if (epoch !== state.epoch) return;
        state.data = data;
        $('profile').replaceChildren(...data.profiles.map(p => new Option(p.name, p.name)));
        if (data.profiles.some(p => p.name === desired)) $('profile').value = desired;
      }
      const p = state.data.profiles.find(x => x.name === $('profile').value);
      if (!p) throw Error();
      const list = await json(native(p.name)).catch(() => null);
      if (epoch !== state.epoch) return;
      state.profile = p;
      state.connected = Array.isArray(list);
      const rows = new Map(p.skills.map(s => [s.name, { ...s }]));
      for (const live of state.connected ? list : []) {
        if (!rows.has(live.name)) rows.set(live.name, { name: live.name, source: 'unknown' });
        rows.get(live.name).live = live;
      }
      state.rows = [...rows.values()].map(r => {
        const release = r.name === 'agentx' ? p.release : null;
        const attention = r.shadowed || r.source === 'unknown' || r.source === 'former' ||
          (r.local && r.live?.provenance === 'external') || (r.modified && !r.custom) ||
          release?.files.some(f => f.changed || f.update);
        return { ...r, release, attention };
      }).sort((a,b) => Number(Boolean(b.release)) - Number(Boolean(a.release)) || a.name.localeCompare(b.name));
      $('source').replaceChildren(new Option('Toutes les origines', ''), ...Object.entries(titles)
        .filter(([key]) => state.rows.some(r => r.source === key)).map(([key, title]) => new Option(title, key)));
      if (!renew) { state.selection = ''; state.view = 'origin'; }
      const seen = new Date(state.data.observedAt);
      const stale = Date.now() - seen.getTime() > 15 * 60000;
      $('state').textContent = (state.connected ? 'Catalogue Hermes en direct' : 'Hermes indisponible · inventaire seul') +
        ' · Relevé des fichiers du ' + when(seen) + (stale ? ' · à actualiser sur l’hôte' : '');
      $('state').className = !state.connected || stale ? 'attention' : '';
      $('native').href = '/hermes/skills?profile=' + encodeURIComponent(p.name);
      $('app').hidden = $('native').hidden = $('profile').disabled = false;
      reset();
    } catch {
      if (epoch === state.epoch) $('state').textContent = 'Inventaire indisponible. Vérifie le relevé de l’instance puis actualise.';
    } finally {
      if (epoch === state.epoch) $('refresh').disabled = false;
    }
  }
  $('find').oninput = $('source').onchange = $('filter').onchange = () => results(true);
  $('clear').onclick = reset;
  $('profile').onchange = () => load(false);
  $('refresh').onclick = () => load(true);
  for (const tab of $('tabs').children) tab.onclick = () => { state.view = tab.dataset.view; details(); };
  void load(true);
})();
