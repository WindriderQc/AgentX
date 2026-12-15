(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  if (!$('operationsApp')) return;
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[char]));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const when = value => value ? new Intl.DateTimeFormat('fr-CA', {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: timezone}).format(new Date(value)) : 'Non communiqué';
  const kinds = {command: ['fa-terminal', 'Commande'], agent: ['fa-user-gear', 'Agent'], 'native-core': ['fa-gears', 'Fonction native'], backup: ['fa-box-archive', 'Sauvegarde'], archive: ['fa-clock-rotate-left', 'Archive'], 'apt-patch-observation': ['fa-list-check', 'Relevé des correctifs'], 'apt-maintenance-plan': ['fa-list-check', 'Simulation des correctifs']};
  const states = {completed: ['good', 'Réussie'], failed: ['error', 'En erreur'], running: ['live', 'En cours'], unknown: ['warning', 'À vérifier'], attention: ['error', 'À surveiller'], paused: ['neutral', 'En pause'], archived: ['neutral', 'Archivée'], never: ['neutral', 'À valider'], skipped: ['neutral', 'Ignorée'], cancelled: ['neutral', 'Annulée']};
  let snapshot = null;
  const expanded = new Set();
  let compact = true;
  try {compact = localStorage.getItem('agentx.automations.density') !== 'detailed';} catch {}
  const badge = state => {const [tone, label] = states[state] || states.unknown; return `<span class="oj-badge oj-badge-${tone}">${label}</span>`;};
  function cadence(job) {
    const schedule = job.schedule || {};
    if (schedule.type === 'once') return `Une fois · ${when(schedule.at)}`;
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
  function card(job) {
    const [icon, kind] = kinds[job.kind] || kinds.agent;
    const last = job.lastRun;
    const simulation = last?.state === 'completed' && last.metrics?.simulationOnly === true
      ? `Simulation : ${last.metrics.selectedPackages} paquet(s) proposé(s), ${last.metrics.excludedPackages} hors périmètre. Aucun paquet installé.${last.metrics.indexesFresh ? '' : ' Fraîcheur des index à confirmer.'}` : null;
    const available = snapshot?.sources.find(source => source.id === job.owner)?.available;
    const ownerAction = job.archived ? '<span class="oj-subtle">Référence conservée · aucun départ</span>' : available
      ? `<a class="oj-button oj-button-quiet" href="${esc(job.controlUrl)}${job.agentId && job.owner === 'openclaw' ? `?agent=${encodeURIComponent(job.agentId)}` : ''}" ${job.owner === 'openclaw' ? 'target="_blank" rel="noopener noreferrer"' : ''}>Gérer dans ${esc(job.ownerLabel)} <i class="fas fa-arrow-up-right-from-square" aria-hidden="true"></i></a>`
      : '<span class="oj-badge oj-badge-warning">Propriétaire indisponible</span>';
    return `<article class="oj-job oj-native-job" data-job-id="${esc(job.id)}" style="--job-color:${job.owner === 'core' ? '#ffd180' : '#baa3ff'}">
      <div class="oj-job-top"><div class="oj-job-identity"><div class="oj-job-icon"><i class="fas ${icon}" aria-hidden="true"></i></div><div><h3>${esc(job.name)}</h3><span class="oj-kind">${esc(job.ownerLabel)} · ${kind}</span></div></div>${badge(job.state)}</div>
      <p class="oj-job-description">${esc(job.description || (job.kind === 'native-core' ? 'Traitement interne du runtime OpenClaw.' : 'Planification et exécution conservées dans le runtime natif.'))}</p>
      <div class="oj-route"><span class="oj-route-node"><i class="fas fa-gears" aria-hidden="true"></i>${esc(job.ownerLabel)}</span>${job.agentId ? `<i class="fas fa-arrow-right oj-route-arrow" aria-hidden="true"></i><span class="oj-route-node">${esc(job.agentId)}</span>` : ''}</div>
      <div class="oj-job-details"><div><span class="oj-detail-label">DÉCLENCHEMENT</span><strong class="oj-detail-value">${esc(job.archived ? 'Ancienne projection' : cadence(job))}</strong><span class="oj-detail-caption">${esc(job.schedule.timezone || 'Fuseau natif non communiqué')}</span></div><div><span class="oj-detail-label">PROCHAIN DÉPART</span><strong class="oj-detail-value">${esc(job.archived ? 'Aucun' : job.enabled ? when(job.nextRunAt) : 'Départs automatiques en pause')}</strong><span class="oj-detail-caption">${esc(last ? `Dernier départ : ${when(last.startedAt)}` : 'Aucun reçu communiqué')}</span></div></div>
      <p class="oj-result${last?.state === 'failed' ? ' oj-result-error' : ''}"><i class="fas ${last?.state === 'failed' ? 'fa-circle-exclamation' : 'fa-clock-rotate-left'}" aria-hidden="true"></i><span>${esc(simulation || (last ? `${states[last.state]?.[1] || 'Résultat à vérifier'} · détails et historique dans ${job.ownerLabel}` : job.archived ? 'Historique conservé dans la projection.' : 'Première exécution à valider.'))}</span></p>
      <div class="oj-job-actions">${ownerAction}</div></article>`;
  }
  function update(value, query = '') {
    snapshot = value;
    if (!snapshot) return;
    $('automationSources').innerHTML = snapshot.sources.map(source => {
      const jobs = snapshot.jobs.filter(job => job.owner === source.id && !job.archived);
      return `<button class="oj-source-pill" data-source-owner="${esc(source.id)}" title="${esc(source.observedAt ? `Relevé ${when(source.observedAt)}` : 'Aucun relevé disponible')}"><span class="oj-source-dot ${source.available ? 'online' : 'offline'}"></span><strong>${esc(source.label)}</strong><span>${jobs.filter(job => job.enabled).length} actifs / ${jobs.length}</span>${source.available ? '' : `<small>${source.stale ? 'Ancien relevé' : 'Indisponible'}</small>`}</button>`;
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
    if (button) {$('jobsOwner').value = button.dataset.sourceOwner; $('jobsOwner').dispatchEvent(new Event('change')); $('jobsTab').click();}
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
  window.AutomationsHub = {card, update, decorate};
})();
