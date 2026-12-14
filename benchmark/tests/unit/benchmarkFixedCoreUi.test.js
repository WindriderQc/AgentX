const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { batchConfigScript } = require('../helpers/batchConfigSource');

const catalog = Array.from({ length: 30 }, (_, i) => ({
    _id: i.toString(16).padStart(24, '0'), level: i % 5 + 1, category: 'test'
}));
const qualification = Array.from({ length: 10 }, (_, i) => ({
    _id: (i + 100).toString(16).padStart(24, '0'), level: i % 2 + 4, category: 'agent'
}));
const ranking = {
    id: 'ranking-v1', available: true, count: 24, levels: [1, 2, 3, 4, 5],
    prompt_ids: catalog.slice(2, 26).reverse().map(p => p._id)
};

const nestor = { id: 'nestor-v1', available: true, count: 10, levels: [4, 5], prompt_ids: qualification.map(p => p._id) };
function setup(meta = [ranking, nestor], mode = 'ranking-v1') {
    const preflight = jest.fn().mockResolvedValue({ data: { ready: true, checks: {} } });
    const onLaunch = jest.fn();
    const error = { style: {} };
    const selector = { value: mode, selectedOptions: [{ dataset: {} }] };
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
        meta, catalog, qualification, mode, host, esc: String, preflight, document: { querySelector: () => null, getElementById: () => null },
        CustomEvent: class {}, fetchActiveProfilingState: async () => ({}), findProfilingForHost: () => [],
        getSelectedJudge: () => ({ host: host.url, model: 'judge' }), _readAdvancedSettings: () => ({ exec_repeats: 3 }),
        _readMultiJudgeFromUI: () => null
    });
    const helpers = fs.readFileSync(path.join(__dirname, '../../public/js/benchmark-v2/helpers.js'), 'utf8').replace(/^export /gm, '');
    vm.runInContext(helpers + '\n' + batchConfigScript() + `
        _currentHost = host;
        _promptSuites = resolvePromptSuites(meta, catalog, qualification);
        _promptCatalog = catalog;
        globalThis.choice = selectedPromptSuite(_promptSuites, mode);
        globalThis.picker = buildSuiteSelect(_promptSuites, mode);
    `, ctx);
    if (ctx.choice) Object.assign(selector.selectedOptions[0].dataset, { promptCount: ctx.choice.count, levelCount: ctx.choice.levels.length });
    return { ctx, selector, container, preflight, error, onLaunch, launch: () => ctx._launchBatch(container, host, onLaunch) };
}

test.each([ranking, nestor])('$id sends only its own ordered catalog selection to preflight and launch', async suite => {
    const ui = setup([ranking, nestor], suite.id);
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({
        activeLevels: suite.levels.length, promptCount: suite.count, repeats: 3, modelCount: 2,
        testCount: 6 * suite.count, estimatedMinutes: 3 * suite.count
    });
    expect(ui.ctx.choice.prompts.map(p => p._id)).toEqual(suite.prompt_ids);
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
    { ...ranking, available: false, error: 'A core prompt was revised' },
    { ...ranking, prompt_ids: [...ranking.prompt_ids.slice(1), nestor.prompt_ids[0]] },
    { ...nestor, prompt_ids: [...nestor.prompt_ids.slice(1), ranking.prompt_ids[0]] },
    { ...ranking, count: 25 },
    { ...ranking, levels: [5] }
])('an unavailable or inconsistent fixed selection cannot become an ordinary batch', async broken => {
    const ui = setup([broken], broken.id);
    expect(ui.ctx.readComparisonWorkload(ui.container).testCount).toBe(0);
    await ui.launch();
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.onLaunch).not.toHaveBeenCalled();
    expect(ui.error.textContent).toBe(ui.ctx.choice.error);
});

test('custom depth remains the default and preserves its original request shape', async () => {
    const ui = setup([ranking, nestor], 'custom');
    expect(ui.ctx.picker).not.toContain('selected');
    expect(ui.ctx.picker).not.toContain('core-v1');
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ promptCount: 1, testCount: 6 });
    await ui.launch();
    expect(ui.onLaunch.mock.calls[0][0].depth_config[1]).toBe('single');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_ids');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_suite');
});

test('a retired suite restored from the browser or a template requires an explicit new selection', async () => {
    const ui = setup([ranking, nestor], 'core-v1');
    expect(ui.ctx.picker).toMatch(/value="core-v1"[^>]*selected[^>]*disabled/);
    expect(ui.ctx.choice.error).toContain('Choose a new prompt selection');
    expect(ui.ctx.readComparisonWorkload(ui.container).testCount).toBe(0);
    await ui.launch();
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.onLaunch).not.toHaveBeenCalled();
});
