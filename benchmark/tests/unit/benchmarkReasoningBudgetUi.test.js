'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { batchConfigScript } = require('../helpers/batchConfigSource');
const { validateExecutionPolicy } = require('../../src/services/benchmark/executionPolicy');

const modules = ['helpers', 'batch-config-constants', 'batch-config-advanced'].map(name =>
    fs.readFileSync(path.join(__dirname, '../../public/js/benchmark-v2', name + '.js'), 'utf8')
        .replace(/^import[\s\S]*?from ['"][^'"]+['"];\r?\n/gm, '').replace(/^export /gm, '')
).join('\n');

function fixture() {
    const saved = new Map([
        ['bv2_think', 'false'],
        ['bv2_advancedSettings', JSON.stringify({ response_max_tokens: 4096, force_num_ctx: 16384, num_ctx: 8192 })]
    ]);
    const make = values => {
        const listeners = {};
        return {
            dataset: {}, ...values,
            addEventListener: (name, fn) => { (listeners[name] ||= []).push(fn); },
            fire(type, target) { for (const fn of listeners[type] || []) fn({ target: target || this }); }
        };
    };
    const input = (key, value) => make({ type: 'number', value: String(value), dataset: { advKey: key } });
    const output = input('response_max_tokens', 4096);
    const context = input('force_num_ctx', 16384);
    const judgeContext = input('num_ctx', 8192);
    const toggle = make({ checked: false });
    const mode = make({ value: 'false' });
    const details = make();
    const badge = {};
    const error = { style: {}, parentNode: { insertBefore: jest.fn() } };
    const model = { dataset: { executionKind: 'ollama' }, value: 'contender' };
    const form = make({ querySelector: selector => selector.includes('harness') && model.dataset.executionKind === 'harness' ? model : null });
    const container = {
        dataset: {},
        querySelector: selector => ({
            '#bv2-reasoning-budget': toggle, '#bv2-reasoning-note': {}, '#bv2-think': mode,
            '#bv2-adv-response_max_tokens': output, '#bv2-adv-force_num_ctx': context,
            '#bv2-batch-form': form, '#bv2-advanced-details': details, '#bv2-advanced-badge': badge,
            '#bv2-form-error': error, '#bv2-prompt-suite': { value: 'custom' }
        })[selector] || null,
        querySelectorAll: selector => selector === '[data-adv-key]' ? [output, context, judgeContext] : [model],
        dispatchEvent: jest.fn()
    };
    const host = { url: 'http://localhost:11434' };
    const preflight = jest.fn().mockResolvedValue({ data: { ready: true, checks: {} } });
    const onLaunch = jest.fn();
    const ctx = vm.createContext({
        container, host, preflight, onLaunch,
        localStorage: { getItem: key => saved.get(key), setItem: (key, value) => saved.set(key, value) },
        CustomEvent: class {},
        document: { querySelector: () => null, getElementById: () => null, createElement: () => ({ style: {} }) },
        fetchActiveProfilingState: async () => ({}), findProfilingForHost: () => [],
        getSelectedJudge: () => ({ host: host.url, model: 'judge' }), _readMultiJudgeFromUI: () => null
    });
    vm.runInContext(modules + '\n' + batchConfigScript() + `
        _currentHost = host;
        _readLevelDepth = () => ({ 1: 'full' });
        _wireThinkPersist(container);
        _wireAdvancedSettings(container);
        globalThis.html = _buildAdvancedSettings();
    `, ctx);
    const set = value => { toggle.checked = value; toggle.fire('change'); };
    return { toggle, output, context, mode, form, badge, model, details, judgeContext, error, preflight, onLaunch,
        set, saved, html: ctx.html, launch: () => ctx._launchBatch(container, host, onLaunch) };
}

test('the explicit reasoning preset checks and sends the same execution budget without saving it', async () => {
    const ui = fixture();
    expect(ui.html).toContain('32,000 output tokens · 65,536 context');
    const before = [...ui.saved];
    ui.set(true);
    expect(ui.preflight).not.toHaveBeenCalled();
    expect(ui.output).toMatchObject({ value: '32000', readOnly: true });
    expect(ui.context).toMatchObject({ value: '65536', readOnly: true });
    expect(ui.mode.value).toBe('true');
    expect(ui.badge.textContent).toContain('32000 tok max');
    expect([...ui.saved]).toEqual(before);
    await ui.launch();
    for (const request of [ui.preflight, ui.onLaunch]) {
        expect(request).toHaveBeenCalledTimes(1);
        const payload = request.mock.calls[0][0];
        expect(payload.execution_config).toMatchObject({ think: 'true', force_num_ctx: 65536, response_max_tokens: 32000 });
        expect(payload.judge_config).toMatchObject({ think: false, num_ctx: 8192, num_predict: 800 });
        validateExecutionPolicy(payload.execution_config);
    }
});

test('unchecking restores the prior mode and custom budgets even after an unrelated saved edit', async () => {
    const ui = fixture();
    ui.set(true);
    ui.judgeContext.value = '12288';
    ui.details.fire('change', ui.judgeContext);
    expect(JSON.parse(ui.saved.get('bv2_advancedSettings'))).toMatchObject({
        response_max_tokens: 4096, force_num_ctx: 16384, num_ctx: 12288
    });
    expect(ui.badge.textContent).toContain('32000 tok max');
    ui.set(false);
    expect(ui.output.readOnly).toBe(false);
    expect(ui.context.readOnly).toBe(false);
    await ui.launch();
    expect(ui.onLaunch.mock.calls[0][0].execution_config).toMatchObject({
        response_max_tokens: 4096, force_num_ctx: 16384, think: 'false'
    });
});

test('manual mode changes and harness selection undo the preset', () => {
    const ui = fixture();
    ui.set(true);
    ui.mode.value = 'best_qualified';
    ui.mode.fire('change');
    expect(ui.toggle.checked).toBe(false);
    expect(ui.context.value).toBe('16384');
    expect(ui.mode.value).toBe('best_qualified');
    ui.set(true);
    ui.model.dataset.executionKind = 'harness';
    ui.form.fire('config-changed');
    expect(ui.toggle).toMatchObject({ disabled: true, checked: false });
    expect(ui.output.value).toBe('4096');
    expect(ui.mode.value).toBe('best_qualified');
});

test('unverified context or a changed preset during preflight blocks launch', async () => {
    const ui = fixture();
    ui.set(true);
    ui.preflight.mockResolvedValueOnce({ data: { ready: false, issues: ['Context not verified'] } });
    await ui.launch();
    expect(ui.error.textContent).toContain('Context not verified');
    expect(ui.onLaunch).not.toHaveBeenCalled();
    ui.preflight.mockImplementationOnce(async () => {
        ui.set(false);
        return { data: { ready: true } };
    });
    await ui.launch();
    expect(ui.error.textContent).toContain('changed during preflight');
    expect(ui.onLaunch).not.toHaveBeenCalled();
});
