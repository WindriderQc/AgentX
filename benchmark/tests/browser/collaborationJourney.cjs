'use strict';

// Exercise the real page, offline planner and report formatter. All campaign
// history is synthetic. No model or database is contacted.
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { prepareEvaluation, V5 } = require('../../src/services/collaboration/plan');
const { runEvaluation } = require('../../src/services/collaboration/evaluation');
const root = path.resolve(__dirname, '../..');
const api = '/benchmark/api/benchmark/collaboration';

async function exercise() {
    const app = express();
    const prepared = prepareEvaluation({ tokens: 256 });
    const { report } = await runEvaluation({ ...prepared, callModel: async () => ({
        content: '1982', metrics: { evalCount: 4, promptEvalCount: 76 }
    }) });
    const run = { _id: 'example-complete', status: 'completed', plan: prepared.plan, report,
        contract: { digest: 'a'.repeat(64), context: 8192 }, model: '<b>example</b>' };
    const pending = { ...run, _id: 'example-pending', status: 'reconcile', callsStarted: 3 };
    const active = { ...pending, _id: 'example-running', status: 'running', controlVersion: 1 };
    const draining = { ...active, _id: 'example-stopping', status: 'stopping' };
    const stopped = { ...active, _id: 'example-stopped', status: 'stopped' };
    const options = { suite: 'repo', tasks: ['sum-sign'], repeats: 2 };
    const repo = prepareEvaluation(options, V5);
    // One applicable revision per team. Keep this journey independent of
    // the host sandbox while exercising the actual compiler and selection.
    repo.tasks[0].grade = (answer, patch) => {
        if (patch.status !== 'applies') return { pass: false, outcome: 'patch_rejected' };
        const publicPass = !answer.includes('return 0');
        return { pass: publicPass, publicPass, outcome: publicPass ? 'pass' : 'public_failed' };
    };
    const repairs = { ...run, _id: 'example-repairs', plan: repo.plan, report: (await runEvaluation({
        ...repo, callModel: async ({ seed }) => ({
            content: seed % 1000 === 103 ? 'REPLACE src/sum.js 2 2\n  return a + b;\nEND' :
                seed === 1105 ? 'REPLACE src/sum.js 2 2\n  return 0;\nEND' : '',
            metrics: { evalCount: 2 }
        })
    })).report };
    const priority = prepareEvaluation(options);
    priority.tasks[0].grade = repo.tasks[0].grade;
    const direct = { ...run, _id: 'example-priority', plan: priority.plan, report: (await runEvaluation({
        ...priority, callModel: async () => ({ content: priority.tasks[0].reference, metrics: { evalCount: 1 } })
    })).report };
    const legacy = JSON.parse(JSON.stringify(run));
    legacy._id = 'example-legacy';
    legacy.plan.protocol = 'agentx.collaboration/v1';
    for (const key of ['seeds', 'caps', 'sharedDrafts', 'patchValidation']) delete legacy.plan[key];
    delete legacy.report.execution;
    delete legacy.report.bySeed;
    for (const trial of legacy.report.trials) delete trial.seed;
    const pageContent = fs.readFileSync(path.join(root, 'views/pages/benchmark.ejs'), 'utf8');
    const styles = ['redesign-tokens', 'redesign-components', 'benchmark-v2-layout',
        'benchmark-v2-config', 'benchmark-v2-live', 'model-evidence-experience'];
    const calls = [], errors = [];
    let history = [];
    app.get('/benchmark/', (_req, res) => res.send(`<!doctype html><html lang="en"><head>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        ${styles.map(name => `<link rel="stylesheet" href="/benchmark/css/${name}.css">`).join('')}
        </head><body class="page-benchmark">${pageContent}
        <script type="module" src="/benchmark/js/benchmark-v2/collaboration.js"></script>
        </body></html>`));
    app.use(api, (req, _res, next) => { calls.push(req.method); next(); });
    app.get(api, (_req, res) => history ? res.json({ data: history }) : res.sendStatus(503));
    for (const record of [run, pending, repairs, direct, legacy, active, draining, stopped]) {
        app.get(api + '/' + record._id, (_req, res) => res.json({ data: record }));
    }
    app.use('/benchmark/api/benchmark', require('../../routes/benchmark/collaboration'));
    app.use('/benchmark', express.static(path.join(root, 'public')));
    const server = app.listen(0, '127.0.0.1');
    let browser;
    try {
        browser = await chromium.launch({ headless: true, executablePath: process.env.WORKSPACE_CHROMIUM_EXECUTABLE });
        const url = `http://127.0.0.1:${server.address().port}/benchmark/`;
        for (const width of [320, 390, 1366]) {
            history = [];
            const page = await browser.newPage({ viewport: { width, height: 820 } });
            page.setDefaultTimeout(5000);
            page.on('pageerror', e => errors.push(e.message));
            const count = calls.length;
            await page.goto(url);
            assert.equal(calls.length, count);
            await page.locator('#benchmark-collaboration > summary').press('Enter');
            await page.getByText(/No collaboration runs recorded/).waitFor();
            await page.getByText(/72 calls · 5,120/).waitFor();
            await page.getByText(/Shared drafts · 256 tokens per draft · 1,792 per revision/).waitFor();
            await page.locator('select[name="suite"]').selectOption('repo');
            await page.locator('select[name="seats"]').selectOption('3');
            await page.getByText(/208 calls · 7,168/).waitFor();
            await page.getByText(/1,088 tokens per draft · 960 per revision/).waitFor();
            await page.getByText(/one CHECK line followed by REPLACE blocks/).waitFor();
            await page.getByText(/first applicable revision wins/).waitFor();
            await page.getByText(/first applicable revision passing the public test skips synthesis/).waitFor();
            await page.locator('#collab-check > summary').click();
            assert.match(await page.locator('#collab-command').textContent(), /--dry-run --suite repo --seats 3/);
            const seed = page.locator('input[name="seed"]');
            await seed.fill('77');
            assert.equal(await page.locator('#collab-check').isVisible(), false);
            await seed.press('Enter');
            await page.getByText(/--repeats 1 --seed 77/).waitFor();
            await page.locator('select[name="repeats"]').selectOption('5');
            await page.getByText(/Starting seeds 77, 1077, 2077, 3077, 4077/).waitFor();
            history = [run, pending, repairs, direct, legacy, active, draining, stopped];
            await page.locator('#collab-refresh').click();
            await page.getByText('Final answers and cost').waitFor();
            await page.getByText(/72 actual calls · 24 draft calls saved/).waitFor();
            assert.equal(await page.locator('#collab-report table').count(), 5);
            assert.equal(await page.locator('#collab-runs b').count(), 0);
            await page.getByText(/No board revision received/).waitFor();
            assert.equal(await page.locator('#collab-report tbody th').filter({ hasText: /^Independent$/ })
                .first().evaluate(cell => cell.clientHeight < 2 * parseFloat(getComputedStyle(cell).lineHeight) + 15), true);
            await page.getByText('Inspect individual trials').click();
            await page.getByText('Synthesis with identical inputs').waitFor();
            const verdicts = page.getByRole('table', { name: 'Verifier outcomes' });
            assert.equal(await verdicts.locator('tbody tr').count(), 6);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.equal(await page.locator('.collaboration-scroll').evaluateAll(grids =>
                grids.every(grid => grid.clientWidth && grid.getBoundingClientRect().right <= innerWidth)), true);
            await page.locator('#collab-runs').selectOption(repairs._id);
            await page.getByText('Patch checks before tests').waitFor();
            await page.getByText('0 of 4 shared drafts included both a CHECK line and an applicable patch.').waitFor();
            const fallback = page.getByRole('table', { name: 'Revision fallback' });
            assert.deepEqual(await fallback.locator('tbody tr').nth(2).locator('td').allTextContents(),
                ['0 / 2', '2', '2', '2 / 2', '2 / 2']);
            const causes = page.getByRole('table', { name: 'Fallback by cause' });
            assert.equal(await causes.locator('tbody tr').count(), 6);
            assert.deepEqual(await causes.locator('tbody tr').nth(2).locator('td').allTextContents(),
                ['Patch did not apply', '1', '1', '1']);
            assert.deepEqual(await causes.locator('tbody tr').nth(3).locator('td').allTextContents(),
                ['Public test failed', '1', '1', '1']);
            const bySeed = page.getByRole('table', { name: 'Tasks passed by starting seed' });
            assert.equal(await bySeed.locator('tbody tr').count(), 2);
            await page.getByText('Inspect individual trials').click();
            await verdicts.getByText('sum-sign · 1101').waitFor();
            assert.equal(await verdicts.locator('td').filter({ hasText: '(missing)' }).count(), 2);
            assert.equal(await verdicts.locator('td').filter({ hasText: 'pass via revision 1' }).count(), 6);
            assert.equal(await verdicts.locator('td').filter({ hasText: 'original failed public test' }).count(), 3);
            assert.equal(await verdicts.locator('td').filter({ hasText: 'original applies' }).count(), 0);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            await page.locator('#collab-runs').selectOption(direct._id);
            await page.getByText(/6 syntheses skipped/).waitFor();
            const priorityTable = page.getByRole('table', { name: 'Revision priority' });
            assert.deepEqual(await priorityTable.locator('tbody tr').first().locator('td').allTextContents(),
                ['2', '2', '0', '0', '0', '2 / 2']);
            await page.getByText('Inspect individual trials').click();
            assert.equal(await verdicts.locator('td').filter({ hasText: '(no synthesis)' }).count(), 6);
            await page.locator('#collab-runs').selectOption(legacy._id);
            await page.getByText(/Separate drafts for each team/).waitFor();
            assert.equal(await causes.count(), 0);
            assert.equal(await page.locator('#collab-report table').count(), 4);
            await page.getByText('Inspect individual trials').click();
            await verdicts.getByText('Task · repeat').waitFor();
            await page.locator('#collab-runs').selectOption(pending._id);
            await page.getByText(/Reconcile the original request/).waitFor();
            assert.equal(await page.locator('#collab-report table').count(), 0);
            await page.locator('#collab-runs').selectOption(active._id);
            await page.getByText(/--stop --request-id example-running/).waitFor();
            await page.locator('#collab-runs').selectOption(draining._id);
            await page.getByText(/Wait for terminal inference/).waitFor();
            await page.locator('#collab-runs').selectOption(stopped._id);
            await page.getByText(/--resume-from example-stopped/).waitFor();
            assert.equal(await page.locator('#collab-report table').count(), 0);
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            history = null;
            await page.locator('#collab-refresh').click();
            await page.getByText(/Could not read the comparison/).waitFor();
            await page.close();
        }
        assert.deepEqual(errors, []);
        assert(calls.every(method => method === 'GET'));
        console.log('Collaboration planner and report passed at 320, 390 and 1366 px.');
    } finally {
        await browser?.close();
        server.close();
    }
}

exercise().catch(error => { console.error(error); process.exitCode = 1; });
