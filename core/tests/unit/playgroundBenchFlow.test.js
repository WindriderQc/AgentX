'use strict';

const fs = require('fs');
const path = require('path');
const ejs = require('ejs');

const bench = require('../../public/js/chat/playground-bench.js');
const flow = require('../../public/js/chat/playground-flow.js');
const root = path.resolve(__dirname, '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const render = profile => ejs.renderFile(path.join(root, 'views/pages/chat.ejs'), { agentxProfile: profile });

describe('Playground test bench', () => {
  test('one route choice covers the routed modes and the explicit hosts', () => {
    const groups = bench.routeGroups([
      { value: '', label: 'Loading hosts…' },
      { value: 'http://a.invalid', label: '✗ Alpha CPU (http://a.invalid) [1 model]' },
      { value: 'http://b.invalid', label: '✓ Beta CPU (http://b.invalid) [2 models]' },
      { value: 'openclaw', label: 'External runtime' }
    ], [{ name: 'Lab', agentId: 'lab' }]);
    expect(groups.map(group => group.label)).toEqual(['AgentX Core router', 'Ollama host', 'External agent']);
    expect(groups[0].options.map(option => option.value)).toEqual(['mode:quick', 'mode:standard', 'mode:deep']);
    expect(groups[1].options.map(option => option.label)).toEqual(['✗ Alpha CPU [1 model]', '✓ Beta CPU [2 models]']);
    expect(groups[2].options).toContainEqual({ value: 'openclaw:agent:lab', label: 'OpenClaw · Lab' });
    expect(groups[2].options.at(-1)).toMatchObject({ disabled: true });
    expect(bench.routeChange('openclaw:agent:lab')).toEqual({ mode: 'manual', host: 'openclaw', model: 'openclaw:agent:lab' });
    expect(bench.routeGroups([])[2].options.every(item => item.disabled)).toBe(true);
  });

  test('authorized Hermes choices use their native profile IDs', () => {
    const group = bench.routeGroups([], [], '', [{ agentId: 'lab', name: 'Lab' }])[2];
    expect(group.options).toContainEqual({ value: 'hermes:agent:lab', label: 'Hermes · Lab' });
    expect(bench.routeChange('hermes:agent:lab')).toEqual({ mode: 'manual', host: 'hermes', model: 'hermes:agent:lab' });
  });

  test('a route choice maps onto the canonical routing mode and host', () => {
    expect(bench.routeValue('manual', 'http://10.0.0.5:11434')).toBe('host:http://10.0.0.5:11434');
    expect(bench.routeValue('deep', 'http://10.0.0.5:11434')).toBe('mode:deep');
    expect(bench.routeValue('unknown', '')).toBe('mode:standard');
    expect(bench.routeChange('host:http://10.0.0.5:11434')).toEqual({ mode: 'manual', host: 'http://10.0.0.5:11434' });
    expect(bench.routeChange('mode:quick')).toEqual({ mode: 'quick', host: null });
    expect(bench.routeChange('mode:manual')).toEqual({ mode: 'standard', host: null });
    expect(bench.routeChange('')).toEqual({ mode: 'standard', host: null });
  });

  test('only colliding OpenClaw labels include the stable profile ID', () => {
    const agents = [
      { agentId: 'alpha', name: 'Twin' }, { agentId: 'beta', name: 'Twin' },
      { agentId: 'gamma', name: 'Solo' }, { agentId: 'delta' }
    ];
    const options = bench.routeGroups([], agents)[2].options.filter(option => option.value);
    expect(options.map(option => option.label)).toEqual([
      'OpenClaw · Twin (alpha)', 'OpenClaw · Twin (beta)', 'OpenClaw · Solo', 'OpenClaw · delta'
    ]);
    for (const [index, { value }] of options.entries()) {
      expect(value).toBe('openclaw:agent:' + agents[index].agentId);
      expect(bench.routeChange(value)).toEqual({ mode: 'manual', host: 'openclaw', model: value });
    }
  });

  test('a routed mode shows what the routing gives it', () => {
    const routing = {
      modeTasks: { quick: 'quick_chat', deep: 'deep_reasoning' },
      taskTypes: ['quick_chat', 'general_chat', 'deep_reasoning'],
      taskModels: {
        quick_chat: { model: 'model-small', host: 'secondary' },
        general_chat: { model: 'model-large', host: 'primary' },
        deep_reasoning: { model: 'model-large', host: 'primary' },
        side_lane: { model: null, host: null, role: 'conversation' }
      },
      hostNames: { primary: 'Alpha' }
    };
    // Fast and Deep ride one fixed lane; an unnamed host keeps its routing key.
    expect(bench.expectedRoute('deep', routing)).toEqual({ model: 'model-large', host: 'Alpha' });
    expect(bench.expectedRoute('quick', routing)).toEqual({ model: 'model-small', host: 'secondary' });
    expect(bench.expectedLabel(bench.expectedRoute('deep', routing))).toBe('model-large · Alpha');
    // Balanced classifies each turn: one answer only when every lane agrees.
    expect(bench.expectedRoute('standard', routing)).toEqual({ varies: 2 });
    expect(bench.expectedLabel({ varies: 2 })).toBe('Varies per message · 2 routes');
    const single = { ...routing, taskModels: { ...routing.taskModels, quick_chat: { model: 'model-large', host: 'primary' } } };
    expect(bench.expectedRoute('standard', single)).toEqual({ model: 'model-large', host: 'Alpha' });
    // Nothing is claimed without the evidence.
    expect(bench.expectedRoute('standard', { ...routing, taskTypes: [] })).toBeNull();
    expect(bench.expectedRoute('standard', { ...routing, taskTypes: ['quick_chat', 'side_lane'] })).toBeNull();
    expect(bench.expectedRoute('manual', routing)).toBeNull();
    expect(bench.expectedRoute('deep', null)).toBeNull();
    expect(bench.expectedLabel(null)).toBe('Chosen by Core');
  });

  test('the bench mirrors the drawer controls instead of owning a second selection', () => {
    const source = read('public/js/chat/playground-bench.js');
    for (const id of ['routingModeSelect', 'hostInput', 'modelSelect', 'promptSelect']) expect(source).toContain(`getElementById('${id}')`);
    expect(source).toContain("new root.Event('change', { bubbles: true })");
    expect(source).not.toMatch(/fetch\(|localStorage/);
  });
});

describe('Playground turn pipeline', () => {
  const tones = view => flow.STEPS.map(id => view[id].tone);

  test('a typed turn lights the Reply step alone', () => {
    expect(tones(flow.describe())).toEqual(['off', 'off', 'idle', 'off']);
    expect(tones(flow.describe({ turn: { state: 'running' } }))).toEqual(['off', 'off', 'active', 'off']);
    const done = flow.describe({ turn: { state: 'done', elapsedMs: 4000, stats: { performance: { totalDuration: 1.05e9, tokensPerSecond: 96.3 } } } });
    expect(tones(done)).toEqual(['off', 'off', 'complete', 'off']);
    expect(done.response.text).toBe('1.1 s · 96.3 t/s');
    expect(flow.describe({ turn: { state: 'done', elapsedMs: 2400 } }).response.text).toBe('2.4 s');
    expect(flow.describe({ turn: { state: 'failed' } }).response).toEqual({ tone: 'caution', text: 'No reply', model: '' });
  });

  test('the Reply step names the model and host serving the turn', () => {
    const route = { model: 'model-large', host: 'Alpha' };
    expect(flow.describe({ turn: { state: 'running' } }).response).toEqual({ tone: 'active', text: 'Generating…', model: '' });
    expect(flow.describe({ turn: { state: 'running', route } }).response).toEqual({ tone: 'active', text: 'Alpha · Generating…', model: 'model-large' });
    expect(flow.describe({ turn: { state: 'done', elapsedMs: 2400, route } }).response).toEqual({ tone: 'complete', text: 'Alpha · 2.4 s', model: 'model-large' });
    expect(flow.describe({ turn: { state: 'failed', route: { model: 'model-large', host: '' } } }).response).toEqual({ tone: 'caution', text: 'No reply', model: 'model-large' });
    // A spoken turn names it too.
    expect(flow.describe({ phase: 'speaking', turn: { state: 'done', elapsedMs: 900, route } }).response.model).toBe('model-large');
  });

  test('the voice loop lights each step as it runs', () => {
    expect(tones(flow.describe({ phase: 'listening' }))).toEqual(['active', 'idle', 'idle', 'idle']);
    expect(flow.describe({ phase: 'hearing' }).capture.text).toBe('Hearing you');
    expect(tones(flow.describe({ phase: 'transcribing' }))).toEqual(['complete', 'active', 'idle', 'idle']);
    const thinking = flow.describe({ phase: 'thinking', measurements: { sttServer: 231 } });
    expect(tones(thinking)).toEqual(['complete', 'complete', 'active', 'idle']);
    expect(thinking.recognition.text).toBe('231 ms');
    expect(tones(flow.describe({ phase: 'speaking', turn: { state: 'done' } }))).toEqual(['complete', 'complete', 'complete', 'active']);
    expect(tones(flow.describe({ phase: 'paused' }))).toEqual(['off', 'off', 'idle', 'off']);
    expect(flow.describe({ phase: 'error' }).capture).toEqual({ tone: 'caution', text: 'Unavailable' });
  });

  test('the send path and the voice loop report to the strip', () => {
    const messaging = read('public/js/chat/chat-messaging.js');
    expect(messaging.match(/announceTurn\(state, 'start'\)/g)).toHaveLength(1);
    expect(messaging.match(/announceTurn\(state, 'end'\)/g)).toHaveLength(2);
    expect(messaging.match(/state\.turnOutcome = \{ stats: assistantMessage\.stats \}/g)).toHaveLength(2);
    // The route is announced when Core settles it, and confirmed by each terminal receipt.
    expect(messaging).toContain("if (eventName === 'route')");
    expect(messaging.match(/announceTurn\(state, 'route'\)/g)).toHaveLength(1);
    expect(messaging.match(/state\.turnRoute = turnRoute\(state, routingInfo\) \|\| state\.turnRoute/g)).toHaveLength(2);
    expect(read('routes/chat.js')).toContain("sendEvent('route', route)");
    expect(read('public/js/chat/chat-config.js')).toContain("new CustomEvent('agentx:playground-routing')");
    expect(read('public/js/chat/playground-voice.js')).toContain("new root.CustomEvent('agentx:playground-voice'");
  });
});

describe('Playground page carries the bench and the pipeline', () => {
  test('the full profile shows both, wired to their scripts', async () => {
    const html = await render('full');
    for (const id of ['chatBench', 'benchRoute', 'benchModel', 'benchPersona', 'chatFlow', 'voiceFlowBtn']) expect(html).toContain(`id="${id}"`);
    expect(html.match(/data-flow-step="/g)).toHaveLength(4);
    expect(html).toMatch(/data-flow-step="response"[^>]*>.*<em data-flow-model><\/em>/);
    expect(html.indexOf('id="chatBench"')).toBeLessThan(html.indexOf('id="chatWindow"'));
    expect(html.indexOf('id="chatFlow"')).toBeLessThan(html.indexOf('class="composer"'));
    expect(html.indexOf('id="chatWindow"')).toBeLessThan(html.indexOf('id="chatFlow"'));
    const app = read('src/app.js');
    expect(app).toContain('/js/chat/playground-bench.js');
    expect(app).toContain('/js/chat/playground-flow.js');
  });

  test('the demo profile keeps its plain conversation', async () => {
    const html = await render('demo');
    expect(html).not.toContain('id="chatBench"');
    expect(html).not.toContain('id="chatFlow"');
  });
});
