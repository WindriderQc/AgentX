import { apiFetch } from '../utils/api.js';

const api = '/benchmark/api/benchmark/collaboration';
const names = { solo: 'Solo', independent: 'Independent', council: 'Council', board: 'Note board' };
const suites = { math: 'Exact arithmetic', repo: 'Repository repairs' };
const field = id => document.getElementById('collab-' + id);
const number = n => Number.isFinite(n) ? n.toLocaleString('en') : '—';
const percent = n => Number.isFinite(n) ? number(Math.round(n * 1000) / 10) + '%' : '—';
const trials = plan => `${plan.tasks.length} task${plan.tasks.length === 1 ? '' : 's'} × ${plan.repeats} repetition${plan.repeats === 1 ? '' : 's'}`;
const signed = n => (n > 0 ? '+' : '') + number(n);

function node(tag, text) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    return element;
}

function phaseBudget(plan) {
    if (!plan.caps) return 'Separate drafts for each team · ' + number(plan.tokens) + ' tokens per team call';
    const { draft, revision, synthesis } = plan.caps;
    return 'Shared drafts · ' + number(draft) + ' tokens per draft · ' + number(revision)
        + ' per revision · ' + number(synthesis) + ' for synthesis';
}

function patchTable(entries) {
    function applies(totals) {
        if (!totals) return '—';
        const n = Object.values(totals).reduce((a, b) => a + b, 0);
        if (!n) return '—';
        return number(totals.applies || 0) + ' / ' + number(n);
    }
    const edits = Boolean(entries[0][1].selection);
    const problems = edits ? ['Invalid range', 'Overlap', 'No change', 'Git rejected'] : ['Wrong counts', 'Context mismatch'];
    return table('Patch checks before tests', ['Strategy', 'Drafts apply', 'Revisions apply', edits ? 'Originals apply' : 'Finals apply',
        ...problems, 'Malformed', 'Scope', 'Missing or cut'],
    entries.map(([key, { patches }]) => {
        const final = patches.final || {};
        return [names[key], applies(patches.draft), applies(patches.revision), applies(final),
            ...(edits ? [final.range || 0, final.overlap || 0, final.unchanged || 0] : [final.hunk_counts || 0]),
            final.context || 0, final.malformed || 0, final.scope || 0,
            (final.missing || 0) + (final.truncated || 0)];
    }));
}

function selectionTable(entries) {
    return table('Revision fallback', ['Strategy', 'Passed before', 'Replaced', 'Recovered', 'Applicable after', 'Passed after'],
        entries.map(([key, { trials, passed, selection }]) => {
            const fraction = value => number(value) + ' / ' + number(trials);
            return [names[key], fraction(selection.originalPassed), number(selection.fallbackUsed),
                number(selection.fallbackPassed), fraction(selection.applicable), fraction(passed)];
        }));
}

function priorityTable(entries) {
    return table('Revision priority', ['Team', 'Skipped synthesis', 'Direct passes', 'Syntheses', 'Chair passes', 'Replaced', 'Final passes'],
        entries.filter(([, arm]) => arm.team).map(([key, { trials, passed, selection: s }]) => [
            names[key], number(s.directUsed), number(s.directPassed), number(s.syntheses), number(s.synthesisPassed),
            number(s.fallbackUsed), number(passed) + ' / ' + number(trials)
        ]));
}

function fallbackCauses(entries) {
    return table('Fallback by cause', ['Team', 'Original problem', 'Failures', 'Replaced', 'Recovered'],
        entries.filter(([, arm]) => arm.team).flatMap(([key, { trials, patches, selection }]) => [
            [names[key], 'Patch did not apply', number(trials - (patches.final.applies || 0)),
                number(selection.fallbackUsed - selection.publicFallbackUsed),
                number(selection.fallbackPassed - selection.publicFallbackPassed)],
            [names[key], 'Public test failed', number(selection.publicFailures),
                number(selection.publicFallbackUsed), number(selection.publicFallbackPassed)]
        ]));
}

function trialOutcome(trial, key) {
    const outcome = trial.outcomes[key].replaceAll('_', ' ');
    const patch = trial.patches?.[key];
    const direct = trial.directSeats?.[key];
    if (direct) return outcome + ' via revision ' + direct + ' (no synthesis)';
    const fallback = trial.fallbacks?.[key];
    if (fallback) {
        const reason = fallback.originalOutcome === 'public_failed' ? 'failed public test' : patch;
        return outcome + ' via revision ' + fallback.seat + ' (original ' + reason + ')';
    }
    return patch && patch !== 'applies' ? outcome + ' (' + patch.replaceAll('_', ' ') + ')' : outcome;
}

function table(title, headings, rows) {
    const wrap = node('div');
    wrap.className = 'collaboration-scroll';
    wrap.tabIndex = 0;
    wrap.setAttribute('role', 'region');
    wrap.setAttribute('aria-label', title);
    const grid = node('table');
    grid.append(node('caption', title));
    const header = grid.createTHead().insertRow();
    for (const name of headings) {
        const th = node('th', name);
        th.scope = 'col';
        header.append(th);
    }
    const body = grid.createTBody();
    for (const [label, ...cells] of rows) {
        const tr = body.insertRow();
        const th = node('th', label);
        th.scope = 'row';
        tr.append(th, ...cells.map(value => node('td', value)));
    }
    wrap.append(grid);
    return wrap;
}

function renderReport(run) {
    const { report, plan } = run;
    const status = field('status');
    if (run.status !== 'completed' || report?.kind !== 'measured' || report.planFingerprint !== plan.fingerprint) {
        const advice = run.status === 'reconcile' ? ' Reconcile the original request before scheduling another run.' : '';
        const carried = run.carriedCalls || 0;
        const progress = plan.revisionPriority ? `${run.callsStarted} new calls started · up to ${plan.calls} total` : `${run.callsStarted} of ${plan.calls - carried} new calls started`;
        status.textContent = `${run.status} · ${progress}. No complete comparison.${advice}`;
        const owner = field('report');
        if (run.controlVersion === 1 && ['running', 'preparing'].includes(run.status)) {
            owner.append(node('p', 'Owner shell in Benchmark · stop after the current inference and discard the unfinished trial.'),
                node('code', `node scripts/collaboration-evaluation.js --stop --request-id ${run._id}`));
        } else if (run.status === 'stopping') {
            owner.append(node('p', 'Stop requested. Wait for terminal inference and both native releases before restarting Core.'));
        } else if (run.status === 'stopped') {
            const callsPerTrial = plan.calls / (plan.tasks.length * plan.repeats);
            owner.append(node('p', 'Native releases confirmed. Check the checkpoint in the owner shell.'),
                node('code', `node scripts/collaboration-evaluation.js --status --request-id ${run._id}`),
                node('p', `Resume the original plan under a new approved queue ID with --resume-from ${run._id}. An unfinished trial replays ${plan.revisionPriority ? 'up to' : 'all'} ${callsPerTrial} calls.`));
        }
        return;
    }
    status.textContent = `${suites[plan.suite]} · ${trials(plan)} · ${plan.seats} members · ${number(plan.armBudget)} output tokens per strategy and task · first seed ${plan.seed}`;
    const target = field('report');
    if (run.resumeFrom) target.append(node('p',
        `Resumed from ${run.resumeFrom} · ${run.carriedCalls} prior calls retained · ${run.callsStarted} new calls. Discarded trials are excluded.`));
    const entries = Object.entries(report.strategies);
    const contrasts = report.comparisons;
    target.append(node('p', phaseBudget(plan)));
    if (report.execution) {
        const { calls, reusedDrafts, inputTokens, outputTokens } = report.execution;
        target.append(node('p', `${number(calls)} actual calls · ${number(reusedDrafts)} draft calls saved · ${number(inputTokens)} input tokens · ${number(outputTokens)} output tokens. Each strategy below includes its full standalone draft cost.`));
    }
    const hint = node('p', 'Scroll tables sideways to inspect every column.');
    hint.className = 'collaboration-scroll-hint';
    target.append(hint,
        table('Final answers and cost', ['Strategy', 'Passed', 'Accuracy', 'Calls', 'Input tokens', 'Output tokens', 'Mean time', 'Truncated calls'],
            entries.map(([key, arm]) => [
                names[key], `${arm.passed} / ${arm.trials}`, percent(arm.finalAccuracy), number(arm.calls),
                number(arm.inputTokens), number(arm.outputTokens), number(arm.meanDurationMs) + ' ms', number(arm.truncated)
            ])),
        node('p', 'Tokens are totals. Mean time covers one attempt at a task, including all team calls and excluding grading. A dash indicates unavailable evidence.'),
        table('Paired differences in accuracy', ['Comparison', 'Change (points)', '95% interval', 'Wins', 'Ties', 'Losses', 'Same drafts'],
            contrasts.map(c => [
                `${names[c.strategy]} vs ${names[c.baseline]}`, signed(c.deltaPoints),
                c.interval95Points?.map(signed).join(' to ') ?? '—', c.wins, c.ties, c.losses,
                c.matchingDrafts == null ? '—' : `${c.matchingDrafts} / ${c.wins + c.ties + c.losses}`
            ])),
        node('p', 'Wins and losses count paired trials. Intervals resample tasks after averaging repetitions. Same drafts counts trials with identical first answers from every member.')
    );
    if (report.bySeed?.length > 1) {
        target.append(table('Tasks passed by starting seed', ['Seed', ...Object.values(names)],
            report.bySeed.map(row => [String(row.seed), ...Object.keys(names).map(s =>
                number(row.passed[s]) + ' / ' + number(plan.tasks.length))])));
    }
    if (plan.fallback) {
        target.append(patchTable(entries),
            node('p', 'Benchmark builds a diff from numbered line replacements. Problems count original Solo and chair answers before fallback.'),
            plan.revisionPriority ? priorityTable(entries) : selectionTable(entries),
            node('p', 'If the chair patch cannot apply, the first applicable revision in seat order replaces it. Recovered counts replacements that pass all tests. Chair statistics below use the original answer.'));
        if (plan.revisionPriority) {
            target.append(node('p', `${report.execution.skippedSyntheses} syntheses skipped. The first applicable revision passing the public test wins in seat order. A chair answers only if none qualify. Hidden and regression tests affect only the score.`));
        }
        if (plan.publicFallback) {
            target.append(fallbackCauses(entries), node('p', 'If the chair patch applies but fails the public test, the first revision that passes that test replaces it. Hidden and regression tests affect the score only. Each answer can be replaced once.'));
        }
    } else if (plan.patchValidation) {
        target.append(patchTable(entries), node('p', 'The last five columns explain final patch problems. Only editable files are checked before review and synthesis. Final success also requires the isolated tests.'));
    }
    if (contrasts.some(c => c.lowPairCount)) {
        target.append(node('p', 'Few distinct tasks. Treat these differences as exploratory.'));
    }
    const teamRows = entries.filter(([, arm]) => arm.team).map(([key, { team }]) => [
        names[key], percent(team.initialAccuracy), percent(team.revisedAccuracy), number(team.corrected),
        number(team.regressed), `${team.sawPeer} / ${team.samples}`, percent(team.anyRevisedPassRate),
        number(team.missedBySynthesis), number(team.solvedBySynthesis)
    ]);
    target.append(
        table('Revision and synthesis', ['Strategy', 'Draft accuracy', 'Revised accuracy', 'Corrected', 'Regressed', 'Saw peer', 'Any revision correct', 'Chair missed', 'Chair solved'], teamRows),
        node('p', 'Corrections and regressions count individual answers. The chair misses when a correct revision exists and its own answer fails. The chair solves when all revisions fail and its own answer passes.')
    );
    const board = report.strategies.board.team;
    if (board.notesWithApplicablePatch != null) {
        target.append(node('p', `${board.notesWithApplicablePatch} of ${board.samples} shared drafts included both a CHECK line and an applicable patch.`));
    }
    target.append(node('p', board.sawPeer
        ? `The board received ${board.notesWritten} checks from ${board.samples} drafts. A peer check was available for ${board.sawPeer} revisions.`
        : 'No board revision received a peer check. This run cannot show the effect of sharing notes.'));
    const details = node('details');
    details.append(node('summary', 'Inspect individual trials'));
    if (report.execution) {
        details.append(table('Synthesis with identical inputs', ['Comparison', 'Same inputs', 'Different verdicts'],
            contrasts.filter(c => c.baseline !== 'solo').map(c => [`${names[c.strategy]} vs ${names[c.baseline]}`,
                number(c.matchingChairInputs), number(c.discordantChairVerdicts)])));
    }
    details.append(
        table('Verifier outcomes', [plan.seeds ? 'Task · trial seed' : 'Task · repeat', ...Object.values(names)], report.trials.map(trial => [
            `${trial.taskId} · ${trial.seed ?? trial.repeat}`, ...Object.keys(names).map(key => trialOutcome(trial, key))
        ])),
        node('p', `${plan.protocol} · Plan ${plan.fingerprint} · Artifact ${run.contract.digest} · Context ${number(run.contract.context)} tokens`));
    target.append(details);
}

let planVersion = 0;
async function updatePlan() {
    const version = ++planVersion;
    const estimate = field('estimate');
    const controls = field('controls');
    field('check').hidden = true;
    if (!controls.checkValidity()) {
        estimate.textContent = 'Choose a whole starting seed between 1 and 2,147,000,000.';
        return;
    }
    estimate.textContent = 'Calculating the comparison budget…';
    try {
        const params = new URLSearchParams(new FormData(controls));
        const { data: plan } = await apiFetch(api + '/plan?' + params);
        if (version !== planVersion) return;
        estimate.textContent = `${trials(plan)} · ${plan.revisionPriority ? 'up to ' : ''}${number(plan.calls)} calls · ${number(plan.armBudget)} output tokens per strategy and task · ${number(plan.maxGeneratedTokens)} maximum output tokens overall. ${phaseBudget(plan)}.`
            + (plan.seeds ? ' Starting seeds ' + plan.seeds.join(', ') + '.' : '')
            + (plan.draftFormat ? ' Each draft starts with one CHECK line followed by REPLACE blocks.' : '')
            + (plan.fallback ? ' Benchmark builds and checks the diffs. If a chair patch cannot apply, the first applicable revision wins.' : '')
            + (plan.revisionPriority ? ' The first applicable revision passing the public test skips synthesis.' : '')
            + (plan.publicFallback ? ' If it applies but fails the public test, the first revision passing that test wins.' : '');
        field('command').textContent = `npm run evaluate:collaboration --prefix benchmark -- --dry-run --suite ${plan.suite} --seats ${plan.seats} --tokens ${plan.tokens} --repeats ${plan.repeats} --seed ${plan.seed}`;
        field('check').hidden = false;
    } catch {
        if (version === planVersion) estimate.textContent = 'Planning unavailable. Check the options and update the plan to try again.';
    }
}

let historyVersion = 0;
async function loadHistory(refresh) {
    const version = ++historyVersion;
    const select = field('runs');
    const status = field('status');
    field('report').replaceChildren();
    status.textContent = 'Reading experiment records…';
    try {
        if (refresh) {
            const current = select.value;
            const { data: runs } = await apiFetch(api);
            if (version !== historyVersion) return;
            select.replaceChildren(...runs.map(run =>
                new Option(`${run._id} · ${run.model} · ${suites[run.plan.suite]} · ${run.status}`, run._id)));
            select.parentElement.hidden = !runs.length;
            if (!runs.length) {
                status.textContent = 'No collaboration runs recorded. Offline checks leave this history empty.';
                return;
            }
            if (runs.some(run => run._id === current)) select.value = current;
        }
        const { data: run } = await apiFetch(api + '/' + encodeURIComponent(select.value));
        if (version === historyVersion) renderReport(run);
    } catch {
        if (version !== historyVersion) return;
        field('report').replaceChildren();
        status.textContent = 'Could not read the comparison. Refresh history to try again.';
    }
}

const panel = document.getElementById('benchmark-collaboration');
if (panel) {
    let loaded = false;
    const open = () => {
        if (!panel.open || loaded) return;
        loaded = true;
        updatePlan();
        loadHistory(true);
    };
    field('controls').addEventListener('submit', event => {
        event.preventDefault();
        updatePlan();
    });
    field('controls').addEventListener('change', updatePlan);
    field('controls').elements.seed.addEventListener('input', () => {
        planVersion++;
        field('check').hidden = true;
        field('estimate').textContent = 'Update the plan to apply the new seed.';
    });
    field('refresh').addEventListener('click', () => loadHistory(true));
    field('runs').addEventListener('change', () => loadHistory(false));
    panel.addEventListener('toggle', open);
    if (location.hash === '#' + panel.id) panel.open = true;
    open();
}
