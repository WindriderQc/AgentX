'use strict';

(() => {
  const el = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
  const labels = {
    online: ['En ligne', '#58e6bc'], recent: ['Récent', '#7abaff'],
    historical: ['Historique', '#9aaabb'], never_confirmed: ['Non confirmé', '#e7bb72']
  };
  const types = {
    first_record: 'Première observation', device_returned: 'Retour', device_offline: 'Perte de visibilité',
    device_ip_changed: 'Changement d’IP', ip_reassigned: 'IP réattribuée', device_identity_conflict: 'Conflit d’identité'
  };
  const sourceStates = { covered: 'Actif', silent: 'Silencieux', retired: 'Archivé', stale: 'Relevé périmé' };
  const state = d => Object.hasOwn(labels, d.observation?.state) ? d.observation.state : 'never_confirmed';
  const name = d => d.alias || d.hostname || d.vendor || d.ip || 'Sans nom';
  const time = v => v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString('fr-CA', {
    day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', year: 'numeric'
  }) : 'Date inconnue';
  const idOf = value => /^[a-f0-9]{24}$/.test(value) ? value : '';
  const pill = key => '<span class="state" style="--dot:' + labels[key][1] + '"><i class="ng-dot"></i>' + labels[key][0] + '</span>';
  const data = '/api/data-toolbox/network/';
  let devices = [], sources = [], coverage, alerts, sourceId, pageSize = 25;
  let filter = 'all', tab = 'devices', generation = 0, detailVersion = 0;
  const byId = id => devices.find(d => d._id === id);
  async function read(url) {
    const r = await fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(12000) });
    if (!r.ok) throw Error('HTTP ' + r.status);
    const body = await r.json();
    return body.data ?? body;
  }

  // Nodes are observations from one source. Edges do not represent cabling,
  // routing, traffic or a guarantee that the device is still connected.
  function plot() {
    const source = sources.find(s => s.scannerId === sourceId);
    const all = devices.filter(d => d.scanSource === sourceId);
    el('hover').hidden = true;
    if (!source) {
      el('map-label').textContent = '';
      el('map').innerHTML = '<div class="empty" style="padding-top:100px">Aucun collector enregistré.</div>';
      return;
    }
    const rows = all.slice(0, 96);
    const rings = Math.max(1, Math.ceil(rows.length / 32));
    const width = Math.max(330, el('map').clientWidth);
    const height = width < 550 ? 240 : 338;
    const x = width / 2, y = height / 2 + 24;
    let grid = '', lines = '', dots = '';
    for (let i = 0; i < rings; i++) {
      const t = rings === 1 ? 1 : i / (rings - 1);
      const rx = (width * .44 - 8) * (.58 + .42 * t), ry = (height * .374) * (.58 + .42 * t);
      grid += `<ellipse class="orbit" cx="${x}" cy="${y}" rx="${rx}" ry="${ry}"/>`;
      const slice = rows.filter((_, idx) => idx % rings === i);
      slice.forEach((d, idx) => {
        const angle = (idx + .5 * i) * Math.PI * 2 / slice.length;
        const px = x + Math.cos(angle) * rx, py = y + Math.sin(angle) * ry;
        const color = d.identityConflict ? '#ff9b85' : labels[state(d)][1];
        const opacity = filter === 'all' || filter === state(d) ? 1 : .22;
        lines += `<path class="ray" stroke="${color}" d="M${x},${y} L${px},${py}"/>`;
        dots += `<g tabindex="0" role="button" aria-label="${esc(name(d))} · ${labels[state(d)][0]}" class="point" data-id="${idOf(d._id)}" transform="translate(${px} ${py})" opacity="${opacity}" fill="${color}">
          <circle r="10" class="halo" fill-opacity=".14"/><circle r="4.8" stroke="#0c171d" stroke-width="1.5"/></g>`;
      });
    }
    el('map').innerHTML = `<svg viewBox="0 0 ${width} ${height}" aria-label="Dernier collector ayant observé chaque appareil">
      ${grid}${lines}
      <g transform="translate(${x},${y})">
        <circle r="45" fill="#194140" stroke="#2a6159" opacity=".7"/>
        <circle r="36" fill="#10262b" stroke="#66ddbe"/>
        <path d="M-13,-16h26v8h-26z M-13,-4h26v8h-26z M-9,-12h4 M-9,0h4" stroke="#89f6d7" fill="none" stroke-width="1.7" stroke-linejoin="round"/>
        <text text-anchor="middle" class="center" y="21">${all.length}</text>
      </g>${dots}</svg>`;
    el('map-label').textContent = source.scannerId + (source.retiredAt ? ' · archive' : '') +
      ' · Dernière source de ' + all.length + ' fiches sur ' + devices.length +
      (rows.length < all.length ? ' · 96 points affichés' : '');
  }
  function preview(e) {
    const d = byId(e.target.closest('[data-id]')?.dataset.id);
    el('hover').hidden = !d;
    if (d) el('hover').textContent = [name(d), d.ip, labels[state(d)][0]].filter(Boolean).join(' · ');
  }
  for (const event of ['pointerover', 'focusin']) el('map').addEventListener(event, preview);
  for (const event of ['pointerleave', 'focusout']) el('map').addEventListener(event, () => { el('hover').hidden = true; });
  el('map').addEventListener('keydown', e => {
    if (['Enter', ' '].includes(e.key) && e.target.dataset.id) { e.preventDefault(); openDevice(e.target.dataset.id); }
  });
  new ResizeObserver(() => { if (sources.length) plot(); }).observe(el('map'));

  function overview() {
    const expected = sources.filter(s => !s.retiredAt);
    const latest = expected.map(s => s.lastScanAt).filter(Boolean).sort().at(-1);
    const good = coverage?.status === 'complete';
    el('freshness').textContent = latest ? 'Dernier relevé le ' + time(latest) : 'Aucun relevé des collectors attendus';
    const metrics = [[devices.length, 'Appareils'], [devices.filter(d => state(d) === 'online').length, 'En ligne', 'mint'],
      [coverage ? coverage.covered + '/' + coverage.expected : '—', 'Couverture', good ? 'mint' : 'warning'],
      [alerts ? alerts.alerts.length + (alerts.truncated ? '+' : '') : '—', 'Alertes']];
    el('stats').innerHTML = metrics.map(([n, title, tone]) =>
      `<div><strong class="${tone || ''}">${n}</strong><small>${title}</small></div>`).join('');
    el('collectors').querySelector('summary').textContent = (good ? 'Couverture complète' :
      !coverage?.expected ? 'Aucun collector attendu' : 'Couverture dégradée') +
      ' · ' + (coverage?.active ?? 0) + (coverage?.active > 1 ? ' collectors actifs' : ' collector actif') +
      ' · ' + (coverage?.retired ?? 0) + (coverage?.retired > 1 ? ' archivés' : ' archivé');
    el('sources').innerHTML = sources.map((s,i) =>
      `<div class="ng-flex"><b>${esc(s.scannerId)}</b><span>${esc(sourceStates[s.state] || 'Inconnu')} · ${time(s.lastScanAt)}</span>
      <button class="ng-btn" data-source="${i}">Voir la carte</button></div>`).join('');
    if (!sources.some(s => s.scannerId === sourceId)) sourceId = expected.find(s => s.active)?.scannerId ?? expected[0]?.scannerId ?? sources[0]?.scannerId;
    legend();
  }
  function legend() {
    el('legend').innerHTML = ['all', ...Object.keys(labels)].map(k => {
      const count = devices.filter(d => k === 'all' || k === state(d)).length;
      return k !== 'all' && !count ? '' : `<button data-filter="${k}" aria-pressed="${filter === k}">${k === 'all' ? 'Tous' : pill(k)} <b>${count}</b></button>`;
    }).join('');
    plot();
  }
  function inventory() {
    const q = el('search').value.trim().toLowerCase();
    const rows = devices.filter(d => (filter === 'all' || state(d) === filter) &&
      [d.hostname, d.alias, d.mac, d.ip, d.vendor, d.scanSource].some(v => String(v || '').toLowerCase().includes(q)));
    const list = rows.slice(0, pageSize).map(d =>
      `<button class="ng-row" data-id="${idOf(d._id)}">
        <span><strong>${esc(name(d))}</strong><small>${esc(d.ip || 'IP inconnue')}</small></span>
        <span class="mono">${esc(d.mac || '—')}</span>
        <span>${pill(state(d))}${d.identityConflict ? '<small>Conflit</small>' : ''}</span>
        <span>${esc(d.scanSource || '—')}</span><small>${time(d.lastSeen)}</small><i class="fa-solid fa-angle-right"></i></button>`).join('');
    el('results').innerHTML = rows.length ?
      '<div class="ng-row labels"><span>Appareil / IP</span><span>MAC</span><span>État</span><span>Collector</span><span>Dernière vue</span><span></span></div>' + list +
      `<div class="bar ng-flex">${Math.min(rows.length,pageSize)} sur ${rows.length} ${rows.length > pageSize ? '<button id="more">Afficher la suite</button>' : ''}</div>` :
      '<p class="empty">Aucun appareil pour cette recherche.</p>';
  }
  function item(ev, detail) {
    const key = String(ev.type).replace(/^network\./, '');
    const reassigned = ev.reason === 'address_reassigned' || key === 'ip_reassigned';
    const title = reassigned ? 'IP réattribuée' : types[key] || 'Observation';
    const device = byId(ev.deviceId);
    const tag = detail || !device ? 'div' : 'button';
    const info = [ev.previousIp, ev.ip].filter(Boolean).join(' → ');
    return `<${tag} class="event ng-row" ${tag === 'button' ? 'data-id="' + idOf(device._id) + '"' : ''}>
      <i class="fa-solid fa-clock-rotate-left"></i><span><strong>${esc(title)}${detail || !device ? '' : ' · ' + esc(name(device))}</strong>
      <small>${esc([info,ev.scanSource].filter(Boolean).join(' · ') || 'Source inconnue')}</small></span><small>${time(ev.at)}</small></${tag}>`;
  }
  async function timeline(target, path, valid, detail = false) {
    target.innerHTML = '<p class="empty">Lecture de l’historique…</p>';
    async function more(cursor = '') {
      const prev = target.querySelector('button.next');
      if (prev) prev.disabled = true;
      try {
        const page = await read(data + path + (cursor ? '&before=' + encodeURIComponent(cursor) : ''));
        if (!valid()) return;
        if (!cursor) target.replaceChildren();
        prev?.remove();
        target.querySelector('.retry')?.remove();
        const list = page.events.map(ev => item(ev, detail)).join('');
        target.insertAdjacentHTML('beforeend', list || '<p class="empty">Aucun événement enregistré sur cette période.</p>');
        if (page.next) {
          const btn = document.createElement('button');
          btn.className = 'ng-btn next'; btn.textContent = 'Événements précédents';
          btn.onclick = () => more(page.next); target.append(btn);
        }
      } catch {
        if (!valid()) return;
        if (!cursor) target.replaceChildren();
        if (prev) prev.disabled = false;
        target.querySelector('.retry')?.remove();
        target.insertAdjacentHTML('beforeend', '<p class="empty retry">Historique indisponible. Réessayez plus tard.</p>');
      }
    }
    await more();
  }
  function incidents() {
    const conflicts = devices.filter(d => d.identityConflict);
    const items = (alerts?.alerts || []).map(a => {
      const d = a.mac && devices.find(row => row.mac?.toLowerCase() === a.mac.toLowerCase());
      const label = a.type === 'network-new-device' ? 'Appareil à identifier' : 'Collector indisponible';
      return `<div class="event"><i class="fa-solid fa-triangle-exclamation"></i><span>${label} · ${esc(d ? name(d) : a.scanner || a.mac)}
        <small>${a.status === 'acknowledged' ? 'Acquittée' : 'Ouverte'}</small></span><small>${time(a.at)}</small></div>`;
    });
    for (const d of conflicts) items.push(`<button class="event ng-row" data-id="${idOf(d._id)}"><i class="fa-solid fa-link-slash"></i><strong>Identité en conflit · ${esc(name(d))}</strong><small>${time(d.lastSeen)}</small></button>`);
    el('results').innerHTML = (!alerts ? '<p class="empty">Lecture des alertes indisponible.</p>' : '') +
      items.join('') + (alerts?.truncated ? '<p class="empty">50 alertes affichées, liste partielle.</p>' : '') +
      (alerts && !items.length ? '<p class="empty">Aucune alerte réseau ouverte ni identité en conflit.</p>' : '');
  }
  function show(next) {
    tab = next;
    const v = ++generation;
    for (const btn of el('tabs').children) btn.setAttribute('aria-pressed', String(btn.dataset.tab === tab));
    el('searchbox').hidden = tab !== 'devices';
    el('period').hidden = tab !== 'activity';
    if (tab === 'devices') inventory();
    if (tab === 'alerts') incidents();
    if (tab === 'activity') {
      const since = el('period').value === 'all' ? 0 : Date.now() - Number(el('period').value) * 86400000;
      timeline(el('results'), 'changes?limit=20&since=' + since, () => v === generation);
    }
  }
  function openDevice(id) {
    const d = byId(id);
    if (!d || !idOf(id)) return;
    const fields = [['IP',d.ip],['MAC',d.mac],['Fabricant',d.vendor],['Collector',d.scanSource],
      ['Première vue',time(d.firstSeen)],['Dernière vue',time(d.lastSeen)]];
    const v = ++detailVersion;
    el('detail').innerHTML = `<div class="ng-flex"><h2>${esc(name(d))}</h2><button class="ng-icon" id="close" aria-label="Fermer">✕</button></div>
      ${pill(state(d))}${d.identityConflict ? '<p class="warning">Identité en conflit. Confirmez la fiche avant toute conclusion.</p>' : ''}
      <dl>${fields.map(([k,val]) => '<dt>' + k + '</dt><dd>' + esc(val || '—') + '</dd>').join('')}</dl>
      <button class="ng-btn primary" id="ask-device">Interroger le spécialiste sur cet appareil</button>
      <h3>Observations</h3>${(d.sightings || []).map(s => '<p>' + esc(s.source) + ' · ' + esc(s.ip) + ' · ' + time(s.lastSeen) + '</p>').join('') || '<small>Pas de détail par source.</small>'}
      <h3>Historique</h3><div id="events"></div>`;
    el('close').onclick = () => el('sheet').close();
    el('ask-device').onclick = () => {
      el('sheet').close();
      document.dispatchEvent(new CustomEvent('ng-device', { detail: { id, name: name(d) } }));
    };
    el('sheet').showModal();
    timeline(el('events'), 'devices/' + id + '/history?limit=10', () => v === detailVersion, true);
  }
  async function load() {
    el('refresh').disabled = true;
    try {
      const [inventory, registry, feed] = await Promise.all([read(data + 'devices'), read(data + 'agents'),
        read('/api/network-genius/alerts').catch(() => null)]);
      if (!Array.isArray(inventory.devices) || !Array.isArray(registry.scanners)) throw Error('Invalid inventory');
      devices = inventory.devices; sources = registry.scanners; coverage = registry.coverage; alerts = feed;
      el('failure').hidden = true;
      overview(); show(tab);
    } catch {
      el('failure').hidden = false;
      el('failure').textContent = 'Données réseau indisponibles. Les observations précédentes peuvent être périmées.';
      el('freshness').textContent = 'Actualisation impossible';
    } finally { el('refresh').disabled = false; }
  }
  el('refresh').onclick = load;
  // Let people finish reading a page of history, typing or using the map.
  setInterval(() => {
    if (document.hidden || el('refresh').disabled || el('sheet').open || tab !== 'devices' ||
        el('collectors').open || el('map').matches(':hover, :focus-within') ||
        el('inventory').matches(':focus-within')) return;
    load();
  }, 60000);
  el('period').onchange = () => show(tab);
  el('search').oninput = () => { pageSize = 25; inventory(); };
  el('inventory').addEventListener('click', e => {
    if (e.target.id === 'more') { pageSize += 25; inventory(); }
    const btn = e.target.closest('[data-tab]');
    if (btn) show(btn.dataset.tab);
  });
  el('legend').onclick = e => {
    const btn = e.target.closest('[data-filter]');
    if (!btn) return;
    filter = btn.dataset.filter; pageSize = 25;
    legend(); show('devices');
  };
  el('sources').onclick = e => {
    if (!e.target.dataset.source) return;
    sourceId = sources[Number(e.target.dataset.source)].scannerId;
    el('collectors').open = false; plot();
  };
  document.querySelector('.ng-page').addEventListener('click', e => {
    const id = e.target.closest('[data-id]')?.dataset.id;
    if (id) openDevice(id);
  });
  load();
})();
