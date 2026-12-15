'use strict';
// A view of declared capabilities and recorded facts. Never probe a worker here.
(() => {
  function eligible(view, profileId) {
    const workers = view?.workers ?? (view?.worker ? [view.worker] : []);
    return workers.filter(w => !w.profiles || w.profiles.includes(profileId));
  }
  const workerName = w => w.label || w.id || w.address;
  const hardware = w => [workerName(w), w.gpu, w.vramGiB && `${w.vramGiB} GiB VRAM`].filter(Boolean).join(' · ');
  const candidates = (view, id) => eligible(view, id).map(workerName).join(' → ') ||
    (Array.isArray(view?.workers) ? 'No eligible worker configured' : 'Worker information unavailable');

  function ratio(width, height) {
    const gcd = (x, y) => y ? gcd(y, x % y) : x;
    const d = gcd(width, height);
    return `${width / d}:${height / d}`;
  }
  function fits(p, width, height, dimensions) {
    return [width, height].every(n => Number.isInteger(n) && n >= (dimensions?.minEdge || 256)
      && n <= (p.maxEdge || dimensions?.maxEdge || 2048) && n % (dimensions?.multiple || 32) === 0)
      && width * height <= p.maxPixels;
  }
  // Use the publisher's aspect labels even when pixel rounding changes the exact fraction.
  function choose(sizes, previous, aspect) {
    return sizes.find(s => s.value === previous) || sizes.find(s => s.ratio === aspect) || sizes[0];
  }

  const measured = value => Number.isFinite(value) && value >= 0;
  const duration = ms => {
    if (!measured(ms)) return null;
    if (ms > 0 && ms < 100) return `${ms} ms`;
    const tenths = Math.round(ms / 100);
    return `${tenths >= 600 ? Math.floor(tenths / 600) + ' min ' : ''}${tenths % 600 / 10} s`;
  };
  function receipt(op, history = []) {
    const t = op.timings, phases = t?.phasesMs, r = op.resources;
    const rows = [['Before execution', duration(t?.waitMs)], ['Execution total', duration(t?.totalMs)]];
    for (const [key, title] of [['reserving', 'Preparation'], ['generating', 'Computation'], ['archiving', 'Archiving'], ['restoring', 'Restoration']]) {
      rows.push([title, duration(phases?.[key])]);
    }
    if (r?.status === 'recorded') {
      rows.push(['Worker process', r.attribution === 'shared-child' ? 'Shared across jobs' : 'One job'],
        ['Process startup', duration(r.child?.startupMs)], ['Worker job', duration(r.executionMs)],
        ['Process peak RAM', r.ram?.status === 'measured' && measured(r.ram.peakKiB) ? `${Math.ceil(r.ram.peakKiB / 1024)} MiB` : 'Unavailable'],
        ['Process VRAM, sampled lower bound', r.vram?.status === 'sampled-lower-bound' && measured(r.vram.observedMaxMiB)
          ? `≥ ${r.vram.observedMaxMiB} MiB` : 'Unavailable']);
    }
    const others = op.worker && op.artifact && op.profile ? history.filter(x => x.id !== op.id && x.worker === op.worker && x.profile === op.profile
      && x.artifact?.width === op.artifact.width && x.artifact?.height === op.artifact.height && x.state === 'completed'
      && x.runtimeRestored && measured(x.timings?.totalMs)).map(x => x.timings.totalMs) : [];
    if (others.length >= 3) rows.push([`Other recent executions (${others.length}) · same worker, profile and output size`,
      `${duration(Math.min(...others))} – ${duration(Math.max(...others))}`]);
    return rows.filter(([, value]) => value != null);
  }
  const display = { eligible, hardware, candidates, ratio, fits, choose, duration, receipt };
  if (typeof module === 'object' && module.exports) module.exports = display;
  else globalThis.AgentXImageWorkshopDisplay = display;
})();
