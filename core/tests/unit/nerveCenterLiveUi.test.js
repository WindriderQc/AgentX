const fs = require('fs');
const path = require('path');
const vm = require('vm');

const root = path.join(__dirname, '../..');
const liveSource = fs.readFileSync(path.join(root, 'public/js/nerve-center-live.js'), 'utf8');
const modelSource = fs.readFileSync(path.join(root, 'public/js/nerve-center-model.js'), 'utf8');
const routingSource = fs.readFileSync(path.join(root, 'public/js/nerve-center-routing.js'), 'utf8');
const viewSource = fs.readFileSync(path.join(root, 'views/pages/nerve-center.ejs'), 'utf8');

const escapeHtml = value => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function sharedStub(fetchJson = async () => ({})) {
  return {
    fetchJson,
    escapeHtml,
    normalizeHostUrl: url => String(url || '').replace(/\/+$/, ''),
    shortModel: value => String(value),
    timeAgo: () => '5s ago',
    motionSafeScrollBehavior: () => 'auto',
    renderSectionLoading(body) { body.innerHTML = 'loading'; },
    renderSectionError(body, message) { body.innerHTML = `error: ${escapeHtml(message)}`; },
    finishSectionLoad() {},
    trackSectionFocus() {},
    restoreSectionFocus() {}
  };
}

function loadLive({ fetchJson, document = { getElementById: () => null }, controller } = {}) {
  const window = { NerveCenterShared: sharedStub(fetchJson), NerveCenter: controller };
  vm.runInNewContext(liveSource, { window, document, console, URL, Map, Set, Date, CSS: { escape: v => v } });
  return window.NerveCenterLive;
}

const BIG = 'http://10.0.0.10';
const SMALL = 'http://10.0.0.20';
const hosts = [
  { id: 'primary', name: 'BigBox', url: `${BIG}:11434`, residency: 'gpu', available: true },
  { id: 'secondary', name: 'SmallBox', url: `${SMALL}:11434`, residency: 'gpu', available: true },
  { id: 'big-cpu', name: 'BigBox CPU', url: `${BIG}:11435`, residency: 'cpu', available: true },
  { id: 'big-lane-a', name: 'BigBox lane a', url: `${BIG}:11437`, residency: 'gpu', available: false },
  { id: 'small-cpu', name: 'SmallBox CPU', url: `${SMALL}:11435`, residency: 'cpu', available: false }
];
const prefs = [
  { hostUrl: `${BIG}:11434`, pinnedModels: [{ model: 'main-model:q8' }, { model: 'embed-model' }],
    live: { runningModels: [{ name: 'embed-model', contextLength: 8192 }] } },
  { hostUrl: `${SMALL}:11434`, pinnedModels: [{ model: 'small-model' }],
    live: { runningModels: [{ name: 'small-model' }, { name: 'extra-model' }] } },
  { hostUrl: `${BIG}:11435`, pinnedModels: [{ model: 'cpu-model' }], live: { runningModels: [{ name: 'cpu-model' }] } }
];
const gpuRows = [
  { hostId: 'primary', gpus: [
    { index: 0, name: 'NVIDIA GeForce RTX 3090', utilization: 37, temperature: 61, powerDraw: 210, vramUsed: 20480, vramTotal: 24576 },
    { index: 1, name: 'NVIDIA GeForce RTX 3090', utilization: 0, temperature: 40, powerDraw: 25, vramUsed: 1024, vramTotal: 24576 }
  ], telemetry: { status: 'fresh', sampledAt: '2026-11-06T22:00:00Z' } },
  { hostId: 'secondary', gpus: [{ index: 0, name: 'GPU X', utilization: 3, vramUsed: 600, vramTotal: 16000 }],
    telemetry: { status: 'stale' } }
];
const topology = {
  configured: true, valid: true, activeMode: null,
  switch: { intendedMode: 'pooled', inProgress: null },
  groups: [{ id: 'big', modes: [
    { id: 'lanes', label: 'Two lanes', status: 'inactive', endpoints: [{ url: `${BIG}:11437` }] },
    { id: 'pooled', label: 'Pooled', status: 'inactive', endpoints: [{ url: `${BIG}:11434` }] }
  ] }]
};

describe('Nerve Center live machines', () => {
  test('opening recovery alerts reveals the collapsed section and does not close it on a second click', async () => {
    let collapsed = true;
    let click;
    const heading = { focus: jest.fn() };
    const section = { classList: { contains: name => name === 'collapsed' && collapsed }, querySelector: () => heading };
    const controller = { toggleSection: jest.fn(() => { collapsed = !collapsed; }) };
    const body = { innerHTML: '', querySelectorAll: selector => selector === '.nc-live-recovery-alerts'
      ? [{ addEventListener: (name, listener) => { expect(name).toBe('click'); click = listener; } }]
      : [] };
    const document = { getElementById: id => ({ sectionLiveBody: body, sectionHealth: section })[id] };
    const fetchJson = async url => url === '/api/ollama-hosts' ? { data: { hosts } }
      : url.endsWith('/runtime-coordination/active') ? { status: 'success',
        data: { inferences: [{ host: hosts[0].url, kind: 'pin-warm', quarantined: true }] } }
        : {};
    await loadLive({ fetchJson, document, controller }).loadLive();
    expect(body.innerHTML).toContain('class="nc-live-recovery-alerts" href="#sectionHealth"');
    click({ ctrlKey: true });
    expect(controller.toggleSection).not.toHaveBeenCalled();
    click({});
    click({});
    expect(controller.toggleSection).toHaveBeenCalledTimes(1);
    expect(controller.toggleSection).toHaveBeenCalledWith('sectionHealth');
    expect(collapsed).toBe(false);
    expect(heading.focus).toHaveBeenLastCalledWith({ preventScroll: true });
  });

  test('groups endpoints by machine address and names the machine after its GPU endpoint', () => {
    const live = loadLive();
    const machines = live.groupMachines({ hosts, prefs, gpuRows, topology });

    expect(machines.map(m => m.name)).toEqual(['BigBox', 'SmallBox']);
    const big = machines[0];
    expect(big.gpus).toHaveLength(2);
    expect(big.endpoints.map(e => [e.name, e.state])).toEqual([
      ['BigBox', 'up'], ['BigBox CPU', 'up'], ['BigBox lane a', 'parked']
    ]);
    expect(big.endpoints[0].missingPins).toEqual(['main-model:q8']);
    expect(big.endpoints[0].loaded).toEqual([{ name: 'embed-model', pinned: true, context: 8192 }]);
    expect(big.mode).toEqual({ label: 'Pooled', settled: false, switching: false });

    const small = machines[1];
    expect(small.endpoints.find(e => e.name === 'SmallBox CPU').state).toBe('down');
    expect(small.endpoints[0].loaded.map(m => m.pinned)).toEqual([true, false]);
  });

  test('parks nothing while a topology switch is in progress', () => {
    const live = loadLive();
    expect([...live.parkedUrls(topology)]).toEqual([`${BIG}:11437`]);
    expect([...live.parkedUrls({ ...topology, switch: { intendedMode: 'pooled', inProgress: { id: 'x' } } })]).toEqual([]);
    expect([...live.parkedUrls(null)]).toEqual([]);
  });

  test('lists what to check in plain words, once per cause', () => {
    const live = loadLive();
    const machines = live.groupMachines({ hosts, prefs, gpuRows, topology });
    const summary = live.statusSummary(machines);

    expect(summary.up).toBe(2);
    expect(summary.total).toBe(2);
    expect(summary.tone).toBe('attention');
    expect(summary.issues).toEqual([
      'BigBox: pin not loaded (main-model:q8)',
      'SmallBox: CPU unreachable',
      'SmallBox: GPU readings are stale'
    ]);
    expect(live.endpointLabel('BigBox', 'BigBox', 'gpu')).toBe('GPU engine');
    expect(live.endpointLabel('BigBox lane a', 'BigBox', 'gpu')).toBe('lane a');
  });

  test('places heavy work and Benchmark claims on the machines they hold', () => {
    const live = loadLive();
    const now = Date.parse('2026-11-06T22:50:00Z');
    const machines = live.groupMachines({ hosts, prefs, gpuRows, topology });
    const jobs = [
      { id: 'a', title: 'Open slot', state: 'reserved', hosts: [`${BIG}:11434`],
        reservation: { start: '2026-11-06T22:45:00Z', end: '2026-11-07T01:15:00Z' } },
      { id: 'b', title: 'Later', state: 'reserved', hosts: [`${BIG}:11435`, `${SMALL}:11434`],
        reservation: { start: '2026-11-07T04:35:00Z', end: '2026-11-07T04:45:00Z' } },
      { id: 'c', title: 'Waiting', state: 'requested', hosts: [`${BIG}:11434`] },
      { id: 'd', title: 'Done', state: 'completed', hosts: [`${BIG}:11434`] },
      { id: 'e', title: 'Running', state: 'running', hosts: [`${SMALL}:11434`] }
    ];
    const claims = [{ hostUrl: `${SMALL}:11434`, batchId: 'batch-1' }];

    const big = live.machineWork(machines[0], jobs, claims, now);
    expect(big.current.map(entry => [entry.job.id, entry.phase])).toEqual([['a', 'open']]);
    expect(big.next.job.id).toBe('b');
    expect(big.waiting).toBe(1);
    expect(big.claims).toEqual([]);

    const small = live.machineWork(machines[1], jobs, claims, now);
    expect(small.current.map(entry => [entry.job.id, entry.phase])).toEqual([['e', 'running']]);
    expect(small.claims).toEqual(claims);
    expect(live.jobPhase({ state: 'reserved', reservation: { start: '2026-11-06T20:00:00Z', end: '2026-11-06T21:00:00Z' } }, now)).toBe('expired');
  });

  test('reports pins unloaded under reserved work or a claim as held, not as a problem', () => {
    const live = loadLive();
    const now = Date.parse('2026-11-06T22:50:00Z');
    const withClaims = prefs.map(pref => ({ ...pref, benchmarkClaim: pref.hostUrl === `${SMALL}:11434`
      ? { batchId: null, owner: null } : null }));
    const machines = live.groupMachines({ hosts, prefs: withClaims, gpuRows, topology });
    const claims = [{ hostUrl: `${BIG}:11434`, batchId: 'b-1', owner: 'pilot', claimedAt: '2026-11-06T22:46:00Z', estimatedDurationMs: 3600000 }];
    const works = machines.map(m => live.machineWork(m, [], claims, now));

    expect(works[0].claims).toEqual(claims);
    expect(works[1].claims).toEqual([]);
    const summary = live.statusSummary(machines, works);
    expect(summary.issues).not.toContain('BigBox: pin not loaded (main-model:q8)');
    expect(summary.held).toEqual(['BigBox: reserved work holds it, pins unloaded until it ends']);
    expect(summary.issues.some(issue => issue.startsWith('BigBox'))).toBe(false);
  });

  test('shows GPU memory that another program holds, from fresh readings only', () => {
    const live = loadLive();
    const sized = prefs.map(pref => ({ ...pref, live: { runningModels: pref.live.runningModels
      .map(m => ({ ...m, sizeVram: 1024 * 1024 * 1024 })) } }));
    const [big, small] = live.groupMachines({ hosts, prefs: sized, gpuRows, topology });
    // BigBox: 21 GiB used on the GPUs, 1 GiB held by its GPU endpoint's models.
    expect(Math.round(live.vramOutsideOllamaMiB(big) / 1024)).toBe(20);
    // SmallBox readings are stale.
    expect(live.vramOutsideOllamaMiB(small)).toBe(0);
  });

  test('shows the machine processor and memory beside its GPUs', () => {
    const live = loadLive();
    const system = { ok: true, os: 'linux', cpuPct: 64.3, cores: 32, load1: 5.92, load5: 5.1, load15: 4.8,
      memoryTotalMiB: 65536, memoryAvailableMiB: 32768, swapUsedMiB: 512, uptimeSec: 266400 };
    const withSystem = gpuRows.map(row => row.hostId === 'primary' ? { ...row, system } : row);
    const [big, small] = live.groupMachines({ hosts, prefs, gpuRows: withSystem, topology });
    expect(big.system).toBe(system);
    expect(small.system).toBeNull();

    const html = live.renderMachineCard(big, { current: [], next: null, waiting: 0, claims: [] }, Date.now());
    expect(html).toContain('<strong>CPU</strong> <span class="nc-muted">32 threads</span>');
    expect(html).toContain('aria-label="Processor 64% busy"');
    expect(html).toContain('load 5.9 / 5.1 / 4.8');
    expect(html).toContain('up 3 d 2 h');
    expect(html).toContain('aria-label="Memory 50% used"');
    expect(html).toContain('32.0 / 64.0 GiB');
    expect(html).toContain('swap 0.5 GiB in use');

    // The first reading after a collector start has no processor share yet; Windows has no load average.
    const first = live.systemRows({ ok: true, os: 'windows', cpuPct: null, cores: 16, memoryTotalMiB: 32768, memoryAvailableMiB: null });
    expect(first).toContain('aria-label="Processor use not measured yet"');
    expect(first).not.toContain('load ');
    expect(first).toContain('aria-label="Memory use unknown"');
    expect(live.systemRows({ ok: false, error: 'Permission denied' })).toContain('Processor and memory readings unavailable');
    expect(live.systemRows(null)).toBe('');
    expect([live.uptimeText(1500), live.uptimeText(7200), live.uptimeText(266400)]).toEqual(['25 min', '2 h 0 min', '3 d 2 h']);
  });

  test('renders read-only machine cards, the queue and the status line', async () => {
    const responses = {
      '/api/ollama-hosts': { data: { hosts } },
      '/api/nerve-center/host-preferences': { data: prefs },
      '/api/nerve-center/inference/gpu-status': { data: gpuRows },
      '/api/nerve-center/runtime-topology': { status: 'success', data: topology },
      '/api/cluster/schedule/heavy-queue': { data: { available: true, jobs: [
        { id: 'r', title: 'Night <run>', state: 'reserved', hosts: [`${BIG}:11434`],
          reservation: { start: new Date(Date.now() + 3600000).toISOString(), end: new Date(Date.now() + 7200000).toISOString() } }
      ] } },
      '/api/nerve-center/inference-health': { data: { benchmarkClaims: [] } }
    };
    const body = { innerHTML: '', querySelectorAll: () => [] };
    const line = { innerHTML: '', className: '', textContent: '' };
    const document = { hidden: false, getElementById: id => (id === 'sectionLiveBody' ? body : id === 'ncStatusLine' ? line : null) };
    const fetchJson = jest.fn(async url => responses[url]);
    const live = loadLive({ fetchJson, document });

    await live.loadLive();

    expect(body.innerHTML).toContain('BigBox');
    expect(body.innerHTML).toContain('GPU 0');
    expect(body.innerHTML).toContain('37%');
    expect(body.innerHTML).toContain('VRAM 20.0 / 24.0 GiB');
    expect(body.innerHTML).toContain('parked');
    expect(body.innerHTML).toContain('Pin not loaded: main-model:q8');
    expect(body.innerHTML).toContain('Night &lt;run&gt;');
    expect(body.innerHTML).not.toContain('<run>');
    expect(body.innerHTML).toContain('Manage pins');
    expect(body.innerHTML).toContain('href="/automations?view=calendar"');
    expect(body.innerHTML).not.toMatch(/<select|<input/);
    expect(line.className).toBe('nc-status-line attention');
    expect(line.innerHTML).toContain('2/2 machines up');
    expect(fetchJson.mock.calls.every(([, options]) => options === undefined)).toBe(true);
  });

  test('shows a reachable endpoint held by Core without marking its sibling or a running inference as quarantined', async () => {
    const body = { innerHTML: '', querySelectorAll: () => [] };
    const line = { innerHTML: '', className: '' };
    const document = { getElementById: id => (id === 'sectionLiveBody' ? body : id === 'ncStatusLine' ? line : null) };
    let inferences = [
      { host: `${BIG}:11434/`, quarantined: true, active: false, kind: 'pin-warm', model: 'fixture<model>',
        heartbeatAt: '2026-11-06T22:00:00Z', generation: 'do-not-render' },
      { host: `${BIG}:11435`, quarantined: false, active: true, kind: 'chat', model: 'sibling' }
    ];
    const fetchJson = jest.fn(async url => {
      if (url === '/api/ollama-hosts') return { data: { hosts: [hosts[0], hosts[2]] } };
      if (url === '/api/nerve-center/host-preferences') return { data: prefs };
      if (url === '/api/nerve-center/runtime-coordination/active') {
        if (inferences === null) throw new Error('read unavailable');
        return { status: 'success', data: { inferences } };
      }
      return {};
    });
    const live = loadLive({ fetchJson, document });
    await live.loadLive();

    expect(line.innerHTML).toContain('1/1 machines up');
    expect(line.innerHTML).toContain('BigBox: AgentX recovery required (GPU engine)');
    expect(line.className).toBe('nc-status-line attention');
    expect(body.innerHTML.match(/<strong>AgentX recovery required<\/strong>/g)).toHaveLength(1);
    expect(body.innerHTML).toContain('Model warm-up did not report completion');
    expect(body.innerHTML).toContain('even if Ollama answers');
    expect(body.innerHTML).toContain('fixture&lt;model&gt;');
    expect(body.innerHTML).toContain('last seen');
    expect(body.innerHTML).not.toContain('fixture<model>');
    expect(body.innerHTML).not.toContain('do-not-render');
    expect(body.innerHTML).not.toContain('Pin not loaded: main-model:q8');
    expect(fetchJson.mock.calls.every(([, options]) => options === undefined)).toBe(true);

    inferences = [];
    await live.loadLive({ quiet: true });
    expect(body.innerHTML).not.toContain('AgentX recovery required');
    expect(body.innerHTML).toContain('Pin not loaded: main-model:q8');

    inferences = null;
    await live.loadLive({ quiet: true });
    expect(line.innerHTML).toContain('Could not check whether AgentX is holding any endpoints for recovery.');
    expect(line.innerHTML).not.toContain('everything runs as expected');
  });

  test('keeps the cards when optional sources fail and says so when the queue is unreadable', async () => {
    const body = { innerHTML: '', querySelectorAll: () => [] };
    const document = { getElementById: id => (id === 'sectionLiveBody' ? body : null) };
    const fetchJson = jest.fn(async url => {
      if (url === '/api/ollama-hosts') return { data: { hosts: hosts.slice(0, 2) } };
      throw new Error('down');
    });
    const live = loadLive({ fetchJson, document });

    await live.loadLive();

    expect(body.innerHTML).toContain('SmallBox');
    expect(body.innerHTML).toContain('No GPU readings');
    expect(body.innerHTML).toContain('The queue could not be read.');
  });
});

describe('Nerve Center page layout', () => {
  test('opens on the live machines and the principal model, before attention, settings and diagnostics', () => {
    const order = ['ncStatusLine', 'sectionLive', 'sectionModel', 'ncGroupAttention', 'sectionOpsWatch', 'sectionHealth',
      'ncGroupSettings', 'sectionCluster', 'sectionHosts', 'ncGroupDiagnostics', 'widgetHostsOnline', 'sectionRouting']
      .map(id => viewSource.indexOf(`id="${id}"`));
    expect(order.every(index => index > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(viewSource).not.toMatch(/<div class="nc-section [^"]*nc-detail-only" id="sectionModel"/);
  });

  test('loads the principal model and topology cards in their own section, not in routing', async () => {
    expect(routingSource).not.toContain('/api/nerve-center/principal-model');
    expect(routingSource).not.toContain('principalCard.build');

    const body = { innerHTML: '' };
    const principal = { build: jest.fn(() => '<div id="ncPrincipalCard"></div>'), attach: jest.fn(),
      summary: () => ({ title: 'Principal model: Standard', attention: true }) };
    const topologyCard = { build: jest.fn(() => '<div id="ncTopologyCard"></div>'), attach: jest.fn(),
      summary: () => ({ title: 'Runtime mode: Pooled', attention: false, switching: true }) };
    const responses = {
      '/api/nerve-center/principal-model': { status: 'success', data: { selected: 'standard' } },
      '/api/nerve-center/runtime-topology': { status: 'success', data: { configured: true } }
    };
    const window = {
      NerveCenterShared: sharedStub(async url => responses[url]),
      NerveCenterPrincipalModel: principal,
      NerveCenterRuntimeTopology: topologyCard,
      NerveCenterLive: { loadLive: jest.fn() }
    };
    const document = { getElementById: id => (id === 'sectionModelBody' ? body : null), querySelector: () => null, querySelectorAll: () => [] };
    vm.runInNewContext(modelSource, { window, document, console, URL });

    await window.NerveCenterModel.loadModel();

    expect(body.innerHTML).toContain('ncPrincipalCard');
    expect(body.innerHTML).toContain('ncTopologyCard');
    // Two icons, each popping its card.
    expect(body.innerHTML).toMatch(/class="nc-dock-btn principal attention" id="ncPrincipalToggle" popovertarget="ncPrincipalPop"/);
    expect(body.innerHTML).toMatch(/class="nc-dock-btn mode switching" id="ncTopologyToggle" popovertarget="ncTopologyPop"/);
    expect(body.innerHTML).toContain('aria-label="Runtime mode: Pooled"');
    expect(body.innerHTML.match(/popover="auto"/g)).toHaveLength(2);
    expect(principal.attach).toHaveBeenCalledWith({ selected: 'standard' }, expect.any(Function));
    const reload = principal.attach.mock.calls[0][1];
    await reload();
    expect(window.NerveCenterLive.loadLive).toHaveBeenCalledWith({ quiet: true });
  });

  test('places the principal panel in the card of the machine that hosts the principal model', () => {
    // A minimal element: enough for appendChild/removeChild/contains.
    const el = (id, extra = {}) => ({
      id, children: [], parentNode: null, hidden: false, dataset: {}, ...extra,
      appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.children.push(child); return child; },
      removeChild(child) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; },
      contains(node) { return node === this || this.children.some(c => c.contains && c.contains(node)); }
    });
    const section = el('sectionModel');
    const body = el('sectionModelBody');
    const panel = el('ncModelPanel');
    const input = el('principalSelect');
    panel.appendChild(input);
    body.appendChild(panel);
    const bigSlot = el('slot-big', { dataset: { modelSlot: '10.0.0.10' } });
    const smallSlot = el('slot-small', { dataset: { modelSlot: '10.0.0.20' } });
    let slots = [smallSlot, bigSlot];
    const byId = { sectionModel: section, sectionModelBody: body, ncModelPanel: panel };
    const document = { activeElement: null, getElementById: id => byId[id] || null, querySelector: () => null, querySelectorAll: () => slots };
    const window = { NerveCenterShared: sharedStub(), NerveCenterPrincipalModel: {}, NerveCenterRuntimeTopology: {} };
    vm.runInNewContext(modelSource, { window, document, console, URL });
    const model = window.NerveCenterModel;

    expect(model.place()).toBe(false);
    expect(panel.parentNode).toBe(body);
    expect(section.hidden).toBe(false);

    model.state.principal = { hostUrl: 'http://10.0.0.10:11434', selected: 'standard' };
    expect(model.principalAddress()).toBe('10.0.0.10');
    expect(model.place()).toBe(true);
    expect(panel.parentNode).toBe(bigSlot);
    expect(section.hidden).toBe(true);

    document.activeElement = input;
    expect(model.holdsFocus()).toBe(true);
    document.activeElement = null;

    model.detach();
    slots = [];
    expect(model.place()).toBe(false);
    expect(panel.parentNode).toBe(body);
    expect(section.hidden).toBe(false);
  });

  test('each machine card names its main pin, and the principal host its principal model', () => {
    const window = { NerveCenterShared: sharedStub(), NerveCenterModel: { state: { principal: {
      hostUrl: `${BIG}:11434`, selected: 'standard', model: 'main-model:q8', options: [{ value: 'standard', label: 'Standard' }]
    } } } };
    vm.runInNewContext(liveSource, { window, document: { getElementById: () => null }, console, URL, Map, Set, Date, CSS: { escape: v => v } });
    const live = window.NerveCenterLive;
    const machines = live.groupMachines({ hosts, prefs, gpuRows, topology });
    const big = live.renderMachineCard(machines[0], { current: [], next: null, waiting: 0, claims: [] }, Date.now());
    const small = live.renderMachineCard(machines[1], { current: [], next: null, waiting: 0, claims: [] }, Date.now());
    expect(big).toContain('Principal model: Standard · main-model:q8');
    expect(big).toContain('data-model-slot="10.0.0.10"');
    expect(small).toContain('Main pin: <span class="nc-live-mode">small-model</span>');
  });

  test('a detached principal panel is found again: a live refresh never loses it', async () => {
    const el = (id, extra = {}) => ({
      id, children: [], parentNode: null, hidden: false, dataset: {}, ...extra,
      appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.children.push(child); return child; },
      removeChild(child) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; },
      contains(node) { return node === this || this.children.some(c => c.contains && c.contains(node)); }
    });
    const section = el('sectionModel');
    const body = el('sectionModelBody');
    Object.defineProperty(body, 'innerHTML', {
      get() { return ''; },
      set(html) { this.children.slice().forEach(c => this.removeChild(c)); if (html.includes('id="ncModelPanel"')) this.appendChild(el('ncModelPanel')); }
    });
    const slot = el('slot', { dataset: { modelSlot: '10.0.0.10' } });
    // Like the browser: only attached elements are found by id.
    const find = (node, id) => (node.id === id ? node : node.children.reduce((hit, c) => hit || find(c, id), null));
    const document = {
      activeElement: null, querySelector: () => null, querySelectorAll: () => [slot],
      getElementById: id => (id === 'sectionModel' ? section : find(body, id) || find(slot, id))
    };
    const window = {
      NerveCenterShared: sharedStub(async url => (url.includes('principal-model')
        ? { status: 'success', data: { hostUrl: 'http://10.0.0.10:11434', selected: 'standard' } } : null)),
      NerveCenterPrincipalModel: { build: () => '', attach: () => {} },
      NerveCenterRuntimeTopology: { build: () => '' }
    };
    vm.runInNewContext(modelSource, { window, document, console, URL });
    await window.NerveCenterModel.loadModel();
    const panel = slot.children[0];
    expect(panel && panel.id).toBe('ncModelPanel');
    expect(section.hidden).toBe(true);

    window.NerveCenterModel.detach();
    expect(document.getElementById('ncModelPanel')).toBeNull();
    expect(window.NerveCenterModel.place()).toBe(true);
    expect(slot.children[0]).toBe(panel);
  });

  test('the dock refreshes in place once stale, never while a card is open or a switch runs', async () => {
    const el = (id, extra = {}) => ({
      id, children: [], parentNode: null, hidden: false, dataset: {}, ...extra,
      appendChild(child) { if (child.parentNode) child.parentNode.removeChild(child); child.parentNode = this; this.children.push(child); return child; },
      removeChild(child) { this.children = this.children.filter(c => c !== child); child.parentNode = null; return child; },
      replaceWith(next) { const parent = this.parentNode; parent.children[parent.children.indexOf(this)] = next; next.parentNode = parent; this.parentNode = null; },
      contains(node) { return node === this || this.children.some(c => c.contains && c.contains(node)); }
    });
    const panelFrom = html => (html.includes('id="ncModelPanel"') ? el('ncModelPanel', { html }) : null);
    const section = el('sectionModel');
    const body = el('sectionModelBody');
    Object.defineProperty(body, 'innerHTML', {
      get() { return ''; },
      set(html) { this.children.slice().forEach(c => this.removeChild(c)); const panel = panelFrom(html); if (panel) this.appendChild(panel); }
    });
    const slot = el('slot', { dataset: { modelSlot: '10.0.0.10' } });
    const find = (node, id) => (node.id === id ? node : node.children.reduce((hit, c) => hit || find(c, id), null));
    const document = {
      activeElement: null, querySelector: () => null, querySelectorAll: () => [slot],
      getElementById: id => (id === 'sectionModel' ? section : find(body, id) || find(slot, id)),
      createElement: () => { const holder = { firstElementChild: null }; Object.defineProperty(holder, 'innerHTML', { set(html) { holder.firstElementChild = panelFrom(html); } }); return holder; }
    };
    let selected = 'standard';
    let principalReads = 0;
    let switching = false;
    const window = {
      NerveCenterShared: sharedStub(async url => {
        if (!url.includes('principal-model')) return { status: 'success', data: { configured: true } };
        principalReads += 1;
        return { status: 'success', data: { hostUrl: 'http://10.0.0.10:11434', selected } };
      }),
      NerveCenterPrincipalModel: { build: () => '', attach: jest.fn(), summary: p => ({ title: `Principal model: ${p.selected}` }) },
      NerveCenterRuntimeTopology: { build: () => '', attach: jest.fn(), summary: () => ({ title: 'Runtime mode', switching }) }
    };
    vm.runInNewContext(modelSource, { window, document, console, URL, Date });
    const model = window.NerveCenterModel;
    await model.loadModel();
    const first = slot.children[0];
    expect(principalReads).toBe(1);

    // Fresh data is kept.
    expect(await model.refresh()).toBe(false);
    expect(principalReads).toBe(1);

    const later = Date.now() + 61000;
    // An open card or a running switch keeps the dock as it is.
    first.querySelector = () => ({ id: 'ncPrincipalPop' });
    expect(await model.refresh({ now: later })).toBe(false);
    delete first.querySelector;
    switching = true;
    expect(await model.refresh({ now: later })).toBe(false);
    switching = false;
    expect(principalReads).toBe(1);

    selected = 'abliterated';
    expect(await model.refresh({ now: later })).toBe(true);
    expect(principalReads).toBe(2);
    expect(slot.children[0]).not.toBe(first);
    expect(slot.children[0].html).toContain('Principal model: abliterated');
    expect(model.state.principal.selected).toBe('abliterated');
    expect(window.NerveCenterPrincipalModel.attach).toHaveBeenCalledTimes(2);
  });
});

