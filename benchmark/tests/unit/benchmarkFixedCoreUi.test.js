const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { batchConfigScript } = require('../helpers/batchConfigSource');
const { BENCHMARK_CATEGORY_KEYS: CATEGORY_KEYS } = require('../../../shared/benchmarkCategories');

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
function setup(meta = [ranking, nestor, challenge], mode = 'ranking-v2', general = catalog) {
    const preflight = jest.fn().mockResolvedValue({ data: { ready: true, checks: {} } });
    const onLaunch = jest.fn();
    const error = { style: {} };
    const selector = { value: mode, selectedOptions: [{ dataset: {} }] };
    const contenders = ['red', 'blue'].map(value => ({ value, dataset: {} }));
    const repeats = { value: '3' };
    const think = { value: 'best_qualified' };
    const cloudJudge = { value: '' };
    const status = {};
    const container = {
        dataset: {}, dispatchEvent: jest.fn(),
        querySelector: selectorName => ({
            '#bv2-prompt-suite': selector, '#bv2-adv-exec_repeats': repeats, '#bv2-form-error': error,
            '#bv2-think': think, '#bv2-prompt-suite-status': status, '#bv2-custom-prompt-controls': {},
            'input[name="bv2-cloud-judge"]:checked': cloudJudge
        })[selectorName] || null,
        querySelectorAll: query => query.includes('model-cb') ? contenders : [
            { dataset: { promptCount: 1, level: 1, depth: 'single' } }
        ]
    };
    const host = { url: 'http://localhost:11434' };
    const ctx = vm.createContext({
        meta, catalog: general, qualification, challengePrompts, mode, host, esc: String, preflight, document: { querySelector: () => null, getElementById: () => null },
        CustomEvent: class {}, fetchActiveProfilingState: async () => ({}), findProfilingForHost: () => [],
        CATEGORY_KEYS, getSelectedJudge: () => ({ host: host.url, model: 'judge', targetId: cloudJudge.value }),
        _loadAdvancedSettings: () => ({ exec_repeats: 3 }), _readAdvancedSettings: () => ({ exec_repeats: 3 }),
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
    if (ctx.choice) Object.assign(selector.selectedOptions[0].dataset, {
        promptCount: ctx.choice.count, levelCount: ctx.choice.levels.length, smallBatch: String(!!ctx.choice.smallBatch)
    });
    return { ctx, selector, container, contenders, repeats, think, cloudJudge, status, preflight, error, onLaunch,
        launch: () => ctx._launchBatch(container, host, onLaunch) };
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

const { rankingLevelFor } = require('../../src/services/benchmark/rankingLevels');
const levelsCatalog = [
    ...require('../../data/benchmark-prompts.json'),
    ...require('../../data/benchmark-prompts-hard.json')
].map((prompt, i) => ({ ...catalog[i], level: prompt.level, ranking_level: rankingLevelFor(prompt) }));

function levelOptions(ui) {
    const group = ui.ctx.picker.match(/<optgroup label="General catalog by difficulty">([\s\S]*?)<\/optgroup>/);
    return [...(group?.[1] || '').matchAll(/<option value="([^"]+)" data-prompt-count="(\d+)" data-level-count="(\d+)"[^>]*>Ranking level (\d+) /g)]
        .map(([, id, count, depth, level]) => ({ id, count: Number(count), depth: Number(depth), level: Number(level) }));
}

test('ranking levels select exactly the corresponding general IDs in both requests and estimates', async () => {
    const general = [...levelsCatalog, { _id: 'a'.repeat(24), ranking_level: null, level: 5 }];
    const { ctx } = setup([], 'custom', general);
    const options = levelOptions({ ctx });
    expect(options.map(o => o.level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(ctx.picker).toContain('Custom test depth (execution L1–L5)');
    const all = [];
    for (const { id, count, depth, level } of options) {
        const ui = setup([], id, [...general].reverse());
        const prompts = general.filter(p => p.ranking_level === level);
        const execution = [...new Set(prompts.map(p => p.level))].sort();
        const ids = prompts.sort((a, b) => a.level - b.level || a._id.localeCompare(b._id)).map(p => p._id);
        expect(ui.ctx.choice.prompts).toEqual(prompts);
        expect(count).toBe(ids.length);
        expect(depth).toBe(execution.length);
        expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ testCount: count * 6, promptCount: count });
        await ui.launch();
        for (const send of [ui.preflight, ui.onLaunch]) {
            expect(send).toHaveBeenCalledTimes(1);
            const payload = send.mock.calls[0][0];
            expect(payload.levels).toEqual(execution);
            expect(payload.prompt_ids).toEqual(ids);
            expect(payload).not.toHaveProperty('prompt_suite');
            expect(payload).not.toHaveProperty('depth_config');
        }
        const submitted = ui.onLaunch.mock.calls[0][0];
        expect(submitted.execution_config).toMatchObject({ repeats: 3, early_stop_enabled: false });
        expect(ctx.selectionFromConfig(ctx.resolvePromptSuites([], general), submitted)).toBe(id);
        all.push(...submitted.prompt_ids);
    }
    expect(all.sort()).toEqual(levelsCatalog.map(p => p._id).sort());
});

test('missing, enlarged or ambiguous level selections never fall through to custom depth', async () => {
    const general = [{ ...catalog[0], ranking_level: 7 }];
    const { id } = levelOptions(setup([], 'custom', general))[0];
    for (const changed of [[], [...general, { ...catalog[1], ranking_level: 7 }], [...general, ...general],
        [{ ...general[0], level: 2 }], [{ ...general[0], level: 6 }], [{ ...general[0], _id: '' }],
        [...general, { ...qualification[0], ranking_level: 7 }], [...general, { ...challengePrompts[0], ranking_level: 7 }]]) {
        const ui = setup([], id, changed);
        const choices = ui.ctx.resolvePromptSuites([], changed, qualification, challengePrompts);
        const saved = ui.ctx.selectionFromConfig(choices, { prompt_ids: [general[0]._id], levels: [1] });
        expect(ui.ctx.selectedPromptSuite(choices, saved).available).toBe(false);
        expect(ui.ctx.readComparisonWorkload(ui.container).testCount).toBe(0);
        await ui.launch();
        expect(ui.preflight).not.toHaveBeenCalled();
        expect(ui.onLaunch).not.toHaveBeenCalled();
    }
});

test('changing a difficulty selection during preflight cancels launch', async () => {
    const { id } = levelOptions(setup([], 'custom', levelsCatalog))[0];
    const ui = setup([], id, levelsCatalog);
    ui.preflight.mockImplementation(async () => {
        ui.selector.value = 'general-full';
        return { data: { ready: true, checks: {} } };
    });
    await ui.launch();
    expect(ui.preflight).toHaveBeenCalledTimes(1);
    expect(ui.onLaunch).not.toHaveBeenCalled();
    expect(ui.error.textContent).toContain('Prompt selection changed');
});

// Put two consecutive prompts per category in the Quick manifest, which runs
// in reverse catalog order. Other general questions are outside Quick.
const general = catalog.map((p, i) => ({ ...p, category: CATEGORY_KEYS[Math.floor(i / 2) % 8] }));
const firstPerCategory = CATEGORY_KEYS.map(category =>
    ranking.prompt_ids.find(id => general.find(p => p._id === id).category === category));

function smallBatch() {
    const picker = setup([ranking], 'custom', general).ctx.picker;
    expect(picker).toContain('Small batch (8 prompts)');
    const id = picker.match(/value="(small-batch:[^"]+)"[^>]+data-small-batch="true"/)[1];
    const ui = setup([ranking], id, [...general].reverse());
    ui.contenders.pop();
    ui.think.value = 'false';
    return ui;
}

test.each(['false', 'true'])('small batch with thinking %s sends exactly one pass of the eight Quick categories', async think => {
    const ui = smallBatch();
    ui.think.value = think;
    expect(ui.ctx.choice.prompts.map(p => p.category)).toEqual(CATEGORY_KEYS);
    expect(ui.ctx.readComparisonWorkload(ui.container)).toMatchObject({ modelCount: 1, repeats: 1, testCount: 8, promptCount: 8 });
    await ui.launch();
    for (const send of [ui.preflight, ui.onLaunch]) {
        expect(send).toHaveBeenCalledTimes(1);
        const payload = send.mock.calls[0][0];
        expect(payload).toMatchObject({ prompt_ids: firstPerCategory, levels: [1, 2, 3, 4, 5],
            execution_config: { repeats: 1, think } });
        expect(payload.targets).toHaveLength(1);
        expect(payload).not.toHaveProperty('prompt_suite');
        expect(payload).not.toHaveProperty('depth_config');
    }
    const submitted = ui.onLaunch.mock.calls[0][0];
    expect(submitted.execution_config.early_stop_enabled).toBe(false);
    const choices = ui.ctx.resolvePromptSuites([ranking], general);
    expect(ui.ctx.selectionFromConfig(choices, submitted)).toBe(ui.selector.value);
    expect(ui.ctx.initialPromptSelection(ui.selector.value, null)).toBe(ui.selector.value);
});

test('a small batch locks the repeat control only while selected and explains how to continue', () => {
    const ui = smallBatch();
    ui.ctx._syncSuiteControls(ui.container);
    expect(ui.repeats).toMatchObject({ value: '1', disabled: true });
    expect(ui.status.textContent).toMatch(/Force off or Force on.*Runtime varies.*Resume on the leaderboard/);
    ui.selector.value = 'ranking-v2';
    ui.ctx._syncSuiteControls(ui.container);
    expect(ui.repeats).toMatchObject({ value: 3, disabled: false });
});

test.each([
    ['multiple models', ui => ui.contenders.push({ value: 'other', dataset: {} })],
    ['external candidate', ui => { ui.contenders[0].dataset.executionKind = 'harness'; }],
    ['external judge', ui => { ui.cloudJudge.value = 'external'; }],
    ['diagnostic mode', ui => { ui.think.value = 'auto'; }],
    ['mixed mode', ui => { ui.think.value = 'best_qualified'; }]
])('small batch blocks %s before preflight', async (_, change) => {
    const ui = smallBatch();
    change(ui);
    const workload = ui.ctx.readComparisonWorkload(ui.container);
    expect(workload.testCount).toBe(0);
    expect(workload.selectionError).toMatch(/one local model|Force off/);
    await ui.launch();
    expect(ui.error.textContent).toBe(workload.selectionError);
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.onLaunch).not.toHaveBeenCalled();
});

test('a change of candidate during preflight blocks the small batch', async () => {
    const ui = smallBatch();
    ui.preflight.mockImplementation(async () => {
        ui.contenders.push({ value: 'other', dataset: {} });
        return { data: { ready: true, checks: {} } };
    });
    await ui.launch();
    expect(ui.onLaunch).not.toHaveBeenCalled();
    expect(ui.error.textContent).toContain('Model or judge changed');
});

test('a saved small batch never expands after a Quick manifest or category change', async () => {
    const { ctx, selector } = smallBatch();
    for (const [manifest, prompts] of [
        [{ ...ranking, available: false }, general],
        [{ ...ranking, prompt_ids: [...ranking.prompt_ids].reverse() }, general],
        [ranking, catalog],
        [ranking, [...general, general.find(p => p._id === firstPerCategory[0])]]
    ]) {
        const choices = ctx.resolvePromptSuites([manifest], prompts);
        const restored = ctx.selectionFromConfig(choices, ctx.suiteRequest(ctx.choice));
        expect(ctx.selectedPromptSuite(choices, restored).available).toBe(false);
        const ui = setup([manifest], selector.value, prompts);
        await ui.launch();
        expect(ui.preflight).not.toHaveBeenCalled();
        expect(ui.onLaunch).not.toHaveBeenCalled();
    }
});
