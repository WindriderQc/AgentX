/** Core heavy-work requests and explicit legacy migration. */
let heavyQueuePage = 0;
let heavyQueueData = null;
let heavyQueueView = 'active';
const HEAVY_QUEUE_API = '/api/cluster/schedule/work-queue';

// A registered execution is not automatically proof of current activity.
const HEAVY_RUNTIME_API = '/api/nerve-center/runtime-coordination/active';
let heavyQueueRuntime = null;
let heavyQueueNativeReports = [];
let heavyQueueReadVersion = 0;

function registeredHeavyExecutions(queue) {
  return (queue.jobs || []).filter(job => job.state === 'running' && job.presentation?.phase === 'running');
}

function matchHeavyRuntime(job, runtime, now) {
  const operationId = job.operation?.id;
  if (!operationId || !Array.isArray(runtime?.workloads)) return null;
  const match = runtime.workloads.filter(row => {
    const seen = Date.parse(row.heartbeatAt || row.acquiredAt);
    return (row.workloadId === operationId || row.batchId === operationId)
      && row.recoveryRequired !== true && !row.cancellation
      && Date.parse(row.expiresAt) > now && seen <= now && now - seen <= 120000;
  });
  return match.length === 1 ? match[0] : null;
}


function nativeQueueReportCandidates(queue) {
  return (queue.jobs || []).filter(job => ['dispatching', 'running'].includes(job.state)
    && ['operator', 'pipeline-report'].includes(job.executor?.mode) && job.source?.type === 'coding'
    && /^\d{4}$/.test(job.source?.taskId || '') && job.dispatchId).slice(0, 4);
}

async function readNativeQueueReport(job, now = Date.now()) {
  const taskId = job.source.taskId;
  const detail = await fetchJSON('/api/pipeline/tasks/' + taskId);
  const task = detail?.task || detail;
  if (task?.pipelineId !== taskId || task?.status !== 'in_progress' || task?.codingResult?.profile !== 'report') return null;
  const matches = (task.codingReportAuthority?.bindings || []).filter(value => value.queueRequestId === job.id
    && value.dispatchId === job.dispatchId && /^[a-f0-9-]{36}$/.test(value.requestId || ''));
  if (matches.length !== 1) return null;
  const requestId = matches[0].requestId;
  const result = await fetchJSON('/api/runtime-bridges/coding-dispatch/status?requestId=' + encodeURIComponent(requestId));
  const run = result?.run;
  const heartbeatAt = Date.parse(run?.progress?.heartbeatAt);
  const observed = Date.parse(result?.observedAt);
  if (run?.requestId !== requestId || run?.pipelineId !== taskId || run?.phase !== 'running'
    || run?.progress?.phase !== 'running' || !Number.isFinite(heartbeatAt) || heartbeatAt > now + 5000
    || now - heartbeatAt > 120000 || !Number.isFinite(observed) || observed > now + 5000 || now - observed > 120000) return null;
  return { jobId: job.id, startedAt: run.progress.startedAt, executorLabel: run.executorLabel };
}

function renderCurrentHeavyWork(queue, runtime, nativeReports, now = Date.now()) {
  const counts = queue.summary?.counts;
  const verified = new Map(nativeReports.map(row => [row.jobId, row]));
  const registered = registeredHeavyExecutions(queue);
  const rows = [...registered, ...nativeQueueReportCandidates(queue).filter(job => job.state === 'dispatching' && verified.has(job.id))];
  const observed = Date.parse(queue.summary?.observedAt || queue.observedAt);
  const freshQueue = Number.isFinite(observed) && observed <= now && now - observed <= 120000;
  const declared = counts?.running;
  const validCount = Number.isInteger(declared) && declared >= 0;
  const rowHtml = rows.slice(0, 5).map(job => {
    const native = freshQueue ? verified.get(job.id) : null;
    const confirmed = native ? { hosts: native.executorLabel ? [native.executorLabel] : job.hosts }
      : freshQueue ? matchHeavyRuntime(job, runtime, now) : null;
    const hosts = confirmed && Array.isArray(confirmed.hosts) && confirmed.hosts.length ? confirmed.hosts : job.hosts || [];
    const startedAt = native?.startedAt || job.startedAt;
    const nativeStart = Date.parse(startedAt);
    const admission = Date.parse(confirmed?.acquiredAt);
    const dispatch = Date.parse(job.dispatchedAt);
    const timing = Number.isFinite(nativeStart) ? 'Début enregistré : ' + formatEvidenceTime(startedAt)
      : Number.isFinite(admission) ? 'Ressources prises : ' + formatEvidenceTime(confirmed.acquiredAt)
      : Number.isFinite(dispatch) ? 'Départ demandé : ' + formatEvidenceTime(job.dispatchedAt)
      : 'Heure de démarrage non confirmée';
    const status = confirmed ? 'Activité confirmée' : 'Exécution enregistrée, activité non confirmée';
    return '<li class="cs-next-item"><div><div class="cs-next-name">' + esc(job.title) + '</div>'
      + '<div class="cs-next-meta"><span>' + esc((confirmed ? 'Hôtes actifs : ' : 'Hôtes prévus : ') + (queueHostLabels(hosts) || 'non précisés')) + '</span>'
      + '<span>' + esc(timing) + '</span></div><div class="cs-queue-note">' + esc(status) + '</div></div></li>';
  }).join('');
  const hints = [];
  if (!freshQueue || !validCount) hints.push('État courant non vérifié.');
  else if (!declared && !rows.length) hints.push('Aucun travail lourd en cours confirmé.');
  else if (registered.some(job => !verified.has(job.id)) && !Array.isArray(runtime?.workloads)) hints.push('Activité en direct indisponible; les traces d’exécution restent visibles.');
  if (validCount && declared > registered.length) hints.push('Détails incomplets : ' + registered.length + ' sur ' + declared + ' exécutions.');
  else if (rows.length > 5) hints.push((rows.length - 5) + ' autres exécutions dans la liste À traiter.');
  const pendingStarts = counts?.dispatching - (freshQueue ? rows.length - registered.length : 0);
  if (Number.isInteger(pendingStarts) && pendingStarts > 0) hints.push(pendingStarts + (pendingStarts === 1 ? ' départ' : ' départs') + ' en attente de confirmation.');
  return '<section class="cs-heavy-current" aria-label="En cours maintenant">'
    + '<div class="cs-queue-group">En cours maintenant</div>'
    + (rowHtml ? '<ul class="cs-next-list">' + rowHtml + '</ul>' : '')
    + hints.map(hint => '<p class="cs-queue-note">' + esc(hint) + '</p>').join('') + '</section>';
}

async function loadHeavyQueue() {
  const container = document.getElementById('heavyQueueList');
  if (!container) return;
  const version = ++heavyQueueReadVersion;
  try {
    const queue = await fetchJSON(HEAVY_QUEUE_API);
    const official = queue?.authority === 'core.heavy-work-queue';
    const [runtime, reports] = await Promise.all([
      official && registeredHeavyExecutions(queue).length ? fetchJSON(HEAVY_RUNTIME_API).catch(() => null) : null,
      official ? Promise.all(nativeQueueReportCandidates(queue).map(job => readNativeQueueReport(job).catch(() => null))) : []
    ]);
    if (version !== heavyQueueReadVersion) return;
    heavyQueueData = queue;
    heavyQueueRuntime = runtime;
    heavyQueueNativeReports = reports.filter(Boolean);
    renderHeavyQueue(container, queue);
  } catch (error) {
    if (version !== heavyQueueReadVersion) return;
    container.innerHTML = `<div class="cs-empty">File de travaux lourds indisponible : ${esc(error.message)}</div>`;
  }
}

function renderHeavyQueue(container, queue) {
  if (queue.authority === 'core.heavy-work-queue') return renderCoreHeavyQueue(container, queue);
  if (!queue.available) {
    container.innerHTML = '<div class="cs-empty" title="Mount the instance QUEUE.md into Core to show it here.">No heavy-job queue configured.</div>';
    return;
  }
  const running = queue.running || [];
  const waiting = queue.waiting || [];
  let html = `<div class="cs-queue-note">Legacy planning list · updated ${esc(formatEvidenceTime(queue.modifiedAt))}. Migration preserves this snapshot in Core; QUEUE.md becomes an archive.</div>`;
  if (queue.migrationRequired) html += '<button type="button" class="cs-queue-button" data-queue-action="migrate">Migrate this snapshot to Core</button>';
  const group = (title, rows) => {
    html += `<div class="cs-queue-group">${title} <span>${rows.length}</span></div>`;
    html += rows.slice(0, 6).map(item => `
      <div class="cs-next-item cs-queue-item">
        <div>
          <div class="cs-next-name">${esc(item.job)}</div>
          <div class="cs-next-meta">
            <span class="cs-source-chip cadence">P${Number(item.priority)}</span>
            <span>${esc(item.hosts)}</span>
            ${item.estimated ? `<span>${esc(item.estimated)}</span>` : ''}
            ${item.timing ? `<span>${esc(item.timing)}</span>` : ''}
          </div>
        </div>
      </div>`).join('');
    if (rows.length > 6) html += `<div class="cs-queue-note">${rows.length - 6} more ${title.toLowerCase()} jobs not shown</div>`;
  };
  group('Running', running);
  group('Waiting', waiting);
  if (!running.length && !waiting.length) html += '<div class="cs-empty">No heavy jobs running or waiting.</div>';
  container.innerHTML = html;
}

function renderCoreHeavyQueue(container, queue) {
  const terminal = new Set(['completed', 'failed', 'cancelled']);
  const all = queue.jobs || [];
  const pending = all.filter(job => !terminal.has(job.state));
  const finished = all.filter(job => terminal.has(job.state));
  const rank = job => job.state === 'uncertain' ? 0 : ['running', 'dispatching'].includes(job.state) ? 1
    : job.state === 'reserved' && Date.parse(job.reservation?.end) > Date.now() ? 2 : job.state === 'requested' ? 3 : 4;
  const jobs = heavyQueueView === 'finished'
    ? finished.sort((a, b) => String(b.finishedAt || b.updatedAt || b.createdAt).localeCompare(String(a.finishedAt || a.updatedAt || a.createdAt)))
    : pending.sort((a, b) => rank(a) - rank(b) || a.priority - b.priority || String(a.reservation?.start || a.createdAt).localeCompare(String(b.reservation?.start || b.createdAt)));
  const size = 10;
  heavyQueuePage = Math.min(heavyQueuePage, Math.max(0, Math.ceil(jobs.length / size) - 1));
  if (typeof setRailCount === 'function') setRailCount('queue', pending.length);
  let html = renderCurrentHeavyWork(queue, heavyQueueRuntime, heavyQueueNativeReports) + `<div class="cs-queue-head">
    <div class="cs-queue-actions cs-queue-segment" role="group" aria-label="Demandes de travaux lourds">
    <button type="button" class="cs-queue-button" data-queue-action="active" aria-pressed="${heavyQueueView === 'active'}">À traiter · ${pending.length}</button>
    <button type="button" class="cs-queue-button" data-queue-action="finished" aria-pressed="${heavyQueueView === 'finished'}">Terminées · ${finished.length}</button></div>
    <a class="cs-queue-export" href="${HEAVY_QUEUE_API}/export" title="${Number(queue.archivedCount || 0)} archivées">Exporter</a></div>`;
  html += '<div class="cs-queue-note">Demandes de Nestor et des sessions de code. Créneaux estimés ; Core vérifie la disponibilité au lancement.</div>';
  if (queue.observedAt) html += `<div class="cs-queue-note">Lecture : ${esc(formatEvidenceTime(queue.observedAt))}. Le lancement revérifie les conditions.</div>`;
  if (queue.summary) {
    const counts = queue.summary.counts;
    html += `<div class="cs-next-meta cs-queue-summary" aria-label="Suite des demandes">
      <span>En file automatique · ${Number(counts.automatic_queue)}</span>
      <span>En attente d’action · ${Number(counts.action_required)}</span>
      <span>Acheminement · ${Number(counts.dispatching)}</span>
      <span>Exécution enregistrée · ${Number(counts.running)}</span>
      <span>À vérifier · ${Number(counts.uncertain) + Number(counts.unknown)}</span></div>`;
    html += `<div class="cs-queue-note">${Number(queue.summary.reservations.total)} créneau(x) réservé(s), comptés séparément du mode de démarrage.</div>`;
  }
  html += jobs.slice(heavyQueuePage * size, (heavyQueuePage + 1) * size).map(job => {
    const editable = ['requested', 'reserved'].includes(job.state);
    const active = ['dispatching', 'running', 'uncertain'].includes(job.state);
    const view = job.presentation;
    const expired = editable && view?.schedule.state === 'expired';
    const overrun = active && job.reservation && Date.parse(job.reservation.end) < Date.now();
    const runnable = view?.capabilities.runNow === true;
    const state = view?.label || 'État à actualiser';
    const hosts = job.hosts.length ? queueHostLabels(job.hosts) : (job.legacyRow?.hosts || 'Hosts need review');
    return `<article class="cs-next-item cs-queue-item" data-queue-id="${esc(job.id)}">
      <div>
        <div class="cs-queue-title-row">
          <div class="cs-next-name">${esc(job.title)}</div>
          <span class="cs-queue-state" data-state="${esc(expired ? 'expired' : job.state)}">${esc(state)}</span>
        </div>
        <div class="cs-next-meta"><span class="cs-source-chip cadence">P${Number(job.priority)}</span><span>${esc(job.kind)}</span><span aria-hidden="true">·</span><span title="${esc(job.hosts.join(', '))}"><i class="fas fa-server" aria-hidden="true"></i> ${esc(hosts)}</span></div>
        ${job.reservation ? `<div class="cs-next-meta cs-queue-time" title="${esc(formatEvidenceTime(job.reservation.start))} → ${esc(formatEvidenceTime(job.reservation.end))}"><i class="far fa-clock" aria-hidden="true"></i> ${esc(queueWindowText(job.reservation.start, job.reservation.end))} (estimated)${job.reservation.when === 'asap' ? ' · as soon as possible' : job.reservation.when === 'tonight' ? ' · tonight' : ''}</div>` : ''}
        ${view ? `<div class="cs-queue-start${view.phase === 'automatic_queue' ? ' is-auto' : ''}">
          <span>${esc(view.nextAction.detail)}</span> <span class="cs-queue-note">Responsable : ${esc({ core: 'Core (automatique)', operator: 'opérateur', native_executor: 'exécuteur actuel', none: 'aucune action requise' }[view.nextAction.actor] || view.nextAction.actor)}</span></div>`
          : '<div class="cs-queue-note">Actualisez les données Core pour connaître la prochaine action.</div>'}
        ${expired && editable ? '<div class="cs-queue-note cs-queue-warn">window expired · revoir la fenêtre autorisée</div>' : ''}
        ${overrun ? '<div class="cs-queue-note cs-queue-warn">Past estimated end; waiting for an executor and release receipt.</div>' : ''}
        <details class="cs-queue-more"><summary>Détails</summary>
          <div class="cs-next-meta">État enregistré : ${esc(job.state)} · Démarrage : ${esc(view?.startMode || 'unknown')}</div>
          ${job.reason ? `<p class="cs-queue-reason">${esc(job.reason)}</p>` : ''}
          <div class="cs-next-meta">Source : ${esc(job.source.type)} ${esc(job.source.ref || '')} ${esc(job.source.taskId || '')}</div>
          ${job.source.issueUrl ? `<a href="${esc(job.source.issueUrl)}" target="_blank" rel="noopener">GitHub issue</a>` : ''}
          ${job.dispatchedAt ? `<div class="cs-next-meta">Dispatch recorded ${esc(formatEvidenceTime(job.dispatchedAt))}${job.finishedAt ? ` · settled ${esc(formatEvidenceTime(job.finishedAt))}` : ''}</div>` : ''}
          ${job.releaseReceipt ? `<div class="cs-next-meta">Receipt: ${esc(job.releaseReceipt.authority)}</div>` : ''}
          ${job.operation ? `<div class="cs-next-meta">Operation ${esc(job.operation.id)}</div>` : ''}
          <div class="cs-next-meta">Hôtes : ${esc(job.hosts.join(', ') || '—')}</div>
          <details><summary>Request and receipts</summary><pre class="cs-queue-receipt">${esc(JSON.stringify(job, null, 2))}</pre></details>
        </details>
        <div class="cs-queue-actions">
          ${runnable ? '<button type="button" class="cs-queue-button cs-queue-button--primary" data-queue-action="run">Run now</button>' : ''}
          ${editable && job.hosts.length ? `<button type="button" class="cs-queue-button" data-queue-action="reserve">${job.state === 'reserved' ? 'Change slot' : 'Plan a slot'}</button>` : ''}
          ${editable ? '<button type="button" class="cs-queue-button cs-queue-button--quiet" data-queue-action="cancel">Cancel request</button>' : ''}
          ${active ? '<button type="button" class="cs-queue-button" data-queue-action="reconcile">Check executor result</button>' : ''}
        </div>
      </div>
    </article>`;
  }).join('');
  if (!jobs.length) html += `<div class="cs-empty">${heavyQueueView === 'finished' ? 'Aucune demande terminée dans la file courante.' : 'Aucun travail lourd à traiter.'}</div>`;
  if (jobs.length > size) html += `<div class="cs-queue-actions">
    <button type="button" class="cs-queue-button" data-queue-action="previous" ${heavyQueuePage === 0 ? 'disabled' : ''}>Previous</button>
    <span>${heavyQueuePage * size + 1}–${Math.min((heavyQueuePage + 1) * size, jobs.length)} / ${jobs.length}</span>
    <button type="button" class="cs-queue-button" data-queue-action="next" ${(heavyQueuePage + 1) * size >= jobs.length ? 'disabled' : ''}>Next</button></div>`;
  container.innerHTML = html;
}

// Short window for a card: "Fri 16:29 → 16:59", with the end day only when it differs.
function queueWindowText(start, end) {
  const from = new Date(start), to = new Date(end);
  if (!Number.isFinite(from.getTime()) || !Number.isFinite(to.getTime())) return `${start} → ${end}`;
  const clock = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  const day = date => date.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const sameDay = from.toDateString() === to.toDateString();
  return `${day(from)} ${from.toLocaleTimeString([], clock)} → ${sameDay ? '' : `${day(to)} `}${to.toLocaleTimeString([], clock)}`;
}

// Show host names instead of raw Ollama URLs when the page knows the host.
function queueHostLabels(hosts) {
  const known = typeof liveHostsData !== 'undefined' && Array.isArray(liveHostsData) ? liveHostsData : [];
  const labels = hosts.map(value => known.find(host => host.url === value || host.id === value)?.name
    || String(value).replace(/^https?:\/\//, ''));
  return [...new Set(labels)].join(', ');
}

async function queueWrite(suffix, body) {
  const response = await fetch(HEAVY_QUEUE_API + suffix, { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-service-caller': 'cluster-schedule-ui' }, body: JSON.stringify(body) });
  const result = await response.json();
  if (!response.ok || result.ok !== true) throw new Error(result.message || 'Queue update failed');
  return result.data;
}
function localInput(iso) {
  const date = iso ? new Date(iso) : null;
  return date && Number.isFinite(date.getTime()) ? new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
}
function slotText(slot) {
  const time = value => new Date(value).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return `${time(slot.start)} → ${time(slot.end)} (estimated)`;
}
// Ask Core which slot this choice gives, before anything is booked (#878).
async function previewQueueSlot(form) {
  const when = form.elements.when.value;
  const output = form.querySelector('[data-queue-slot]');
  form.querySelector('[data-queue-at]').hidden = when !== 'at';
  form.elements.start.required = when === 'at';
  if (when === 'at') { output.textContent = 'Core checks this time against other work when you save.'; return; }
  output.textContent = 'Finding the slot…';
  try {
    const slot = await fetchJSON(`${HEAVY_QUEUE_API}/${encodeURIComponent(form.dataset.queueId)}/place?when=${when}`);
    output.textContent = slot.fits === false
      ? (when === 'tonight' ? 'No free slot long enough tonight. Choose As soon as possible or a time.' : 'No free slot before this request\'s start limit.')
      : `Core will plan it ${slotText(slot)}.`;
  } catch (error) { output.textContent = `Slot unavailable: ${error.message}`; }
}
function openQueueReservation(job) {
  const dialog = document.getElementById('heavyQueueReservation');
  const form = dialog.querySelector('form');
  form.dataset.queueId = job.id;
  form.dataset.revision = job.revision;
  // A planned slot opens on its own choice and time, in the device's zone.
  const chosen = job.reservation?.when || (job.reservation ? 'at' : 'asap');
  form.querySelector(`input[name="when"][value="${chosen}"]`).checked = true;
  form.elements.start.value = localInput(job.reservation?.start);
  form.elements.priority.value = job.priority;
  const auto = form.querySelector('[data-queue-auto]');
  const launchable = job.presentation?.capabilities.configureAutoStart === true;
  auto.hidden = !launchable;
  form.elements.autoStart.checked = launchable && (job.reservation ? job.reservation.autoStart === true : true);
  dialog.querySelector('[data-queue-title]').textContent = job.title;
  dialog.querySelector('[data-queue-zone]').textContent = `Your device timezone: ${Intl.DateTimeFormat().resolvedOptions().timeZone}. Duration: ${job.estimatedMinutes} min (estimated).`;
  dialog.querySelector('[role="alert"]').textContent = '';
  dialog.showModal();
  previewQueueSlot(form);
}
document.querySelector('#heavyQueueReservation form')?.addEventListener('change', event => {
  if (event.target.name === 'when') previewQueueSlot(event.currentTarget);
});
document.getElementById('heavyQueueList')?.addEventListener('click', async event => {
  const button = event.target.closest('[data-queue-action]');
  if (!button) return;
  const action = button.dataset.queueAction;
  const container = document.getElementById('heavyQueueList');
  if (action === 'active' || action === 'finished') {
    heavyQueueView = action;
    heavyQueuePage = 0;
    return renderHeavyQueue(container, heavyQueueData);
  }
  if (action === 'previous' || action === 'next') {
    heavyQueuePage += action === 'next' ? 1 : -1;
    return renderHeavyQueue(container, heavyQueueData);
  }
  const id = button.closest('[data-queue-id]')?.dataset.queueId;
  const job = heavyQueueData.jobs?.find(item => item.id === id);
  if (action === 'reserve') return openQueueReservation(job);
  if (action === 'run' && !window.confirm(`Start “${job.title}” now on ${job.hosts.join(', ')}? It runs about ${job.estimatedMinutes} min.`)) return;
  button.disabled = true;
  try {
    if (action === 'migrate') await queueWrite('/migrate', { sha256: heavyQueueData.sha256 });
    else await queueWrite(`/${id}/${action}`, ['cancel', 'run'].includes(action) ? { expectedRevision: job.revision } : {});
    await Promise.all([loadHeavyQueue(), loadTimeline()]);
  } catch (error) {
    document.getElementById('heavyQueueError').textContent = error.message;
    button.disabled = false;
  }
});
document.querySelector('#heavyQueueReservation form')?.addEventListener('submit', async event => {
  event.preventDefault();
  const form = event.target;
  if (event.submitter?.value === 'cancel') return document.getElementById('heavyQueueReservation').close();
  const output = form.closest('dialog').querySelector('[role="alert"]');
  try {
    const when = form.elements.when.value;
    const body = { expectedRevision: Number(form.dataset.revision), when, priority: Number(form.elements.priority.value),
      ...(form.querySelector('[data-queue-auto]').hidden ? {} : { autoStart: form.elements.autoStart.checked === true }) };
    if (when === 'at') {
      const start = new Date(form.elements.start.value);
      if (!Number.isFinite(start.getTime())) throw new Error('Choose a valid start time');
      body.at = start.toISOString();
    }
    await queueWrite(`/${form.dataset.queueId}/place`, body);
    form.closest('dialog').close();
    await Promise.all([loadHeavyQueue(), loadTimeline()]);
  } catch (error) { output.textContent = error.message; }
});
