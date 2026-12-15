const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { batchConfigScript } = require('../helpers/batchConfigSource');

const catalog = Array.from({ length: 165 }, (_, i) => ({
    _id: i.toString(16).padStart(24, '0'), level: i % 5 + 1, category: 'test'
}));
const qualification = Array.from({ length: 10 }, (_, i) => ({
    _id: (i + 200).toString(16).padStart(24, '0'), level: i % 2 + 4, category: 'agent'
}));
const challengePrompts = Array.from({ length: 12 }, (_, i) => ({
    _id: (i + 300).toString(16).padStart(24, '0'), level: 5, category: 'math'
}));
const challenge = { id: 'challenge-v1', available: true, count: 12, levels: [5], prompt_ids: challengePrompts.map(p => p._id) };
const ranking = {
    id: 'ranking-v2', available: true, count: 64, levels: [1, 2, 3, 4, 5],
    prompt_ids: catalog.slice(2, 66).reverse().map(p => p._id)
};

const nestor = { id: 'nestor-v1', available: true, count: 10, levels: [4, 5], prompt_ids: qualification.map(p => p._id) };
function setup(meta = [ranking, nestor, challenge], mode = 'ranking-v2') {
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
        meta, catalog, qualification, challengePrompts, mode, host, esc: String, preflight, document: { querySelector: () => null, getElementById: () => null },
        CustomEvent: class {}, fetchActiveProfilingState: async () => ({}), findProfilingForHost: () => [],
        getSelectedJudge: () => ({ host: host.url, model: 'judge' }), _readAdvancedSettings: () => ({ exec_repeats: 3 }),
        _readMultiJudgeFromUI: () => null
    });
    const helpers = fs.readFileSync(path.join(__dirname, '../../public/js/benchmark-v2/helpers.js'), 'utf8').replace(/^export /gm, '');
    vm.runInContext(helpers + '\n' + batchConfigScript() + `
        _currentHost = host;
        _promptSuites = resolvePromptSuites(meta, catalog, qualification, challengePrompts);
        _promptCatalog = catalog;
        globalThis.choice = selectedPromptSuite(_promptSuites, mode);
        globalThis.picker = buildSuiteSelect(_promptSuites, mode);
    `, ctx);
    if (ctx.choice) Object.assign(selector.selectedOptions[0].dataset, { promptCount: ctx.choice.count, levelCount: ctx.choice.levels.length });
    return { ctx, selector, container, preflight, error, onLaunch, launch: () => ctx._launchBatch(container, host, onLaunch) };
}

test.each([ranking, nestor, challenge])('$id sends only its own ordered catalog selection to preflight and launch', async suite => {
    const ui = setup([ranking, nestor, challenge], suite.id);
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({
        activeLevels: suite.levels.length, promptCount: suite.count, repeats: 3, modelCount: 2,
        testCount: 6 * suite.count, estimatedMinutes: 3 * suite.count
    });
    expect(ui.ctx.choice.prompts.map(p => p._id)).toEqual(suite.prompt_ids);
    await ui.launch();
    if (suite.id !== 'nestor-v1') expect(ui.onLaunch.mock.calls[0][0].execution_config.early_stop_enabled).toBe(false);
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
    { ...challenge, prompt_ids: [...challenge.prompt_ids.slice(1), nestor.prompt_ids[1]] },
    { ...challenge, prompt_ids: [...challenge.prompt_ids.slice(1), ranking.prompt_ids[1]] },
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

test('quick ranking is the first-run selection and preserves saved choices including legacy custom depth', () => {
    const { ctx } = setup();
    expect(ctx.initialPromptSelection(null, null)).toBe('ranking-v2');
    expect(ctx.initialPromptSelection('custom', null)).toBe('custom');
    expect(ctx.initialPromptSelection(null, '{"1":"single"}')).toBe('custom');
    expect(ctx.initialPromptSelection('general-full', '{"1":"off"}')).toBe('general-full');
    expect(ctx.initialPromptSelection('ranking-v1', null)).toBe('ranking-v1');
    expect(ctx.picker).toContain('Quick ranking (64 prompts)');
    expect(ctx.picker).toContain('Full ranking (165 prompts)');
    expect(ctx.picker).toContain('Advanced challenge (12 prompts)');
});

test('full ranking runs all general levels without an explicit ID list, even if quick ranking is unavailable', async () => {
    const ui = setup([nestor], 'general-full');
    expect(ui.ctx.choice.prompts).toEqual(catalog);
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ promptCount: 165, activeLevels: 5, testCount: 990 });
    await ui.launch();
    for (const send of [ui.preflight, ui.onLaunch]) {
        expect(send).toHaveBeenCalledTimes(1);
        const payload = send.mock.calls[0][0];
        expect(payload.levels).toEqual([1, 2, 3, 4, 5]);
        expect(Object.values(payload.depth_config)).toEqual(Array(5).fill('full'));
        expect(payload).not.toHaveProperty('prompt_ids');
        expect(payload).not.toHaveProperty('prompt_suite');
    }
    expect(ui.onLaunch.mock.calls[0][0].execution_config.early_stop_enabled).toBe(false);
    expect(ui.ctx.resolvePromptSuites([], [], []).get('general-full').available).toBe(false);
});

test('custom depth preserves its original request shape', async () => {
    const ui = setup([ranking, nestor, challenge], 'custom');
    expect(ui.ctx.picker).not.toContain('selected');
    expect(ui.ctx.picker).not.toContain('core-v1');
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ promptCount: 1, testCount: 6 });
    await ui.launch();
    expect(ui.onLaunch.mock.calls[0][0].depth_config[1]).toBe('single');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_ids');
    expect(ui.onLaunch.mock.calls[0][0]).not.toHaveProperty('prompt_suite');
});

test.each(['core-v1', 'ranking-v1'])('retired %s restored from the browser or a template requires an explicit new selection', async id => {
    const ui = setup([ranking, nestor, challenge], id);
    expect(ui.ctx.picker).toMatch(new RegExp(`value="${id}"[^>]*selected[^>]*disabled`));
    expect(ui.ctx.choice.error).toContain('Choose a new prompt selection');
    expect(ui.ctx.readComparisonWorkload(ui.container).testCount).toBe(0);
    await ui.launch();
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.onLaunch).not.toHaveBeenCalled();
});
