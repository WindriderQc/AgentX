(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  if (!$('operationsApp')) return;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
  const date = new Intl.DateTimeFormat('fr-CA', {year: 'numeric', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
  const seconds = new Intl.NumberFormat('fr-CA');
  const when = value => value && Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) : 'Non communiqué';
  const time = value => value && Number.isFinite(Date.parse(value)) ? `<time datetime="${esc(value)}">${esc(when(value))}</time>` : 'Non communiqué';
  const results = {success: 'Succès', failure: 'Échec', missed: 'Passage manqué', fenced: 'Bloqué, à réconcilier', unknown: 'Résultat inconnu'};
  const kinds = {declaration: ['fa-server', 'Horaire externe'], backup: ['fa-box-archive', 'Sauvegarde'], archive: ['fa-clock-rotate-left', 'Archive']};
  const states = {completed: ['good', 'Réussie'], failed: ['error', 'En erreur'], running: ['live', 'En cours'], unknown: ['warning', 'À vérifier'], attention: ['error', 'À surveiller'], paused: ['neutral', 'En pause'], archived: ['neutral', 'Archivée'], never: ['neutral', 'À valider'], declared: ['neutral', 'Déclarée']};
  let connected = false;
  let snapshot = null;
  const expanded = new Set();
  let compact = true;
  try {compact = localStorage.getItem('agentx.automations.density') !== 'detailed';} catch {}
  const badge = state => {const [tone, label] = states[state] || states.unknown; return `<span class="oj-badge oj-badge-${tone}">${label}</span>`;};
  function cadence(job) {
    const schedule = job.schedule || {};
    if (job.declared) return job.cadence;
    if (schedule.type === 'daily') return `Chaque jour à ${schedule.at}`;
    if (schedule.type === 'weekly') return `Chaque ${['lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'][schedule.weekday]} à ${schedule.at}`;
    if (schedule.type === 'interval') return schedule.minutes < 60 ? `Toutes les ${schedule.minutes} minutes` : `Toutes les ${schedule.minutes / 60} heures`;
    const parts = (schedule.cron || '').split(' ');
    if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1]) && parts[2] === '*' && parts[3] === '*') {
      const time = `${parts[1].padStart(2, '0')}:${parts[0].padStart(2, '0')}`;
      if (parts[4] === '*') return `Chaque jour à ${time}`;
      if (parts[4] === '1-5') return `En semaine à ${time}`;
      const days = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi', 'dimanche'];
      if (days[parts[4]]) return `Chaque ${days[parts[4]]} à ${time}`;
    }
    return schedule.cron ? `Cron · ${schedule.cron}` : 'Horaire natif';
  }
  const sourceOf = job => snapshot.sources.find(source => source.id === job.owner);
  function stale(job) {
    const source = sourceOf(job);
    return !connected || job.stale || !source?.available || source.stale;
  }
  function details(job, trigger, note) {
    const scope = job.scope === 'host' ? `Hôte · ${job.hostId || 'non identifié'}` : 'Flotte';
    const interval = job.cadenceSeconds == null ? 'Cadence inconnue' : `${seconds.format(job.cadenceSeconds)} s`;
    const next = job.enabled ? time(job.nextRunAt) : 'Départs automatiques en pause';
    const observation = job.observed && !stale(job) ? 'Observé' : 'Non observé';
    const sourceAt = job.observedAt;
    const stamp = stale(job) ? 'Relevé périmé' : 'Relevé';
    return `<div class="oj-job-details">
      <div><span class="oj-detail-label">DÉCLENCHEMENT</span><strong class="oj-detail-value">${esc(trigger)}</strong><span class="oj-detail-caption">${esc([interval, note].filter(Boolean).join(' · '))}</span></div>
      <div><span class="oj-detail-label">PORTÉE</span><strong class="oj-detail-value">${esc(scope)}</strong><span class="oj-detail-caption">${stamp} · ${time(sourceAt)}</span></div>
      <div><span class="oj-detail-label">DERNIER DÉPART</span><strong class="oj-detail-value">${time(job.lastRun?.startedAt)}</strong><span class="oj-detail-caption">${esc(results[job.lastRun?.result] || results.unknown)} · ${observation}</span></div>
      <div><span class="oj-detail-label">${job.gateType ? 'PROCHAINE VÉRIFICATION' : 'PROCHAIN DÉPART'}</span><strong class="oj-detail-value">${next}</strong></div>
    </div>`;
  }
  function card(job) {
    const [icon, kind] = kinds[job.kind] || kinds.declaration;
    const description = job.declared ? `Planification et exécution sous la responsabilité de ${job.hostLabel}.` : job.description;
    const ownerAction = job.archived ? 'Référence conservée · aucun départ' : job.declared ? 'Horaire externe · lecture seule'
      : stale(job) || job.owner !== 'core' ? 'Propriétaire indisponible' : '<a class="oj-button oj-button-quiet" href="/backup">Gérer dans Core <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i></a>';
    return `<article class="oj-job oj-native-job${!job.archived && stale(job) ? ' oj-job-stale' : ''}" data-job-id="${esc(job.id)}" style="--job-color:${job.owner === 'core' ? '#ffd180' : '#baa3ff'}">
      <div class="oj-job-top"><div class="oj-job-identity"><div class="oj-job-icon"><i class="fas ${icon}" aria-hidden="true"></i></div><div><h3>${esc(job.name)}</h3><span class="oj-kind">${esc(job.ownerLabel)} · ${kind}</span></div></div>${badge(job.declared ? 'declared' : job.state)}</div>
      <p class="oj-job-description">${esc(description)}</p>
      ${job.archived ? '' : details(job, cadence(job), job.schedule?.timezone)}
      <div class="oj-job-actions oj-subtle">${ownerAction}</div></article>`;
  }
  function update(value, online) {
    connected = online;
    snapshot = value;
    if (!snapshot) return;
    $('automationSources').innerHTML = snapshot.sources.map(source => {
      const jobs = snapshot.jobs.filter(job => job.owner === source.id);
      const active = jobs.filter(job => job.enabled).length;
      const fresh = connected && source.available && !source.stale;
      return `<button class="oj-source-pill" data-source-owner="${esc(source.id)}" title="${esc(source.observedAt ? `Relevé ${when(source.observedAt)}` : 'Aucun relevé disponible')}"><span class="oj-source-dot ${fresh ? 'online' : 'offline'}"></span><strong>${esc(source.label)}</strong><span>${active} ${active === 1 ? 'actif' : 'actifs'} / ${jobs.length}</span>${fresh ? '' : `<small>${source.stale || !connected ? 'Ancien relevé' : 'Indisponible'}</small>`}</button>`;
    }).join('');
  }
  function decorate() {
    $('operationsJobs').classList.toggle('oj-jobs-compact', compact);
    $('densityCompact').setAttribute('aria-pressed', String(compact));
    $('densityDetailed').setAttribute('aria-pressed', String(!compact));
    $('operationsJobs').querySelectorAll('.oj-job').forEach((card, index) => {
      const id = card.dataset.jobId;
      if (!card.querySelector('.oj-job-expanded')) {
        const details = document.createElement('div'); details.className = 'oj-job-expanded'; details.id = `automation-details-${index}`;
        card.querySelectorAll('.oj-job-description,.oj-route,.oj-result').forEach(element => details.append(element));
        card.insertBefore(details, card.querySelector('.oj-job-actions'));
        const button = document.createElement('button'); button.type = 'button'; button.className = 'oj-button oj-button-quiet oj-expand-button';
        button.dataset.jobExpand = id; button.setAttribute('aria-controls', details.id);
        button.setAttribute('aria-label', `Afficher les détails de ${card.querySelector('h3').textContent}`);
        button.innerHTML = '<i class="fas fa-chevron-down" aria-hidden="true"></i>';
        card.querySelector('.oj-job-actions').append(button);
      }
      card.classList.toggle('oj-job-is-expanded', expanded.has(id));
      card.querySelector('[data-job-expand]').setAttribute('aria-expanded', String(!compact || expanded.has(id)));
    });
  }
  $('automationSources').addEventListener('click', event => {
    const button = event.target.closest('[data-source-owner]');
    if (!button) return;
    if ($('jobsFilter').value === 'archived') {
      $('jobsFilter').value = 'all';
      $('jobsFilter').dispatchEvent(new Event('change'));
    }
    $('jobsOwner').value = button.dataset.sourceOwner;
    $('jobsOwner').dispatchEvent(new Event('change'));
    $('jobsTab').click();
  });
  $('operationsJobs').addEventListener('click', event => {
    const button = event.target.closest('[data-job-expand]');
    if (!button) return;
    const id = button.dataset.jobExpand;
    if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
    decorate();
  });
  for (const [id, value] of [['densityCompact', true], ['densityDetailed', false]]) $(id).addEventListener('click', () => {
    compact = value; try {localStorage.setItem('agentx.automations.density', compact ? 'compact' : 'detailed');} catch {} decorate();
  });
  window.AutomationsHub = {card, details, stale, update, decorate};
})();
