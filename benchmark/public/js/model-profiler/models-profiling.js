// public/js/model-profiler/models-profiling.js
/**
 * Models profiling UI — the live per-model profiling panel (progress ribbon,
 * hero/stat cards, activity log, depth-aware step driver) plus the shared
 * feedback-slot renderer. Extracted from models.js.
 *
 * `_runProfiling` and `_showFeedback` are imported by models.js (event wiring)
 * and by the per-host queue reattach path.
 */

import { escAttr } from './models-helpers.js';
import { mountContextProposal, rememberCompletionProposal } from './components/context-proposal.js';

// ─── Feedback slot renderer ───────────────────────────────────────────────────

export function _showFeedback(container, modelName, html) {
  // For profiling panels, render full-width ABOVE the grid (focal point)
  if (html.includes('mp-prof-panel')) {
    let panelWrap = container.querySelector('#mp-prof-panel-wrap');
    if (!panelWrap) {
      panelWrap = document.createElement('div');
      panelWrap.id = 'mp-prof-panel-wrap';
      panelWrap.style.cssText = 'margin:0 0 0.9rem;';
      // Prefer placing above the model grid; fall back to model controls / top of container
      const grid = container.querySelector('#mp-model-grid-wrap');
      const controls = container.querySelector('.mp-model-controls');
      if (grid) grid.before(panelWrap);
      else if (controls) controls.after(panelWrap);
      else container.prepend(panelWrap);
    }
    panelWrap.innerHTML = html;
    // Wire close button (present on terminal/done/err states)
    const closeBtn = panelWrap.querySelector('.mp-prof-close');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => { panelWrap.remove(); });
    }
    return;
  }
  // Simple feedback inside the card
  const el = container.querySelector(`.mp-model-feedback[data-model="${CSS.escape(modelName)}"]`);
  if (el) el.innerHTML = html;
}

// ─── Depth-aware step definitions ────────────────────────────────────────────
// IMPORTANT: order must match the backend's actual execution sequence
// (see benchmark/routes/profiler/pipeline.js → STEPS_BY_DEPTH and
// benchmark/src/services/profiler/profilerOrchestrator.js notify() order).
// The backend reports stepsCompleted as an index into ITS list, so swapping
// these lights up the wrong pill and makes the live timer meaningless.

const STEPS_BY_DEPTH = {
  quick:    ['Warmup', 'Throughput', 'Spill detection', 'Thinking behavior', 'Save'],
  standard: ['Warmup', 'Throughput', 'Spill detection', 'Thinking behavior', 'Context probe', 'Save'],
  full:     ['Warmup', 'Throughput', 'Spill detection', 'Thinking behavior', 'Context probe', 'Throughput curve', 'Generation stability', 'Prefill / decode matrix', 'Long-context quality', 'Agent workload', 'Concurrency', 'Voice responsiveness', 'Load timing', 'Save'],
};

// Nominal wall-clock estimate per depth (seconds) — matches UI hint text
const DEPTH_NOMINAL_SEC = { quick: 60, standard: 300, full: 2400 };

// Per-step descriptors: a short tagline shown under the active pill so users
// know *why* the profiler is in this phase. Keep concise (≤ 32 chars).
const STEP_DESCRIPTIONS = {
  'Warmup':                'Loading weights into VRAM',
  'Throughput':            'Measuring base tok/s',
  'Context probe':         'Resolving usable context window',
  'Spill detection':       'Finding GPU spill threshold',
  'Thinking behavior':     'Checking visible answer safety',
  'Throughput curve':      'Mapping tok/s across contexts',
  'Generation stability':  'Stress-testing long generations',
  'Prefill / decode matrix':'Validating every workload cell',
  'Long-context quality':  'Recall of facts at agent sizes',
  'Load timing':           'Cold vs hot reload timing',
  'Save':                  'Persisting profile to database',
};

function _fmtDuration(sec) {
  if (sec == null || !isFinite(sec)) return '';
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

// Unified progress ribbon — a single block that shows overall percent, step
// pills (with embedded durations), and the current/up-next/eta meta line.
function _progressRibbon(steps, activeIdx, statuses, stepTimes, activeElapsedSec, elapsedSec, nominalSec) {
  const isTerminal = !!statuses;
  const overallPct = Math.min(100, Math.round((elapsedSec / nominalSec) * 100));
  const overrun = elapsedSec > nominalSec;
  const fillCls = isTerminal ? ' mp-prof-fill--done' : (overrun ? ' mp-prof-fill--over' : '');

  const pills = steps.map((s, i) => {
    const st = statuses?.[i] || (i < activeIdx ? 'done' : i === activeIdx ? 'active' : 'pending');
    const t = stepTimes?.[i];
    let timeLbl = '';
    if (st === 'done' && t != null) timeLbl = `<span class="mp-prof-pill-t">${t}s</span>`;
    else if (st === 'active' && activeElapsedSec != null) timeLbl = `<span class="mp-prof-pill-t mp-prof-pill-t--live">${activeElapsedSec}s</span>`;
    const glyph = st === 'done' ? '✓' : st === 'error' ? '×' : st === 'active' ? '<span class="mp-prof-pill-spinner"></span>' : `<span class="mp-prof-pill-num">${i + 1}</span>`;
    return `<div class="mp-prof-pill mp-prof-pill--${st}">
      <span class="mp-prof-pill-icon">${glyph}</span>
      <span class="mp-prof-pill-label">${s}</span>
      ${timeLbl}
    </div>`;
  }).join('<span class="mp-prof-pill-sep"></span>');

  // Meta line: current step + tagline · elapsed/nominal · ETA
  let metaLeft = '';
  let metaRight = '';
  if (isTerminal) {
    const allDone = statuses.every(s => s === 'done');
    metaLeft = allDone
      ? `<span class="mp-prof-meta-now">All ${steps.length} steps complete</span>`
      : `<span class="mp-prof-meta-now mp-prof-meta-now--err">Stopped at <strong>${steps[activeIdx] || '?'}</strong></span>`;
    metaRight = `<span class="mp-prof-meta-eta">total ${_fmtDuration(elapsedSec)}</span>`;
  } else {
    const cur = steps[activeIdx] || '';
    const desc = STEP_DESCRIPTIONS[cur] || '';
    metaLeft = `<span class="mp-prof-meta-now"><span class="mp-prof-meta-step">step ${activeIdx + 1}/${steps.length}</span> <strong>${cur}</strong>${desc ? ` <span class="mp-prof-meta-desc">— ${desc}</span>` : ''}</span>`;
    const remaining = Math.max(0, nominalSec - elapsedSec);
    const remLbl = overrun
      ? `<span class="mp-prof-meta-over">+${_fmtDuration(elapsedSec - nominalSec)} over</span>`
      : `~${_fmtDuration(remaining)} left`;
    metaRight = `<span class="mp-prof-meta-eta">${_fmtDuration(elapsedSec)} / ~${_fmtDuration(nominalSec)} · ${remLbl}</span>`;
  }

  return `<div class="mp-prof-ribbon">
    <div class="mp-prof-ribbon-track">
      <div class="mp-prof-ribbon-fill${fillCls}" style="width:${overrun && !isTerminal ? 100 : overallPct}%"></div>
    </div>
    <div class="mp-prof-pills">${pills}</div>
    <div class="mp-prof-meta">
      ${metaLeft}
      ${metaRight}
    </div>
  </div>`;
}

// Tick time-only nodes in place (avoids full innerHTML flash between updates).
function _tickPanel(container, activeElapsedSec, showProgress, nominalSec, elapsedSec) {
  const panel = container.querySelector('#mp-prof-panel-wrap .mp-prof-panel');
  if (!panel) return;
  const elapsedEl = panel.querySelector('.mp-prof-elapsed');
  if (elapsedEl) elapsedEl.textContent = _fmtDuration(elapsedSec);
  const liveStep = panel.querySelector('.mp-prof-pill-t--live');
  if (liveStep && activeElapsedSec != null) liveStep.textContent = `${activeElapsedSec}s`;
  if (showProgress) {
    const fill = panel.querySelector('.mp-prof-ribbon-fill');
    const eta = panel.querySelector('.mp-prof-meta-eta');
    const overrun = elapsedSec > nominalSec;
    if (fill) {
      const pct = overrun ? 100 : Math.min(100, Math.round((elapsedSec / nominalSec) * 100));
      fill.style.width = pct + '%';
      fill.classList.toggle('mp-prof-fill--over', overrun);
    }
    if (eta) {
      const remaining = Math.max(0, nominalSec - elapsedSec);
      const remLbl = overrun
        ? `<span class="mp-prof-meta-over">+${_fmtDuration(elapsedSec - nominalSec)} over</span>`
        : `~${_fmtDuration(remaining)} left`;
      eta.innerHTML = `${_fmtDuration(elapsedSec)} / ~${_fmtDuration(nominalSec)} · ${remLbl}`;
    }
  }
}

function _activityLog(entries) {
  if (!entries?.length) return '';
  const rows = entries.slice(-8).map(e => {
    const icon = e.kind === 'good' ? '✓' : e.kind === 'warn' ? '⚠' : e.kind === 'info' ? '↻' : '·';
    const cls = e.kind ? ` mp-prof-log-row--${e.kind}` : '';
    return `<div class="mp-prof-log-row${cls}"><span class="mp-prof-log-t">${_fmtDuration(e.t)}</span><span class="mp-prof-log-ico">${icon}</span><span class="mp-prof-log-msg">${escAttr(e.msg)}</span></div>`;
  }).join('');
  return `<div class="mp-prof-log">
    <div class="mp-prof-log-hd">Activity <span class="mp-prof-log-count">${entries.length}</span></div>
    ${rows}
  </div>`;
}

function _classifyMessage(msg) {
  const m = (msg || '').toLowerCase();
  if (/reattached|resuming|starting/.test(m)) return 'info';
  if (/no spill|fully loaded|max verified|deployed|baseline:|completed|✓/.test(m)) return 'good';
  if (/spill detected|degradation|fail|timeout|drop|error|✗/.test(m)) return 'warn';
  return null;
}

// Compact stat card (supporting metrics around the hero stat).
function _statCard(val, label, accent, sub) {
  return `<div class="mp-prof-stat">
    <div class="mp-prof-stat-val"${accent ? ` style="color:${accent}"` : ''}>${val}</div>
    <div class="mp-prof-stat-label">${label}</div>
    ${sub ? `<div class="mp-prof-stat-sub">${sub}</div>` : ''}
  </div>`;
}

// Hero stat (live tok/s, large, with optional baseline/delta indicator).
function _heroStat(tokPerSec, baseline) {
  if (tokPerSec == null) return '';
  const v = Number(tokPerSec).toFixed(1);
  let delta = '';
  if (baseline != null && Number(baseline) > 0) {
    const pct = ((tokPerSec - baseline) / baseline) * 100;
    const sign = pct >= 0 ? '▲' : '▼';
    const cls = pct >= -2 ? 'mp-prof-hero-delta--up' : pct >= -10 ? 'mp-prof-hero-delta--flat' : 'mp-prof-hero-delta--down';
    delta = `<div class="mp-prof-hero-delta ${cls}">${sign} ${pct >= 0 ? '+' : ''}${pct.toFixed(1)}% <span class="mp-prof-hero-baseline">vs ${Number(baseline).toFixed(1)} baseline</span></div>`;
  }
  return `<div class="mp-prof-hero">
    <div class="mp-prof-hero-val">${v}<span class="mp-prof-hero-unit">tok/s</span></div>
    ${delta || '<div class="mp-prof-hero-delta mp-prof-hero-delta--idle">measuring…</div>'}
  </div>`;
}

function _renderContextChart(steps) {
  if (!steps.length) return '';
  const points = steps.map(step => {
    // Older saved profiles mark only the short request inside samples.
    const placement = step.placementOnly || step.samples?.some(sample => sample?.placementOnly);
    const speed = placement ? null : step.tokPerSec;
    const label = speed == null ? 'Throughput unavailable' : `${Number(speed).toFixed(1)} tok/s`;
    return { ctx: Number(step.numCtx) || 0, speed, label: placement ? 'Placement check only' : label };
  });
  const max = Math.max(1, ...points.map(point => point.speed || 0));
  const bars = points.map(({ ctx, speed, label }) => `<div class="mp-prof-ctx-bar-wrap" title="${ctx} ctx → ${label}">
    <div class="mp-prof-ctx-bar" style="height:${Math.round(((speed || 0) / max) * 100)}%"></div>
    <div class="mp-prof-ctx-label">${ctx >= 1024 ? Math.round(ctx / 1024) + 'k' : ctx}</div>
  </div>`);
  return `<div class="mp-prof-ctx-chart">${bars.join('')}</div>`;
}

function _renderSpillBadge(profile) {
  if (!profile?.spill) return '';
  if (profile.spill.verified !== true) {
    return '<span class="mp-spill-warn">GPU residency unknown — no-spill unverified</span>';
  }
  if (profile.spill.spillDetected) {
    return `<span class="mp-spill-warn">Spills at ${profile.spill.spillNumCtx || '?'}</span>`;
  }
  return '<span class="mp-spill-ok">No spill</span>';
}

function _formatRepeatedEvidence(statistics) {
  if (!statistics || !Number(statistics.sampleCount)) return 'unverified';
  const cv = Number.isFinite(Number(statistics.coefficientOfVariation))
    ? `${(Number(statistics.coefficientOfVariation) * 100).toFixed(1)}% CV`
    : 'CV unknown';
  const ci = statistics.confidenceInterval95;
  const ciText = Number.isFinite(Number(ci?.low)) && Number.isFinite(Number(ci?.high))
    ? `95% CI ${Number(ci.low).toFixed(1)}–${Number(ci.high).toFixed(1)}`
    : '95% CI unknown';
  return `n=${statistics.sampleCount} · p50 ${Number(statistics.p50).toFixed(1)} · p95 ${Number(statistics.p95).toFixed(1)} · ${cv} · ${ciText}`;
}

const _ctxLabel = value => (value >= 1024 ? `${Math.round(value / 1024)}k` : String(value ?? '?'));

// Agent-sized prefill (32k-128k windows) and the long-context quality probe (#367).
function _renderAgentSizedEvidence(profile) {
  let html = '';
  const series = profile?.prefillDecodeMatrix?.longPrefill;
  if (Array.isArray(series?.sizes) && series.sizes.length) {
    html += `<table class="mp-extras-table">
      <caption>Agent-sized prefill (window filled to ${Math.round((series.fillRatio || 0.9) * 100)} %)</caption>
      <thead><tr><th>Window</th><th>Prefill tok/s</th><th>First token</th><th>Load</th><th>Status</th></tr></thead>
      <tbody>${series.sizes.map(size => `<tr>
        <td>${_ctxLabel(size.numCtx)}</td>
        <td>${size.prefillTokensPerSec ?? '—'}</td>
        <td>${size.ttftMs != null ? `${(size.ttftMs / 1000).toFixed(1)} s` : '—'}</td>
        <td>${size.loadDurationMs != null ? `${(size.loadDurationMs / 1000).toFixed(1)} s` : '—'}</td>
        <td>${size.status || 'unknown'}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  }
  const quality = profile?.longContextQuality;
  if (Array.isArray(quality?.results) && quality.results.length) {
    html += `<table class="mp-extras-table">
      <caption>Long-context quality (verified ${quality.qualityVerifiedContext ? _ctxLabel(quality.qualityVerifiedContext) : 'at no size'})</caption>
      <thead><tr><th>Window</th><th>Planted facts</th><th>Two-hop</th><th>Prompt</th><th>Status</th></tr></thead>
      <tbody>${quality.results.map(result => {
        const missed = (result.retrieval || []).filter(item => !item.correct).map(item => `${item.depthPct} %`);
        const facts = result.retrieval ? `${result.retrievalCorrect}/5${missed.length ? ` (missed at ${missed.join(', ')})` : ''}` : '—';
        const hop = result.retrieval ? (result.multiHopCorrect ? 'right' : result.multiHopDistractor ? 'decoy' : 'wrong') : '—';
        return `<tr>
          <td>${_ctxLabel(result.numCtx)}</td><td>${facts}</td><td>${hop}</td>
          <td>${result.promptTokens ? `${result.promptTokens} tok (${result.promptCoveragePct} %)` : '—'}</td>
          <td>${result.status || 'unknown'}</td>
        </tr>`;
      }).join('')}</tbody>
    </table>`;
  }
  html += _renderAgentWorkloadEvidence(profile?.agentWorkload);
  html += _renderConcurrencyEvidence(profile?.concurrency);
  return html;
}

// Agent workload probe (#833): a growing session, structured output,
// verification at size and tool turns, all scored exactly.
function _renderAgentWorkloadEvidence(workload) {
  if (!workload?.summary) return '';
  const s = workload.summary;
  const session = workload.session || {};
  const turns = (session.turns || []).filter(row => row.status === 'pass');
  const audited = workload.version >= 3;
  const sourceChecks = turns.filter(row => typeof row.sourceCorrect === 'boolean');
  const passed = sourceChecks.filter(row => row.sourceCorrect).length;
  const sec = value => (value != null ? `${(value / 1000).toFixed(1)} s` : '—');
  const ctx = value => (value ? _ctxLabel(value) : '—');
  let html = `<table class="mp-extras-table">
    <caption>Agent workload (session stopped: ${session.stopReason || 'unknown'})</caption>
    <thead><tr><th>Measure</th><th>Result</th><th>Meaning</th></tr></thead>
    <tbody>
      <tr><td>Session speed knee</td><td>${ctx(s.sessionLatencyKneeContext)}</td><td>Largest session size while each call stayed under twice the opening ${sec(session.baselineLatencyMs)}</td></tr>
      <tr><td>Session response contract</td><td>${ctx(s.sessionAccuracyContext)}</td><td>${audited ? 'Largest session with every source check correct in the requested format' : 'Largest session accepted by the original parser'} (${session.correctTurns ?? 0}/${turns.length} turns)</td></tr>
      ${audited && turns.length ? `<tr><td>Source checks</td><td>${passed} correct · ${sourceChecks.length - passed} incorrect · ${turns.length - sourceChecks.length} ungraded</td><td>Claim ID, verdict and source value across the conversation</td></tr>` : ''}
      <tr><td>Structured output</td><td>${s.reliableOutputItems ? `${s.reliableOutputItems} items · ${s.reliableOutputTokens} tok` : 'none complete'}</td><td>Largest JSON answer returned complete and exact</td></tr>
      <tr><td>Verification</td><td>${ctx(s.verificationVerifiedContext)}</td><td>Largest context where every planted documentation mismatch was found</td></tr>
      <tr><td>Tool turns</td><td>${s.reliableToolTurns ?? 0} valid · ${s.toolChecksCorrect ?? 0}/${s.toolChecksTotal ?? 0} checks right</td><td>Consecutive valid tool calls (${workload.tools?.stopReason || 'unknown'})</td></tr>
    </tbody>
  </table>`;
  if (turns.length) {
    html += `<table class="mp-extras-table">
      <caption>Growing session, turn by turn</caption>
      <thead><tr><th>Turn</th><th>Session</th><th>Call</th><th>Response contract</th>${audited ? '<th>Source check</th>' : ''}</tr></thead>
      <tbody>${turns.map(row => {
        let contract = row.correct ? (audited ? 'Exact' : 'Parser accepted') : 'Unclassified';
        if (row.failure === 'format') contract = 'Format mismatch';
        if (row.failure === 'wrong_answer') contract = 'Incorrect claim, verdict or value';
        const source = row.sourceCorrect === true ? 'Correct' : row.sourceCorrect === false ? 'Incorrect' : 'Ungraded';
        const evidence = typeof row.answerPreview === 'string'
          ? `<details><summary>View reply</summary><div>Expected <code>${escAttr(row.expected)}</code></div><div>Source key <code>${escAttr(row.sourceKey)}</code></div><div>Received <code>${escAttr(row.answerPreview)}${row.answerTruncated ? '…' : ''}</code></div></details>` : '';
        return `<tr><td>${row.turn}</td><td>${ctx(row.contextTokens)}</td><td>${sec(row.latencyMs)}</td><td>${contract}${evidence}</td>${audited ? `<td>${source}</td>` : ''}</tr>`;
      }).join('')}</tbody>
    </table>`;
  }
  return html;
}

// Concurrency probe (#833): speed with each co-resident answering at once.
function _renderConcurrencyEvidence(concurrency) {
  if (!concurrency?.status) return '';
  const pairs = Array.isArray(concurrency.pairs) ? concurrency.pairs : [];
  const rate = value => (value != null ? `${value} tok/s` : '—');
  const pct = value => (value != null ? `${value} %` : '—');
  const status = {
    no_co_resident: 'No other model was resident on this endpoint.',
    not_resident: 'The model was not resident when the probe ran.',
    inventory_unavailable: 'The resident models could not be read.',
    evicted: 'The models did not stay resident together: one evicted the other.'
  }[concurrency.status];
  if (!pairs.length) {
    return `<table class="mp-extras-table"><caption>Concurrency</caption><tbody><tr><td>${escAttr(status || concurrency.status)}</td></tr></tbody></table>`;
  }
  return `<table class="mp-extras-table">
    <caption>Concurrency ${concurrency.scope === 'same_machine' ? 'on this machine' : 'on this endpoint'} (${status || 'both answering at once'})</caption>
    <thead><tr><th>Co-resident</th><th>This model alone → together</th><th>Slower</th><th>Co-resident alone → together</th><th>Slower</th><th>Status</th></tr></thead>
    <tbody>${pairs.map(pair => `<tr>
      <td>${escAttr(pair.model)}${pair.endpoint === 'sibling' ? ` <small>(${escAttr(pair.hostUrl || 'other endpoint')})</small>` : ''}</td>
      <td>${rate(pair.selfSoloTokensPerSec)} → ${rate(pair.selfTogetherTokensPerSec)}</td><td>${pct(pair.selfSlowdownPct)}</td>
      <td>${rate(pair.otherSoloTokensPerSec)} → ${rate(pair.otherTogetherTokensPerSec)}</td><td>${pct(pair.otherSlowdownPct)}</td>
      <td>${escAttr(pair.status)}</td>
    </tr>`).join('')}</tbody>
  </table>`;
}

function _renderFullDepthExtras(profile) {
  let html = '';

  // Throughput curve table
  const curve = profile?.throughputCurve || [];
  if (curve.length) {
    html += `<table class="mp-extras-table">
      <caption>Throughput Curve</caption>
      <thead><tr><th>Context Fill %</th><th>tok/s</th><th>Evidence</th><th>VRAM (MiB)</th><th>Offloaded</th></tr></thead>
      <tbody>${curve.map(r => `<tr>
        <td>${r.contextFillPct ?? '?'}%</td>
        <td>${(r.tokensPerSec ?? r.tokPerSec) != null ? Number(r.tokensPerSec ?? r.tokPerSec).toFixed(1) : '?'}</td>
        <td>${_formatRepeatedEvidence(r.throughputStatistics)}</td>
        <td>${r.vramUsedMiB != null ? (r.vramUsedMiB / 1024).toFixed(1) + ' GB' : (r.vramMiB ?? '?')}</td>
        <td>${(r.gpuOffloaded ?? r.offloaded) == null ? 'Unknown' : ((r.gpuOffloaded ?? r.offloaded) ? 'Yes' : 'No')}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  }

  const matrix = profile?.prefillDecodeMatrix;
  if (Array.isArray(matrix?.cells) && matrix.cells.length) {
    html += `<table class="mp-extras-table">
      <caption>Prefill / Decode Matrix</caption>
      <thead><tr><th>Prompt</th><th>Decode</th><th>Prefill tok/s</th><th>Decode tok/s</th><th>Evidence</th><th>Status</th></tr></thead>
      <tbody>${matrix.cells.map(cell => `<tr>
        <td>${cell.prefillTokens ?? '?'}</td><td>${cell.decodeTokens ?? '?'}</td>
        <td>${cell.prefillTokensPerSec ?? '—'}</td><td>${cell.decodeTokensPerSec ?? '—'}</td>
        <td>prefill ${_formatRepeatedEvidence(cell.prefillStatistics)}<br>decode ${_formatRepeatedEvidence(cell.decodeStatistics)}</td>
        <td>${cell.status || 'unknown'}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  }

  html += _renderAgentSizedEvidence(profile);

  // Generation stability table
  const stability = profile?.generationStability || [];
  if (stability.length) {
    html += `<table class="mp-extras-table">
      <caption>Generation Stability</caption>
      <thead><tr><th>Num Predict</th><th>tok/s</th><th>Latency (ms)</th><th>Evidence</th></tr></thead>
      <tbody>${stability.map(r => `<tr>
        <td>${r.numPredict ?? '?'}</td>
        <td>${(r.tokensPerSec ?? r.tokPerSec) != null ? Number(r.tokensPerSec ?? r.tokPerSec).toFixed(1) : '?'}</td>
        <td>${(r.totalLatencyMs ?? r.latencyMs) != null ? Math.round(r.totalLatencyMs ?? r.latencyMs) : '?'}</td>
        <td>throughput ${_formatRepeatedEvidence(r.throughputStatistics)}<br>latency ${_formatRepeatedEvidence(r.latencyStatistics)}</td>
      </tr>`).join('')}</tbody>
    </table>`;
  }

  // Load timing
  const loadTiming = profile?.loadTiming;
  if (loadTiming) {
    html += `<div class="mp-load-timing">
      ${(loadTiming.coldLoadMs ?? loadTiming.coldMs) != null ? `<span class="mp-load-timing-item">Cold: <strong>${((loadTiming.coldLoadMs ?? loadTiming.coldMs) / 1000).toFixed(1)}s</strong></span>` : ''}
      ${(loadTiming.hotLoadMs ?? loadTiming.hotMs) != null ? `<span class="mp-load-timing-item">Hot: <strong>${((loadTiming.hotLoadMs ?? loadTiming.hotMs) / 1000).toFixed(1)}s</strong></span>` : ''}
      <span class="mp-load-timing-item">Cold evidence: ${_formatRepeatedEvidence(loadTiming.coldStatistics)}</span>
      <span class="mp-load-timing-item">Hot evidence: ${_formatRepeatedEvidence(loadTiming.hotStatistics)}</span>
    </div>`;
  }

  return html;
}

// Module-level dedup set keyed by profileId. Prevents `_reattachActiveProfile`
// from spawning a second `_runProfiling` for a profile that's already being
// driven by an existing heartbeat — which used to cause two concurrent
// heartbeats to fight over the same panel (host name flickering, progress
// bar oscillating, never reaching the end).
const _activeProfileRuns = new Set();

export async function _runProfiling(container, btn, modelName, hostId, depth, api, opts = {}) {
  const { existingProfileId = null, startedAtMs = null } = opts;
  // Bail early if reattaching to a profile that's already being driven by an
  // existing heartbeat. New profiles (no existingProfileId) get registered
  // below once profileId is known.
  if (existingProfileId && _activeProfileRuns.has(existingProfileId)) return;
  // Resolve hostName from the actual hostId (not the dropdown's currently-
  // selected option) so the title stays anchored to the host the profile is
  // running on, even if the operator is currently viewing a different host.
  const hostSelect = container.querySelector('#mp-models-host-select');
  const hostName = (hostSelect
    ? Array.from(hostSelect.options).find(o => o.value === hostId)?.textContent?.trim()
    : null) || hostId;
  if (btn) btn.disabled = true;
  const startTime = startedAtMs || Date.now();
  const elSec = () => Math.round((Date.now() - startTime) / 1000);
  const el = () => `${elSec()}s`;

  const steps = STEPS_BY_DEPTH[depth] || STEPS_BY_DEPTH.standard;
  const nominalSec = DEPTH_NOMINAL_SEC[depth] || DEPTH_NOMINAL_SEC.standard;

  // Persistent state across polls
  const stepTimes = new Array(steps.length).fill(null);
  let stepStartSec = 0;
  let lastStepIdx = 0;
  const activity = [];
  let lastMsg = '';
  const seenMetrics = {};  // accumulate numeric metrics

  function pushActivity(msg) {
    if (!msg || msg === lastMsg) return;
    // Suppress noisy placeholders (e.g. "Baseline: null tok/s …" from preview events)
    if (/\bnull\b/i.test(msg)) return;
    lastMsg = msg;
    activity.push({ t: elSec(), msg, kind: _classifyMessage(msg) });
  }

  // Hero (live tok/s vs baseline) + supporting stat cards. The hero card is
  // the single source of truth for tok/s — no more separate "Baseline:" line.
  function renderMetricsRow() {
    const hero = _heroStat(seenMetrics.tokensPerSec, seenMetrics.baselineTokensPerSec);
    const stats = [];
    if (seenMetrics.ttftMeasurement === 'streamed_wall_clock' && seenMetrics.ttftP50Ms != null) {
      stats.push(_statCard(Math.round(seenMetrics.ttftP50Ms) + ' ms', 'TTFT p50', '#9d8cff'));
    }
    if (seenMetrics.maxVerifiedContext != null) {
      const v = seenMetrics.maxVerifiedContext;
      const lbl = v >= 1024 ? (v / 1024).toFixed(v % 1024 === 0 ? 0 : 1) + 'k' : v.toString();
      stats.push(_statCard(lbl, 'max verified', '#58a6ff'));
    }
    if (seenMetrics.recommendedInteractiveContext != null) {
      const v = seenMetrics.recommendedInteractiveContext;
      const lbl = v >= 1024 ? (v / 1024).toFixed(v % 1024 === 0 ? 0 : 1) + 'k' : v.toString();
      stats.push(_statCard(lbl, 'interactive', '#4ecdc4'));
    }
    if (seenMetrics.performanceKneeContext != null) {
      const v = seenMetrics.performanceKneeContext;
      const lbl = v >= 1024 ? (v / 1024).toFixed(v % 1024 === 0 ? 0 : 1) + 'k' : v.toString();
      stats.push(_statCard(lbl, `performance knee ≤${seenMetrics.performanceKneeDegradationPct ?? 15}% loss`, '#58a6ff'));
    }
    stats.push(_statCard(
      seenMetrics.qualityContextStatus === 'verified' && seenMetrics.qualityVerifiedContext != null
        ? (seenMetrics.qualityVerifiedContext >= 1024
          ? `${(seenMetrics.qualityVerifiedContext / 1024).toFixed(seenMetrics.qualityVerifiedContext % 1024 === 0 ? 0 : 1)}k`
          : String(seenMetrics.qualityVerifiedContext))
        : 'unknown',
      'quality-verified context',
      '#d29922'
    ));
    if (seenMetrics.degradationPct != null) {
      const accent = seenMetrics.degradationPct > 30 ? '#f85149' : seenMetrics.degradationPct > 10 ? '#d29922' : '#3fb950';
      stats.push(_statCard(seenMetrics.degradationPct + '%', 'degradation', accent));
    }
    if (seenMetrics.vramUsedMiB != null) {
      stats.push(_statCard((seenMetrics.vramUsedMiB / 1024).toFixed(1) + ' GB', 'VRAM', '#f39c12'));
    }
    const hw = seenMetrics.hardwareTelemetry?.latest;
    if (hw?.utilization != null) {
      stats.push(_statCard(Math.round(hw.utilization) + '%', 'GPU load', '#4ecdc4'));
    }
    if (hw?.pcieGen != null && hw?.pcieWidth != null) {
      const warn = seenMetrics.hardwareTelemetry?.diagnostics?.pcieWarning;
      stats.push(_statCard(`Gen${hw.pcieGen} x${hw.pcieWidth}`, 'PCIe link', warn ? '#d29922' : '#58a6ff'));
    }
    if (hw?.temperature != null) {
      const accent = hw.temperature >= 85 ? '#f85149' : hw.temperature >= 78 ? '#d29922' : '#3fb950';
      stats.push(_statCard(Math.round(hw.temperature) + ' C', 'GPU temp', accent));
    }
    if (seenMetrics.measurementQuality?.reliability) {
      const mq = seenMetrics.measurementQuality;
      const cv = mq.coefficientOfVariation != null ? `CV ${(mq.coefficientOfVariation * 100).toFixed(1)}%` : `${mq.sampleCount || 1} sample(s)`;
      const accent = mq.reliability === 'high' ? '#3fb950' : mq.reliability === 'medium' ? '#d29922' : '#f85149';
      stats.push(_statCard(mq.reliability, 'confidence', accent, cv));
    }
    if (seenMetrics.spillState) {
      const ok = /none|no spill/i.test(seenMetrics.spillState);
      stats.push(_statCard(seenMetrics.spillState, 'GPU spill', ok ? '#3fb950' : '#f85149'));
    }
    if (!hero && !stats.length) return '';
    return `<div class="mp-prof-stats">
      ${hero}
      ${stats.length ? `<div class="mp-prof-stats-side">${stats.join('')}</div>` : ''}
    </div>`;
  }

  let lastSignature = '';
  function showPanel(activeIdx, status, extra) {
    const cls = extra?.panelCls || '';
    const statuses = extra?.statuses;
    const isTerminal = !!statuses;
    const titleHtml = extra?.title || `<span class="mp-prof-title-pulse"></span><span class="mp-prof-title-text">Profiling <strong>${modelName}</strong> <span class="mp-prof-title-on">on</span> <span class="mp-prof-title-host">${hostName}</span></span><span class="mp-prof-depth-chip">${depth}</span>`;
    const metricsHtml = extra?.metrics ?? renderMetricsRow();
    const activeElapsed = !isTerminal ? Math.max(0, elSec() - stepStartSec) : null;
    // A running profile can be cancelled; the label shows the expected delay.
    const cancelText = cancelLabel();
    const closeBtn = isTerminal ? `<button class="mp-prof-close" type="button" aria-label="Dismiss">×</button>`
      : profileId ? `<button class="mp-prof-cancel" type="button" data-profile-id="${profileId}" title="${cancelText.title}">${cancelText.label}</button>` : '';

    // The activity log already shows the latest status verbatim, so we drop
    // the standalone italic status line. We also drop the separate "Up next"
    // hint — the next step is visually highlighted in the pill chain.
    void status;

    const sig = JSON.stringify({
      cls, titleHtml, activeIdx, statuses, metricsHtml,
      chart: extra?.chart || '',
      activity: activity.length, lastMsg,
      stepTimes, isTerminal, cancelText
    });

    if (sig === lastSignature) {
      _tickPanel(container, activeElapsed, !isTerminal, nominalSec, elSec());
      return;
    }
    lastSignature = sig;

    _showFeedback(container, modelName, `<div class="mp-prof-panel${cls}">
      <div class="mp-prof-header">
        <span class="mp-prof-title">${titleHtml}</span>
        <span class="mp-prof-header-right">
          <span class="mp-prof-elapsed">${_fmtDuration(elSec())}</span>
          ${closeBtn}
        </span>
      </div>
      ${_progressRibbon(steps, activeIdx, statuses, stepTimes, activeElapsed, elSec(), nominalSec)}
      ${metricsHtml}${extra?.chart || ''}
      ${_activityLog(activity)}
    </div>`);
  }

  // Start profiling — or attach to an existing in-flight profile after a page reload.
  const reattaching = !!existingProfileId;
  pushActivity(reattaching ? 'Reattached to running profile' : 'Starting profile');
  let profileId = existingProfileId;
  let cancelRequested = false;
  // Server cancel state; proofDeadline is local time derived from remainingMs.
  let cancelState = null;
  const trackCancel = (cancel) => {
    if (!cancel) return;
    cancelState = { ...cancel, proofDeadline: cancel.remainingMs != null ? Date.now() + cancel.remainingMs : null };
  };
  function cancelLabel() {
    if (!cancelRequested) return { label: 'Cancel', title: 'Cancel this profile' };
    const phase = cancelState?.phase;
    if (phase === 'awaiting_stop_proof') {
      const left = Math.max(0, Math.ceil((cancelState.proofDeadline - Date.now()) / 1000));
      return { label: `Stopping… ≤${left}s`, title: 'Request aborted; waiting for Ollama to confirm it stopped. Without confirmation the host stays quarantined (UNKNOWN).' };
    }
    if (phase === 'stopped') return { label: 'Restoring pins…', title: 'Ollama confirmed the request stopped; restoring pinned models' };
    if (phase === 'stop_unproven') return { label: 'Stop unproven', title: 'Ollama did not confirm the aborted request stopped; the host stays quarantined (UNKNOWN)' };
    return { label: 'Cancelling…', title: 'Stops after the current request, which cannot be aborted safely; a CPU context sample can take minutes' };
  }
  const onCancelClick = async (event) => {
    const button = event.target.closest?.('.mp-prof-cancel');
    if (!button || !profileId || button.dataset.profileId !== profileId || cancelRequested) return;
    cancelRequested = true;
    currentStatusMsg = 'Cancelling…';
    try { trackCancel((await api.cancelProfile(profileId))?.cancel); } catch (error) { cancelRequested = false; pushActivity(`Cancel failed: ${error.message}`); }
  };
  document.addEventListener('click', onCancelClick);
  showPanel(0, reattaching ? 'Reattached—resuming live updates…' : 'Starting profile…');
  if (btn) btn.textContent = reattaching ? 'Resuming…' : 'Starting…';

  // Heartbeat: refresh panel every 1s so elapsed/ETA/active-step counter tick
  // smoothly between the 1.5s backend polls.
  let currentStatusMsg = reattaching ? 'Resuming…' : 'Starting profile…';
  let currentStepIdx = 0;
  let heartbeatDone = false;
  const heartbeat = setInterval(() => {
    if (heartbeatDone) return;
    showPanel(currentStepIdx, currentStatusMsg);
  }, 1000);

  if (existingProfileId) _activeProfileRuns.add(existingProfileId);

  try {
    if (!profileId) {
      const started = await api.profileModel(modelName, hostId, depth);
      profileId = started?.profileId;
    }
    if (!profileId) throw new Error('No profileId returned — backend may not support progress tracking');
    // Register fresh profiles too so a re-render-driven reattach can dedup.
    _activeProfileRuns.add(profileId);
    window.dispatchEvent(new CustomEvent('mp:runtime-updated'));

    // Poll for real progress
    let completionProposal = null;
    const result = await new Promise((resolve, reject) => {
      let readingProgress = false;
      const poll = setInterval(async () => {
        if (readingProgress) return;
        readingProgress = true;
        try {
          const progress = await api.getProfileProgress(profileId);
          const stepIdx = progress.stepsCompleted || 0;
          const msg = progress.statusMessage || 'Working…';
          if (progress.cancelRequested) { cancelRequested = true; trackCancel(progress.cancel); }

          // Track step transitions → record duration of the step that just finished
          if (stepIdx > lastStepIdx) {
            for (let i = lastStepIdx; i < stepIdx && i < steps.length; i++) {
              stepTimes[i] = elSec() - stepStartSec;
              stepStartSec = elSec();
            }
            lastStepIdx = stepIdx;
          }

          // Accumulate known numeric metrics from backend tracker
          if (progress.metrics) {
            const m = progress.metrics;
            if (m.tokensPerSec != null) seenMetrics.tokensPerSec = m.tokensPerSec;
            const ttftP50Ms = m.ttftP50Ms ?? m.measurementQuality?.ttftP50Ms;
            if (m.ttftMeasurement === 'streamed_wall_clock' && ttftP50Ms != null) {
              seenMetrics.ttftP50Ms = ttftP50Ms;
              seenMetrics.ttftMeasurement = m.ttftMeasurement;
            }
            if (m.maxVerifiedContext != null) seenMetrics.maxVerifiedContext = m.maxVerifiedContext;
            if (m.recommendedInteractiveContext != null) seenMetrics.recommendedInteractiveContext = m.recommendedInteractiveContext;
            if (m.performanceKneeContext != null) seenMetrics.performanceKneeContext = m.performanceKneeContext;
            if (m.performanceKneeDegradationPct != null) seenMetrics.performanceKneeDegradationPct = m.performanceKneeDegradationPct;
            if (m.qualityVerifiedContext != null) seenMetrics.qualityVerifiedContext = m.qualityVerifiedContext;
            seenMetrics.qualityContextStatus = m.qualityContextStatus || 'unknown';
            if (m.degradationPct != null) seenMetrics.degradationPct = m.degradationPct;
            if (m.vramUsedMiB != null) seenMetrics.vramUsedMiB = m.vramUsedMiB;
            if (m.measurementQuality) seenMetrics.measurementQuality = m.measurementQuality;
            if (m.hardwareTelemetry) seenMetrics.hardwareTelemetry = m.hardwareTelemetry;
          }
          // Parse baseline from probe messages: "Baseline: 103.04 tok/s at 2k ctx"
          const baselineMatch = msg.match(/Baseline:\s*([\d.]+)\s*tok\/s/i);
          if (baselineMatch) seenMetrics.baselineTokensPerSec = parseFloat(baselineMatch[1]);
          // Derive spill state from status messages
          if (/no spill/i.test(msg)) seenMetrics.spillState = 'None';
          else if (/spill detected/i.test(msg)) {
            const pct = msg.match(/(\d+)%/);
            seenMetrics.spillState = pct ? `${pct[1]}% GPU` : 'Detected';
          }

          pushActivity(msg);
          currentStatusMsg = msg;
          currentStepIdx = stepIdx;
          showPanel(stepIdx, msg);
          if (btn) btn.textContent = msg.length > 28 ? msg.slice(0, 28) + '…' : msg.replace('…', '');

          if (progress.profileStatus === 'completed') {
            clearInterval(poll);
            completionProposal = progress.contextProposal || null;
            resolve(progress.result);
          } else if (progress.profileStatus === 'failed' || progress.profileStatus === 'cancelled') {
            clearInterval(poll);
            reject(new Error(progress.profileStatus === 'cancelled' ? (progress.statusMessage || 'Profile cancelled') : (progress.error || 'Profile failed')));
          }
        } catch (pollErr) {
          if (pollErr.status === 404) {
            clearInterval(poll);
            reject(Object.assign(new Error('Live progress is unavailable. Check runtime recovery before starting another profile.'),
              { progressLost: true }));
          }
        } finally {
          readingProgress = false;
        }
      }, 1500);
    });

    const p = result?.profile || result;
    // Sync final values into seenMetrics so renderMetricsRow paints the
    // completed-state hero/stats consistently.
    if (p?.tokensPerSec != null) seenMetrics.tokensPerSec = p.tokensPerSec;
    if (p?.ttftMeasurement === 'streamed_wall_clock' && p?.ttftP50Ms != null) {
      seenMetrics.ttftP50Ms = p.ttftP50Ms;
      seenMetrics.ttftMeasurement = p.ttftMeasurement;
    }
    if (p?.maxVerifiedContext != null) seenMetrics.maxVerifiedContext = p.maxVerifiedContext;
    if (p?.recommendedInteractiveContext != null) seenMetrics.recommendedInteractiveContext = p.recommendedInteractiveContext;
    if (p?.performanceKneeContext != null) seenMetrics.performanceKneeContext = p.performanceKneeContext;
    if (p?.performanceKneeDegradationPct != null) seenMetrics.performanceKneeDegradationPct = p.performanceKneeDegradationPct;
    if (p?.qualityVerifiedContext != null) seenMetrics.qualityVerifiedContext = p.qualityVerifiedContext;
    seenMetrics.qualityContextStatus = p?.qualityContextStatus || 'unknown';
    if (p?.degradationPct != null) seenMetrics.degradationPct = p.degradationPct;
    if (p?.vramUsedMiB != null) seenMetrics.vramUsedMiB = p.vramUsedMiB;
    if (p?.measurementQuality) seenMetrics.measurementQuality = p.measurementQuality;
    if (p?.hardwareTelemetry) seenMetrics.hardwareTelemetry = p.hardwareTelemetry;
    if (p?.spill) {
      const sp = p.spill.spillNumCtx;
      const spLbl = sp >= 1024 ? Math.round(sp / 1024) + 'k' : (sp || '?');
      seenMetrics.spillState = p.spill.verified === false
        ? 'Unknown'
        : p.spill.spillDetected
        ? `Spills @ ${spLbl}`
        : 'None';
    }
    const probeSteps = p?.probeSteps || [];

    // Close out final step timing
    for (let i = lastStepIdx; i < steps.length; i++) {
      if (stepTimes[i] == null) {
        stepTimes[i] = elSec() - stepStartSec;
        stepStartSec = elSec();
      }
    }

    const chart = _renderContextChart(probeSteps);

    const spillBadge = _renderSpillBadge(p);
    const fullExtras = depth === 'full' ? _renderFullDepthExtras(p) : '';
    const benchmarkQualified = p?.benchmarkQualified === true;
    const unqualifiedFull = depth === 'full' && !benchmarkQualified;
    const qualification = benchmarkQualified
      ? '<div class="mp-prof-qualification mp-prof-qualification--ok">Benchmark qualified</div>'
      : `<div class="mp-prof-qualification mp-prof-qualification--warn">Not benchmark qualified${p?.qualificationFailures?.length ? `: ${p.qualificationFailures.join(', ')}` : ''}</div>`;
    const retained = result?.retainedProfileDepth
      ? `<div class="mp-prof-busy-hint">Existing ${escAttr(result.retainedProfileDepth)} evidence remains published.</div>` : '';
    const finalMetrics = qualification + retained + renderMetricsRow()
      + (spillBadge ? `<div class="mp-prof-spill-row">${spillBadge}</div>` : '')
      + fullExtras;

    pushActivity(`${unqualifiedFull ? 'Full profile incomplete and not qualified' : 'Completed'} in ${_fmtDuration(elSec())}`);
    heartbeatDone = true;
    clearInterval(heartbeat);
    const doneStatuses = steps.map(() => 'done');
    showPanel(steps.length, null, {
      statuses: doneStatuses,
      panelCls: unqualifiedFull ? ' mp-prof-panel--incomplete' : ' mp-prof-panel--done',
      title: unqualifiedFull
        ? `<span class="mp-prof-title-text"><strong>${modelName}</strong> <span class="mp-prof-title-on">Full profile incomplete — not qualified on</span> <span class="mp-prof-title-host">${hostName}</span></span><span class="mp-prof-depth-chip">${depth}</span><span class="mp-prof-title-runtime">in ${_fmtDuration(elSec())}</span>`
        : `<span class="mp-prof-title-check">✓</span><span class="mp-prof-title-text"><strong>${modelName}</strong> <span class="mp-prof-title-on">profiled on</span> <span class="mp-prof-title-host">${hostName}</span></span><span class="mp-prof-depth-chip">${depth}</span><span class="mp-prof-title-runtime">in ${_fmtDuration(elSec())}</span>`,
      metrics: finalMetrics,
      chart
    });
    if (btn) btn.textContent = unqualifiedFull ? 'Not qualified' : 'Profiled ✓';
    // The pin context proposal (or why there is none) belongs to completion.
    if (completionProposal) {
      rememberCompletionProposal(hostId, modelName, completionProposal);
      const panel = container.querySelector('#mp-prof-panel-wrap .mp-prof-panel');
      if (panel) {
        const slot = Object.assign(document.createElement('div'), { className: 'mp-ctxp-completion' });
        panel.appendChild(slot);
        mountContextProposal(slot, completionProposal, { hostId, api, mode: 'completion' });
      }
    }
    window.dispatchEvent(new CustomEvent('mp:models-updated'));
  } catch (err) {
    heartbeatDone = true;
    clearInterval(heartbeat);
    // A 409 means the host is reserved (benchmark batch or another profile) —
    // a scheduling conflict, not a profiling failure. Render it amber with a
    // "try again later" hint instead of the red failure panel.
    const isBusy = err.status === 409 || err.conflict === 'host_claimed';
    if (isBusy) {
      pushActivity(`Host busy: ${err.message}`);
      showPanel(0, null, {
        statuses: steps.map(() => 'pending'),
        panelCls: ' mp-prof-panel--busy',
        title: `<span class="mp-prof-title-text"><strong>${modelName}</strong> <span class="mp-prof-title-on">waiting —</span> <span class="mp-prof-title-host">${hostName}</span> <span class="mp-prof-title-on">is reserved</span></span>`,
        metrics: `<div class="mp-prof-busy-hint">${err.message} Inspect runtime continuity and the current operation before deciding whether to retry.</div>`
      });
    } else {
      pushActivity(`Failed: ${err.message}`);
      let savedHint = '';
      if (depth === 'full' && api.getStageCheckpoint) {
        const saved = await api.getStageCheckpoint(modelName, hostId).catch(() => null);
        if (saved?.stages?.length || saved?.matrixCells) {
          savedHint = `<div class="mp-prof-busy-hint">${saved.stages.length} stages and ${Number(saved.matrixCells)} matrix cells saved. After runtime release, start Full again to resume compatible measurements.</div>`;
        }
      }
      showPanel(lastStepIdx, null, {
        statuses: steps.map((_, i) => i < lastStepIdx ? 'done' : i === lastStepIdx ? 'error' : 'pending'),
        panelCls: ' mp-prof-panel--err',
        title: err.progressLost ? 'Profile Progress Lost' : 'Profile Failed',
        metrics: renderMetricsRow() + `<div class="mp-prof-err">${err.message}</div>` + savedHint
      });
    }
    if (btn) { btn.textContent = 'Profile'; btn.disabled = false; }
  } finally {
    document.removeEventListener('click', onCancelClick);
    window.dispatchEvent(new CustomEvent('mp:runtime-updated'));
    if (profileId) _activeProfileRuns.delete(profileId);
  }
}
