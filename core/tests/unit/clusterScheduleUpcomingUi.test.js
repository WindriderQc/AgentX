const fs = require('fs');
const path = require('path');
const vm = require('vm');
const upcoming = require('../../public/js/cluster-schedule-upcoming.js');
const headline = require('../../public/js/cluster-schedule-headline.js');

const root = path.resolve(__dirname, '../..');
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8');

function slot(start, durationMs = 60_000) {
  return {
    start: new Date(start).toISOString(),
    end: new Date(start + durationMs).toISOString()
  };
}

function frequentEntry({
  id = 'gmail-triage',
  name = 'Gmail triage',
  start = Date.parse('2026-08-28T00:00:00.000Z'),
  count = 20,
  intervalMs = 5 * 60_000
} = {}) {
  return {
    id,
    name,
    source: 'agentx-system',
    taskType: 'sync',
    scheduleType: 'cron',
    host: null,
    slots: Array.from({ length: count }, (_, index) => slot(start + index * intervalMs))
  };
}

function loadClusterScheduleContext() {
  const elements = new Map();
  const document = {
    addEventListener: jest.fn(),
    querySelectorAll: jest.fn(() => []),
    querySelector: jest.fn(() => null),
    getElementById: jest.fn(id => {
      if (!elements.has(id)) {
        elements.set(id, {
          innerHTML: '',
          style: {},
          setAttribute: jest.fn(),
          classList: { add: jest.fn(), remove: jest.fn(), toggle: jest.fn(), contains: jest.fn() }
        });
      }
      return elements.get(id);
    })
  };
  const window = {
    ClusterScheduleDate: {
      browserTimeZone: () => 'UTC',
      localDateKey: () => '2026-08-28',
      isToday: () => true,
      formatCalendarDate: value => value,
      describeCalendarDate: value => ({ label: value }),
      addCalendarDays: value => value
    },
    ClusterScheduleUpcoming: upcoming,
    ClusterScheduleHeadline: headline,
    AgentXUtils: { escapeHtml: value => String(value) },
    addEventListener: jest.fn(),
    innerWidth: 1280,
    innerHeight: 720
  };
  const context = vm.createContext({
    window,
    document,
    console,
    fetch: jest.fn(),
    setInterval: jest.fn(),
    clearInterval: jest.fn()
  });
  vm.runInContext(read('public/js/cluster-schedule.js'), context);
  vm.runInContext(read('public/js/cluster-schedule-attention.js'), context);
  vm.runInContext(read('public/js/cluster-schedule-actual.js'), context);
  vm.runInContext(read('public/js/cluster-schedule-services.js'), context);
  return { context, elements };
}

describe('Cluster Schedule upcoming-task projection', () => {
  test('collapses a frequent job to its next fire and remaining occurrence count', () => {
    const now = Date.parse('2026-08-28T00:02:00.000Z');
    const frequent = frequentEntry();
    const separate = {
      id: 'benchmark-daily',
      name: 'Daily benchmark',
      source: 'agentx',
      taskType: 'benchmark',
      scheduleType: 'cron',
      slots: [slot(Date.parse('2026-08-28T00:03:00.000Z'))]
    };

    const result = upcoming.buildUpcomingTasks([frequent, separate], {
      now,
      todaySelected: true,
      formatTime: value => value
    });

    expect(result.map(item => item.name)).toEqual(['Daily benchmark', 'Gmail triage']);
    const gmail = result.find(item => item.id.startsWith('gmail-triage-'));
    expect(result.filter(item => item.name === 'Gmail triage')).toHaveLength(1);
    expect(gmail).toMatchObject({
      nextRun: '2026-08-28T00:05:00.000Z',
      intervalMs: 5 * 60_000,
      collapsedOccurrences: true,
      occurrenceCount: 19,
      occurrenceLabel: '19 remaining today',
      displayMode: 'countdown'
    });
  });

  test('keeps distinct frequent jobs separate even when their display names match', () => {
    const result = upcoming.buildUpcomingTasks([
      frequentEntry({ id: 'gmail-personal' }),
      frequentEntry({ id: 'gmail-work' })
    ], {
      now: Date.parse('2026-08-27T23:59:00.000Z'),
      todaySelected: true
    });

    expect(result).toHaveLength(2);
    expect(result.map(item => item.id)).toEqual(expect.arrayContaining([
      expect.stringContaining('gmail-personal-'),
      expect.stringContaining('gmail-work-')
    ]));
  });

  test('does not collapse ordinary low-frequency occurrences', () => {
    const result = upcoming.buildUpcomingTasks([{
      id: 'twice-daily',
      name: 'Twice daily review',
      scheduleType: 'cron',
      taskType: 'maintenance',
      slots: [
        slot(Date.parse('2026-08-28T09:00:00.000Z')),
        slot(Date.parse('2026-08-28T17:00:00.000Z'))
      ]
    }], {
      now: Date.parse('2026-08-28T08:00:00.000Z'),
      todaySelected: true
    });

    expect(result).toHaveLength(2);
    expect(result.every(item => item.collapsedOccurrences === false)).toBe(true);
  });

  test('preserves selected future-day clock display while collapsing recurrence rows', () => {
    const futureStart = Date.parse('2026-08-29T10:00:00.000Z');
    const result = upcoming.buildUpcomingTasks([
      frequentEntry({ start: futureStart, count: 13 })
    ], {
      now: Date.parse('2026-08-28T12:00:00.000Z'),
      todaySelected: false,
      formatTime: value => `clock:${value}`
    });

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      nextRun: '2026-08-29T10:00:00.000Z',
      displayMode: 'time',
      displayText: 'clock:2026-08-29T10:00:00.000Z',
      occurrenceCount: 13,
      occurrenceLabel: '13 on selected day'
    });
  });

  test('never lists finished occurrences, even when a past day is selected', () => {
    const result = upcoming.buildUpcomingTasks([{
      id: 'nightly',
      name: 'Nightly benchmark',
      scheduleType: 'cron',
      taskType: 'benchmark',
      slots: [slot(Date.parse('2026-08-27T02:00:00.000Z'), 7_200_000)]
    }], {
      now: Date.parse('2026-08-28T12:00:00.000Z'),
      todaySelected: false
    });

    expect(result).toEqual([]);
  });

  test('marks an occurrence inside its window as planned, never as running', () => {
    const [task] = upcoming.buildUpcomingTasks([{
      id: 'nightly',
      name: 'Nightly benchmark',
      scheduleType: 'cron',
      taskType: 'benchmark',
      slots: [slot(Date.parse('2026-08-28T02:00:00.000Z'), 7_200_000)]
    }], {
      now: Date.parse('2026-08-28T02:30:00.000Z'),
      todaySelected: true
    });

    expect(task).toMatchObject({ inPlannedWindow: true, msFromNow: 0 });
    expect(task).not.toHaveProperty('running');
  });

  test('reports overdue only from recorded run evidence older than a past start', () => {
    const now = Date.parse('2026-08-28T12:00:00.000Z');
    const daily = (overrides) => ({
      id: 'backup',
      name: 'Mongo backup',
      slots: [slot(Date.parse('2026-08-28T03:00:00.000Z'))],
      ...overrides
    });

    expect(upcoming.findOverdueEntries([daily({ lastRun: null })], { now })).toEqual([]);
    expect(upcoming.findOverdueEntries([daily({ lastRun: '2026-08-28T03:00:05.000Z' })], { now })).toEqual([]);
    expect(upcoming.findOverdueEntries([daily({ lastRun: '2026-08-27T03:00:05.000Z' })], { now })).toEqual([
      {
        id: 'backup',
        name: 'Mongo backup',
        expectedAt: '2026-08-28T03:00:00.000Z',
        lastRun: '2026-08-27T03:00:05.000Z'
      }
    ]);
    expect(upcoming.findOverdueEntries([daily({ lastRun: '2026-08-27T03:00:05.000Z' })], {
      now: Date.parse('2026-08-28T03:05:00.000Z')
    })).toEqual([]);
    expect(upcoming.findOverdueEntries([{
      id: 'watch',
      name: 'Ops watch',
      lastRun: '2026-08-20T00:00:00.000Z',
      slots: [{ start: '2026-08-28T00:00:00.000Z', end: '2026-08-29T00:00:00.000Z', continuous: true }]
    }], { now })).toEqual([]);
  });

  test('derives cadence from chronological starts even if slots arrive unsorted', () => {
    const base = Date.parse('2026-08-28T10:00:00.000Z');
    const entry = frequentEntry({ count: 0 });
    entry.slots = [slot(base + 10 * 60_000), slot(base), slot(base + 5 * 60_000)];
    expect(upcoming.deriveIntervalMs(entry, entry.slots[0])).toBe(5 * 60_000);
  });
});

describe('Cluster Schedule evidence presentation', () => {
  test('reads each canonical host identity by its stable grid key', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const primary = new Array(24).fill(null);
    const secondary = new Array(24).fill(null);
    primary[4] = 12;
    secondary[5] = 37;
    const render = vm.runInContext('renderUtilHeatmap', context);

    expect(render(container, {
      hosts: [
        { key: 'primary', displayName: 'GPU One', role: 'primary', ip: '192.0.2.10', url: 'http://192.0.2.10:11434' },
        { key: 'secondary', displayName: 'GPU Two', role: 'secondary', ip: '192.0.2.11', url: 'http://192.0.2.11:11434' }
      ],
      days: ['2026-08-28'],
      grid: { primary: [primary], secondary: [secondary] }
    })).toBe(true);

    const html = container.innerHTML;
    expect(html).toContain('GPU One');
    expect(html).toContain('GPU Two');
    expect(html).not.toContain('[object Object]');
    const [one, two] = html.split('GPU Two');
    expect(one).toContain('04:00 — 12% utilization');
    expect(one).not.toContain('37% utilization');
    expect(two).toContain('05:00 — 37% utilization');
    expect(two).not.toContain('12% utilization');
  });

  test('renders repeated identities once and distinguishes endpoints on the same machine', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const gpu = { key: 'gpu', displayName: 'Inference', role: 'gpu', ip: '192.0.2.10', url: 'http://192.0.2.10:11434' };
    const cpu = { ...gpu, key: 'cpu', role: 'cpu', url: 'http://192.0.2.10:11435' };
    const values = new Array(24).fill(null);
    values[4] = 0;
    const render = vm.runInContext('renderUtilHeatmap', context);

    expect(render(container, {
      hosts: [gpu, gpu, cpu, 'legacy', 'legacy'],
      days: ['2026-08-28'],
      grid: { gpu: [values], cpu: [values], legacy: [values] }
    })).toBe(true);

    expect(container.innerHTML.match(/class="cs-util-grid"/g)).toHaveLength(3);
    expect(container.innerHTML).toContain('192.0.2.10:11434');
    expect(container.innerHTML).toContain('192.0.2.10:11435');
  });

  test('keeps canonical hosts without evidence out of the measured heatmaps', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const values = new Array(24).fill(null);
    values[4] = 0;
    const render = vm.runInContext('renderUtilHeatmap', context);

    expect(render(container, {
      hosts: [
        { key: 'measured', displayName: 'Measured host' },
        { key: 'unobserved', displayName: 'Unobserved host' }
      ],
      days: ['2026-08-28'],
      grid: { measured: [values], unobserved: [new Array(24).fill(null)] }
    })).toBe(true);
    expect(container.innerHTML).toContain('Measured host');
    expect(container.innerHTML).not.toContain('Unobserved host');
    expect(container.innerHTML).toContain('04:00 — 0% utilization');
  });

  test('treats an all-null utilization grid as unobserved rather than zero percent', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const render = vm.runInContext('renderUtilHeatmap', context);
    const observed = render(container, {
      hosts: ['gpu-a'],
      days: ['2026-08-28'],
      grid: { 'gpu-a': [new Array(24).fill(null)] }
    });

    expect(observed).toBe(false);
    expect(container.innerHTML).toContain('No GPU usage measured');
    expect(container.innerHTML).toContain('unknown, not zero');
  });

  test('distinguishes observed zero utilization from hours without evidence', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const values = new Array(24).fill(null);
    values[4] = 0;
    const render = vm.runInContext('renderUtilHeatmap', context);
    const observed = render(container, {
      hosts: ['gpu-a'],
      days: ['2026-08-28'],
      grid: { 'gpu-a': [values] }
    });

    expect(observed).toBe(true);
    expect(container.innerHTML).toContain('04:00 — 0% utilization');
    expect(container.innerHTML).toContain('00:00 — not measured');
  });

  test('reads measured hours from the host identity keys returned by the API', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const values = new Array(24).fill(null);
    values[4] = 37;
    const render = vm.runInContext('renderUtilHeatmap', context);
    expect(render(container, {
      hosts: [{ key: 'primary', displayName: 'Host A' }],
      days: ['2026-08-28'],
      grid: { primary: [values] }
    })).toBe(true);
    expect(container.innerHTML).toContain('Host A');
    expect(container.innerHTML).toContain('04:00 — 37% utilization');
  });

  test('keeps countdown element ids attached to their tasks after section grouping', () => {
    const { context } = loadClusterScheduleContext();
    context.testTasks = [
      { name: 'Tick', source: 'agentx-system', taskType: 'monitoring',
        scheduleType: 'interval', intervalMs: 15 * 60_000, msFromNow: 60_000 },
      { name: 'Daily review', source: 'agentx-system', taskType: 'maintenance',
        scheduleType: 'cron', dailyCount: 1, msFromNow: 3_600_000 }
    ];
    vm.runInContext('nextTasksData = testTasks', context);
    const container = { innerHTML: '' };
    vm.runInContext('renderNextTasks', context)(container);
    expect(container.innerHTML).toMatch(/Daily review[\s\S]*countdown-1/);
    expect(container.innerHTML).toMatch(/Tick[\s\S]*countdown-0/);
  });

  test('labels a reached planned window without claiming the job is running', () => {
    const { context } = loadClusterScheduleContext();
    const now = Date.parse('2026-08-28T02:30:00.000Z');
    const entry = (id, start, durationMs, extra) => ({ id, name: id, source: 'agentx', taskType: 'benchmark',
      scheduleType: 'cron', slots: [slot(Date.parse(start), durationMs)], ...extra });
    const entries = [
      entry('finished', '2026-08-28T01:00:00.000Z', 60_000),
      // A recorded run and a host do not prove that this occurrence is executing.
      entry('current', '2026-08-28T02:00:00.000Z', 7_200_000, { lastRun: '2026-08-28T02:00:05.000Z', host: 'gpu-a' }),
      entry('future', '2026-08-28T02:35:00.000Z', 60_000),
      frequentEntry({ id: 'recurring', name: 'recurring', start: Date.parse('2026-08-28T02:30:00.000Z') })
    ];
    context.testTasks = upcoming.buildUpcomingTasks(entries, { now, todaySelected: true });
    const labels = vm.runInContext('testTasks.map(task => [task.name, formatUpcomingDisplay(task)])', context);

    expect(Object.fromEntries(labels)).toEqual({ current: 'Planned now', recurring: 'Planned now', future: '5m 0s' });
    vm.runInContext('nextTasksData = testTasks', context);
    const container = { innerHTML: '' };
    vm.runInContext('renderNextTasks', context)(container);
    expect(container.innerHTML).not.toMatch(/running/i);
    expect(container.innerHTML).toContain('20 remaining today');
  });

  test('keeps a selected future date on its clock time', () => {
    const { context } = loadClusterScheduleContext();
    context.testTasks = upcoming.buildUpcomingTasks([frequentEntry({ start: Date.parse('2026-08-29T10:00:00.000Z'), count: 1 })], {
      now: Date.parse('2026-08-28T12:00:00.000Z'), todaySelected: false, formatTime: () => '10:00'
    });

    expect(vm.runInContext('formatUpcomingDisplay(testTasks[0])', context)).toBe('10:00');
    expect(vm.runInContext('formatUpcomingDisplay(testTasks[0], 3_600_000)', context)).toBe('10:00');
  });

  test('moves a countdown across its planned start between two polls', () => {
    const { context } = loadClusterScheduleContext();
    let clock = Date.parse('2026-08-28T02:00:00.000Z');
    const cell = { textContent: '' };
    context.document.getElementById = id => (id === 'countdown-0' ? cell : null);
    context.testClock = () => clock;
    context.testTasks = upcoming.buildUpcomingTasks([frequentEntry({ start: clock + 5_000, count: 1 })], {
      now: clock, todaySelected: true
    });
    vm.runInContext('Date.now = testClock; nextTasksData = testTasks; startCountdown()', context);
    const tick = context.setInterval.mock.calls.at(-1)[0];

    clock += 4_000; tick();
    expect(cell.textContent).toBe('1s');
    clock += 1_000; tick();
    expect(cell.textContent).toBe('Planned now');
    clock += 30_000; tick();
    expect(cell.textContent).toBe('Planned now');
  });

  test('uses an evidence-empty state for actual-vs-planned and retains measured zero', () => {
    const { context } = loadClusterScheduleContext();
    const render = vm.runInContext('renderActualVsPlanned', context);
    const emptyContainer = { innerHTML: '' };
    render(emptyContainer, { planned: [], actualByHost: { 'gpu-a': [] } });
    expect(emptyContainer.innerHTML).toContain('No GPU jobs assigned to a host and no measured usage');

    const measuredContainer = { innerHTML: '' };
    render(measuredContainer, {
      planned: [],
      actualByHost: {
        'gpu-a': [{ hour: 4, utilizationPct: 0, totalCalls: 1 }]
      }
    });
    expect(measuredContainer.innerHTML).toContain('gpu-a');
    expect(measuredContainer.innerHTML).toContain('04:00 actual 0% (1 call)');
  });

  test('prints measured percentages in heatmap cells and fills them like the legend', () => {
    const { context } = loadClusterScheduleContext();
    const values = new Array(24).fill(null);
    values[4] = 37;
    const container = { innerHTML: '' };
    vm.runInContext('renderUtilHeatmap', context)(container, {
      hosts: ['gpu-a'], days: ['2026-08-28'], grid: { 'gpu-a': [values] }
    });
    const fill = vm.runInContext('utilCellBackground(37)', context);

    expect(container.innerHTML).toMatch(new RegExp(`background:${fill.replace(/[()]/g, '\\$&')}"[^>]*>37<`));
    expect(container.innerHTML).toContain('aria-label="2026-08-28 04:00 — 37% utilization"');
  });

  test('turns proxy pages and network failures into readable errors', async () => {
    const { context } = loadClusterScheduleContext();
    const fetchJSON = vm.runInContext('fetchJSON', context);

    context.fetch = jest.fn(async () => ({ status: 502, json: async () => { throw new SyntaxError('Unexpected token <'); } }));
    vm.runInContext('fetch = this.fetch', context);
    await expect(fetchJSON('/x')).rejects.toThrow('Server returned HTTP 502');

    context.fetch = jest.fn(async () => { throw new TypeError('Failed to fetch'); });
    vm.runInContext('fetch = this.fetch', context);
    await expect(fetchJSON('/x')).rejects.toThrow('Core is unreachable');

    context.fetch = jest.fn(async () => ({ status: 500, json: async () => ({ status: 'error', error: 'Mongo down' }) }));
    vm.runInContext('fetch = this.fetch', context);
    await expect(fetchJSON('/x')).rejects.toThrow('Mongo down');
    expect(vm.runInContext('failedRequests', context)).toBe(3);
  });

  test('formats every clock time in one English 24-hour format', () => {
    const { context } = loadClusterScheduleContext();
    context.testDate = new Date(2026, 7, 28, 22, 5, 9);
    expect(vm.runInContext('formatTime(testDate)', context)).toBe('22:05');
    expect(vm.runInContext('formatClockTime(testDate)', context)).toBe('22:05');
    expect(vm.runInContext('formatEvidenceTime(testDate)', context)).toBe('Aug 28, 2026, 22:05:09');
  });

  test('draws a planned slot that ends at midnight to the end of the track', () => {
    const { context } = loadClusterScheduleContext();
    const container = { innerHTML: '' };
    const start = new Date(2026, 7, 28, 23, 0);
    const end = new Date(2026, 7, 29, 0, 0);
    vm.runInContext('renderActualVsPlanned', context)(container, {
      planned: [{ hostName: 'gpu-a', tasks: [{ name: 'Late job', model: 'm', taskType: 'benchmark',
        slots: [{ start: start.toISOString(), end: end.toISOString() }] }] }],
      actualByHost: {}
    });

    expect(container.innerHTML).toContain('left:95.83%;width:4.17%');
  });

  test('shows only declared assignments as host evidence in the legend', () => {
    const { context, elements } = loadClusterScheduleContext();
    const render = vm.runInContext('renderLegend', context);
    render([
      { name: 'Bound job', host: 'gpu-a', source: 'agentx' },
      { name: 'Shared job', host: null, source: 'agentx-system' },
      { name: 'Undeclared job', host: 'unassigned', source: 'agentx-system' }
    ]);
    const html = elements.get('legend').innerHTML;

    expect(html).toContain('Jobs per host');
    expect(html).toContain('gpu-a');
    expect(html).toContain('2 scheduled jobs have no assigned host.');
    expect(html).not.toContain('>No host assigned<');
  });

  test('lists each overflowing job set once with its window count, and no projection-only overdue', () => {
    const { context, elements } = loadClusterScheduleContext();
    context.testConflicts = Array.from({ length: 6 }, (_, index) => ({
      hostId: 'gpu-b',
      capacityVramMb: 24576,
      requiredVramMb: 26624,
      tasks: [
        { name: 'Voice model', resident: true },
        { name: index % 2 ? 'Doc re-embed' : 'RAG ingestion', resident: false },
        { name: index % 2 ? 'RAG ingestion' : 'Doc re-embed', resident: false }
      ]
    }));
    context.testHosts = [
      { id: 'gpu-a', name: 'GPU A', status: 'online' },
      { id: 'gpu-b', name: 'GPU B', status: 'unreachable' }
    ];
    vm.runInContext(`
      conflictsData = testConflicts;
      liveHostsData = testHosts;
      nextTasksData = [{ name: 'Planned job', msFromNow: 0, inPlannedWindow: true }];
      overdueData = [];
    `, context);
    vm.runInContext('renderAttention', context)();
    const html = elements.get('attentionList').innerHTML;

    expect(html.match(/VRAM overflow/g)).toHaveLength(1);
    expect(html).toContain('Doc re-embed + RAG ingestion with resident Voice model need 26.0 GB of 24.0 GB on GPU B (6 windows)');
    expect(html).toContain('GPU B unreachable');
    expect(html).not.toContain('GPU A unreachable');
    expect(html).not.toContain('overdue');
  });

  test('shows overdue entries with the expected time and last recorded run', () => {
    const { context, elements } = loadClusterScheduleContext();
    vm.runInContext(`
      conflictsData = [];
      liveHostsData = [];
      overdueData = [{ name: 'Mongo backup', expectedAt: '2026-08-28T03:00:00.000Z', lastRun: '2026-08-27T03:00:05.000Z' }];
    `, context);
    vm.runInContext('renderAttention', context)();
    const html = elements.get('attentionList').innerHTML;

    expect(html).toContain('Mongo backup overdue');
    expect(html).toContain('last recorded run');
  });

  test('follows midnight while watching today and leaves another selected day alone', () => {
    const { context } = loadClusterScheduleContext();
    let today = '2026-08-28';
    context.window.ClusterScheduleDate.localDateKey = () => today;
    context.window.ClusterScheduleDate.isToday = key => key === today;
    vm.runInContext('loadTimeline = () => { timelineReloads += 1; }; loadConflicts = () => {}; updateDateLabel = () => {}; var timelineReloads = 0;', context);
    const refresh = vm.runInContext('refreshTimelineClock', context);

    today = '2026-08-29';
    refresh();
    expect(vm.runInContext('currentDate', context)).toBe('2026-08-29');
    expect(vm.runInContext('timelineReloads', context)).toBe(1);

    vm.runInContext("currentDate = '2026-08-20'", context);
    refresh();
    expect(vm.runInContext('currentDate', context)).toBe('2026-08-20');
    expect(vm.runInContext('timelineReloads', context)).toBe(1);
  });

  test('loads the upcoming projection before the dashboard controller', () => {
    const app = require('../../routes/automations').resourceScripts;
    const routeBlock = app;

    expect(routeBlock.indexOf('/js/cluster-schedule-upcoming.js'))
      .toBeLessThan(routeBlock.indexOf('/js/cluster-schedule.js'));
  });
});


test('conditional checks do not invent a missed transfer when their native next check is still in the future', () => {
  const projection = require('../../public/js/cluster-schedule-upcoming');
  const now = Date.parse('2026-10-14T12:00:00Z');
  const entry = {id: 'archive', name: 'Archive', lastRun: '2026-10-13T12:00:00Z', scheduleType: 'interval', intervalMs: 900000,
    slots: [{start: '2026-10-14T11:00:00Z', end: '2026-10-14T11:01:00Z'}],
    metadata: {gateType: 'snapshot', sourceAuthority: 'native-operations-supervisor', state: 'completed', nextRunAtMs: now + 900000}};
  expect(projection.findOverdueEntries([entry], {now})).toEqual([]);
  expect(projection.getCadenceLabel(entry)).toContain('Vérif.');
  expect(projection.findOverdueEntries([{...entry, metadata: {...entry.metadata, state: 'unknown'}}], {now})).toHaveLength(1);
});
