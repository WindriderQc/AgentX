'use strict';

const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');
const text = loadLeaderboardTextModules();
const fixture = require('../../fixtures/leaderboard-grouped.json');
const view = loadBrowserModule('leaderboard-v2/view-model.js', 'groupsFromResponse', text);
const modulePath = 'leaderboard-v2/catalog-completion.js';
const progress = loadBrowserModule(modulePath, 'catalogProgressHtml, checkedPlan', text);
const renderers = { ...text, ...progress, getReadinessMap: async () => ({}), getBadgeHtml: () => '',
    speedometer: () => '', formatMs: String, valColor: () => '#fff', shortHost: String, scoreColor: () => '#fff' };
const board = loadBrowserModule('leaderboard-v2/combined-board.js', 'renderCombinedBoard', renderers);
const index = loadBrowserModule('leaderboard-v2/tested-models.js', 'renderTestedModels', renderers);
const model = 'Example + model & more';
const host = 'http://device.invalid:11434';
const source = { model, host, cohort: 'first-series' };
const counts = { covered: 64, total: 165, missing: 101, canComplete: true };
const preview = { status: 'success', data: { ...source, ...counts, testCount: 101,
    targets: [{ model, host, missing: 101 }], token: 'server-preview-only' } };

test('the index and ranked rows use their own series, not peer coverage, attempts or other series', async () => {
    const build = (cohort, covered, latestTimestamp) => {
        const data = structuredClone(fixture.generalistRes.data);
        const row = data.groups[0];
        row.model = row.headline.model = model;
        row.host = row.headline.host = host;
        Object.assign(row.headline, {
            latestTimestamp, qualityCohortFingerprint: cohort, totalTests: 248,
            catalogProgress: { ...counts, covered, missing: 165 - covered, canComplete: covered !== 165 },
            promptCoverage: { covered: 19, boardPrompts: 19, sharedByAll: 19 }
        });
        return { key: cohort, label: cohort, groups: view.groupsFromResponse({ groups: [row] }) };
    };
    const series = [build('first-series', 64, '2026-12-10'), build('older', 165, '2026-12-01')];
    const target = { dataset: {}, querySelector: () => null };
    index.renderTestedModels(target, series);
    expect(target.innerHTML).toContain('64/165<span class="lb-sr"> prompts</span>');
    expect(target.innerHTML).not.toMatch(/19\/19|165\/165|248\/165|older/);
    expect(target.innerHTML).toContain('Complete 101 missing');
    expect(target.innerHTML).toContain('&amp; more');
    await board.renderCombinedBoard(target, series.flatMap(item => item.groups), series);
    const [first, older] = target.innerHTML.split('data-series="older"');
    expect(first).toContain('64/165 prompts');
    expect(first).toContain('Complete 101 missing');
    expect(first).toContain('compared on 19 of the 19 prompts');
    expect(first).not.toContain('19/19 prompts');
    expect(first).not.toMatch(/<button[^>]*cb-row-open[^>]*>[^]*?<button[^>]*data-completion[^>]*>[^]*?<\/button>\s*<\/button>/);
    expect(older).toContain('165/165 prompts');
    expect(older).toContain('Catalog complete');
    expect(older).not.toContain('data-completion');
    index.renderTestedModels(target, series.slice(1));
    expect(target.innerHTML).toContain('165/165<span class="lb-sr"> prompts</span>');
    expect(target.innerHTML).not.toContain('data-completion');
});

test('unknown, ineligible or malformed measurements never offer a launch', () => {
    expect(progress.catalogProgressHtml({})).toEqual('');
    expect(progress.catalogProgressHtml({ catalogProgress: { ...counts, missing: -1 } })).toEqual('');
    for (const patch of [{ qualityCohortFingerprint: null }, { host: null }, { catalogProgress: { ...counts, canComplete: false } }]) {
        const html = progress.catalogProgressHtml({ model, host, qualityCohortFingerprint: source.cohort, catalogProgress: counts, ...patch });
        expect(html).toContain('64/165 prompts');
        expect(html).not.toContain('data-completion');
    }
});

test.each([{ cohort: 'other' }, { total: 160 }, { token: '' }, { targets: [] }, { testCount: 0 },
    { targets: [{ model, host: 'unknown', missing: 101 }] }, { targets: [...preview.data.targets, ...preview.data.targets] }])(
    'rejects mismatched or incomplete preview %j', patch => {
        expect(() => progress.checkedPlan({ status: 'success', data: { ...preview.data, ...patch } }, source)).toThrow();
    });

function page(apiFetch) {
    const element = () => ({
        events: {}, setAttribute() {}, focus() {}, contains: () => true,
        addEventListener(name, fn) { this.events[name] = fn; },
        removeEventListener(name) { delete this.events[name]; }
    });
    const dialogs = [];
    const main = element();
    const document = {
        createElement() {
            const dialog = element();
            const fields = {};
            dialog.querySelector = key => fields[key] ||= element();
            dialog.showModal = () => { dialog.open = true; };
            dialog.close = () => { dialog.open = false; dialog.events.close(); };
            dialog.remove = () => {};
            return dialog;
        },
        body: { append: d => dialogs.push(d) }
    };
    const endpoints = loadBrowserModule('leaderboard-v2/api.js', 'previewCompletion, startCompletion', { apiFetch, URLSearchParams });
    const { wireCatalogCompletion } = loadBrowserModule(modulePath, 'wireCatalogCompletion', { ...text, ...endpoints, document });
    wireCatalogCompletion(main);
    wireCatalogCompletion(main);
    return {
        open: () => main.events.click({ target: { closest: () => ({ dataset: { completion: JSON.stringify(source) } }) } }),
        field: key => dialogs.at(-1).querySelector(key),
        launch: () => dialogs.at(-1).querySelector('[data-launch]').events.click()
    };
}

test('only explicit confirmation submits once, even across duplicated row buttons', async () => {
    const apiFetch = jest.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce(preview)
        .mockResolvedValueOnce({ status: 'success', data: { batch_id: 'batch-1' } });
    const ui = page(apiFetch);
    await ui.open();
    const url = new URL(apiFetch.mock.calls[0][0], 'https://fixture.invalid');
    expect(url.pathname).toBe('/benchmark/api/benchmark/completion');
    expect(Object.fromEntries(url.searchParams)).toEqual(source);
    expect(ui.field('[role="status"]').innerHTML).toContain('64/165');
    expect(ui.field('[data-launch]').textContent).toBe('Run 101 tests');
    ui.field('[data-dismiss]').events.click();
    expect(apiFetch).toHaveBeenCalledTimes(1);
    await ui.open();
    await Promise.all([ui.launch(), ui.launch(), ui.open()]);
    expect(apiFetch).toHaveBeenCalledTimes(3);
    expect(apiFetch).toHaveBeenLastCalledWith('/benchmark/api/benchmark/batch',
        { method: 'POST', body: { completion: { ...source, token: preview.data.token } } });
    expect(ui.field('[role="status"]').innerHTML).toContain('batch-1');
    expect(ui.field('[role="status"]').innerHTML).toContain('href="/benchmark/"');
    ui.field('[data-dismiss]').events.click();
    await ui.open();
    expect(apiFetch).toHaveBeenCalledTimes(3);
});

test('a stale preview is read-only and escaped, and a lost launch reply never submits again', async () => {
    const apiFetch = jest.fn().mockRejectedValueOnce(Object.assign(new Error('stale <tag>'), { status: 409 }))
        .mockResolvedValueOnce(preview).mockRejectedValueOnce(new Error('disconnected'));
    const ui = page(apiFetch);
    await ui.open();
    expect(ui.field('[role="status"]').innerHTML).toBe('stale &lt;tag&gt;');
    expect(ui.field('[data-launch]').hidden).toBe(true);
    ui.field('[data-dismiss]').events.click();
    await ui.open();
    await ui.launch();
    expect(ui.field('[role="status"]').innerHTML).toContain('Launch unconfirmed');
    ui.field('[data-dismiss]').events.click();
    await ui.open();
    expect(apiFetch).toHaveBeenCalledTimes(3);
});

test('the two progress actions preview their own exact model, host and cohort', () => {
    const groups = ['off', 'on'].map((mode, i) => {
        const data = structuredClone(fixture.generalistRes.data);
        const row = data.groups[0];
        Object.assign(row.headline, {
            reasoningMode: mode, qualityCohortFingerprint: 'cohort-' + mode, catalogProgress: {
                ...counts, covered: 64 + i, missing: 101 - i
            }
        });
        return { key: mode, reasoningMode: mode, groups: view.groupsFromResponse({ groups: [row] }) };
    });
    const mount = {};
    index.renderTestedModels(mount, groups);
    const actions = [...mount.innerHTML.matchAll(/data-completion="([^"]+)"/g)].map(m => JSON.parse(m[1].replaceAll('&quot;', '"')));
    expect(actions).toEqual(groups.map(s => ({
        model: s.groups[0].model, host: s.groups[0].host, cohort: 'cohort-' + s.key
    })));
    expect(mount.innerHTML).toContain('Finish 101');
    expect(mount.innerHTML).toContain('Finish 100');
});
