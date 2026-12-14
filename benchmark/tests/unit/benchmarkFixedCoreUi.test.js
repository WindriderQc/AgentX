const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { batchConfigScript } = require('../helpers/batchConfigSource');

const catalog = Array.from({ length: 30 }, (_, i) => ({
    _id: i.toString(16).padStart(24, '0'), level: i % 5 + 1, category: 'test'
}));
const suite = {
    id: 'core-v1', available: true, count: 24, levels: [1, 2, 3, 4, 5],
    prompt_ids: catalog.slice(2, 26).reverse().map(p => p._id)
};

function setup(meta = suite, mode = 'core-v1') {
    const preflight = jest.fn().mockResolvedValue({ data: { ready: true, checks: {} } });
    const onLaunch = jest.fn();
    const error = { style: {} };
    const selector = { value: mode, dataset: {} };
    const contenders = ['red', 'blue'].map(value => ({ value, dataset: {} }));
    const container = {
        dataset: {}, dispatchEvent: jest.fn(),
        querySelector: selectorName => ({
            '#bv2-prompt-suite': selector, '#bv2-adv-exec_repeats': { value: '3' }, '#bv2-form-error': error
        })[selectorName] || null,
        querySelectorAll: query => query.includes('model-cb') ? contenders : [
            { dataset: { promptCount: 1, level: 1, depth: 'single' } }
        ]
    };
    const host = { url: 'http://localhost:11434' };
    const ctx = vm.createContext({
        meta, catalog, host, esc: String, preflight, document: { querySelector: () => null, getElementById: () => null },
        CustomEvent: class {}, fetchActiveProfilingState: async () => ({}), findProfilingForHost: () => [],
        getSelectedJudge: () => ({ host: host.url, model: 'judge' }), _readAdvancedSettings: () => ({ exec_repeats: 3 }),
        _readMultiJudgeFromUI: () => null
    });
    const helpers = fs.readFileSync(path.join(__dirname, '../../public/js/benchmark-v2/helpers.js'), 'utf8').replace(/^export /gm, '');
    vm.runInContext(helpers + '\n' + batchConfigScript() + `
        _currentHost = host;
        _fixedCore = resolveFixedCore(meta, catalog);
        _promptCatalog = catalog;
        globalThis.core = _fixedCore;
    `, ctx);
    Object.assign(selector.dataset, { coreCount: ctx.core.count, coreLevelCount: ctx.core.levels.length });
    return { ctx, selector, container, preflight, error, onLaunch, launch: () => ctx._launchBatch(container, host, onLaunch) };
}

test('the fixed comparison sends the exact ordered catalog selection to preflight and launch', async () => {
    const ui = setup();
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({
        activeLevels: 5, promptCount: 24, repeats: 3, modelCount: 2, testCount: 144, estimatedMinutes: 72
    });
    expect(ui.ctx.core.prompts.map(p => p._id)).toEqual(suite.prompt_ids);
    await ui.launch();
    const expected = { levels: suite.levels, prompt_ids: suite.prompt_ids, prompt_suite: suite.id };
    for (const send of [ui.preflight, ui.onLaunch]) {
        expect(send).toHaveBeenCalledTimes(1);
        expect(send.mock.calls[0][0]).toMatchObject(expected);
        expect(send.mock.calls[0][0]).not.toHaveProperty('depth_config');
        expect(send.mock.calls[0][0]).not.toHaveProperty('sampling_config');
    }
});

test.each([
    { ...suite, available: false, error: 'A core prompt was revised' },
    { ...suite, prompt_ids: [...suite.prompt_ids.slice(1), 'missing'] },
    { ...suite, count: 25 },
    { ...suite, levels: [5] }
])('an unavailable or inconsistent fixed selection cannot become an ordinary batch', async broken => {
    const ui = setup(broken);
    expect(ui.ctx.readComparisonWorkload(ui.container).testCount).toBe(0);
    await ui.launch();
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.onLaunch).not.toHaveBeenCalled();
    expect(ui.error.textContent).toBe(ui.ctx.core.error);
});

test('custom depth remains the default and preserves its original request shape', async () => {
    const ui = setup(suite, 'custom');
    expect(ui.ctx.buildSuiteSelect(ui.ctx.core, false)).not.toMatch(/value="core-v1"\s+selected/);
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ promptCount: 1, testCount: 6 });
    await ui.launch();
    expect(ui.onLaunch.mock.calls[0][0].depth_config[1]).toBe('single');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_ids');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_suite');
});
