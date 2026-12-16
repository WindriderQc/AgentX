// Catalog progress belongs to a single model, host and quality cohort. The
// current board subset and number of attempts cannot tell us which IDs to run.
import { previewCompletion, startCompletion } from './api.js';
import { esc, shortCohort } from './verdict.js';

function validCounts(progress) {
    return progress && Number.isSafeInteger(progress.total) && progress.total > 0
        && Number.isSafeInteger(progress.covered) && progress.covered >= 0 && progress.covered <= progress.total
        && progress.missing === progress.total - progress.covered;
}

export function catalogProgressHtml(entry, { compact = false, focused = false } = {}) {
    const progress = entry.catalogProgress;
    if (!validCounts(progress)) return '';
    const { covered, total, missing, canComplete } = progress;
    const { model, host, qualityCohortFingerprint: cohort } = entry;
    const label = focused ? 'Distinct questions covered in this selection' : 'Distinct questions with a grade or confirmed budget failure in this series, across all levels';
    const unit = missing === 1 ? 'prompt' : 'prompts';
    const full = `Resume · ${missing} missing ${unit}`;
    const mode = { on: 'reasoning on', off: 'reasoning off' }[entry.reasoningMode];
    const action = missing && canComplete === true && cohort && model && host
        ? `<button type="button" class="cb-complete" aria-haspopup="dialog"
            data-completion="${esc(JSON.stringify({ model, host, cohort }))}" title="${full}"
            data-reasoning="${mode || ''}"
            aria-label="${full} for ${esc(model)} on ${esc(entry.hostName || host)} in series ${esc(shortCohort(cohort))}${mode ? ', ' + mode : ''}">${compact ? 'Resume' : full}</button>`
        : compact ? '' : `<span>${missing ? missing + ' missing · Cannot resume this series' : 'Catalog complete'}</span>`;
    return `<div class="cb-catalog">
        <span title="${label}">${covered}/${total}${compact ? '<span class="lb-sr"> prompts</span>' : ' prompts'}</span>
        <progress max="${total}" value="${covered}" aria-label="${label}"></progress>
        ${action}</div>`;
}

// Ask for the current server-side plan before any launch. Refuse a preview
// covering another target or a number of runs we cannot explain to the user.
export function checkedPlan(response, source) {
    const p = response?.data;
    const target = Array.isArray(p?.targets) && p.targets.length === 1 ? p.targets[0] : null;
    if (response?.status !== 'success' || !validCounts(p) || !p.missing || p.limit !== source.limit
        || p.testCount !== Math.min(source.limit ?? p.missing, p.missing)
        || !target || target.model !== source.model || target.host !== source.host || target.missing !== p.missing
        || p.model !== source.model || p.host !== source.host || p.cohort !== source.cohort
        || typeof p.token !== 'string' || !p.token.trim()) {
        throw new Error('No matching completion plan. Refresh the leaderboard before trying again.');
    }
    return p;
}

function confirmationHtml(plan) {
    const left = plan.missing - plan.testCount;
    return `<p><strong>${plan.covered}/${plan.total}</strong> covered · ${plan.missing} missing</p>
        <p><strong>${plan.testCount} ${plan.testCount === 1 ? 'question' : 'questions'} this time.</strong>
        ${left ? `${left} left if all are scored.` : 'This covers the entire remainder if all are scored.'}</p>
        <p>One live batch on the model and judge hosts. Time varies. The next batch needs your confirmation.</p>`;
}

function planDialog(source, mode) {
    const dialog = document.createElement('dialog');
    dialog.className = 'cb-completion-dialog';
    dialog.setAttribute('aria-labelledby', 'cb-completion-title');
    dialog.innerHTML = `<h2 id="cb-completion-title">Resume benchmark</h2>
        <p><strong>${esc(source.model)}</strong>${mode ? ' · ' + esc(mode) : ''}<br>${esc(source.host)} · Series ${esc(shortCohort(source.cohort))}</p>
        <label class="cb-batch-size">Batch size
            <select data-limit>
                <option value="1">1 question</option>
                <option value="4">Up to 4 questions</option>
                <option value="8" selected>Up to 8 questions</option>
                <option value="16">Up to 16 questions</option>
                <option value="all">All remaining questions</option>
            </select>
        </label>
        <div role="status" aria-live="polite">Checking for missing prompts…</div>
        <footer>
            <button type="button" data-dismiss autofocus>Cancel</button>
            <button type="button" class="cb-complete" data-launch hidden></button>
        </footer>`;
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.querySelector('[data-dismiss]').addEventListener('click', () => dialog.close());
    dialog.showModal();
    return dialog;
}

const installed = new WeakSet();
export function wireCatalogCompletion(main) {
    if (installed.has(main)) return;
    installed.add(main);
    // The model index, its series rows and detail sheets share one launch
    // guard, even when client-side sorting replaces their DOM nodes.
    let pending = false;
    let current;
    const submitted = new Set();
    main.addEventListener('click', async event => {
        const button = event.target.closest('button[data-completion]');
        if (!button || pending || current?.open || !main.contains(button)) return;
        const key = button.dataset.completion;
        const source = JSON.parse(key);
        const dialog = planDialog(source, button.dataset.reasoning);
        current = dialog;
        const status = dialog.querySelector('[role="status"]');
        const dismiss = dialog.querySelector('[data-dismiss]');
        const launch = dialog.querySelector('[data-launch]');
        const size = dialog.querySelector('[data-limit]');
        const monitor = '<a href="/benchmark/">Open live batch</a>';
        const finish = message => {
            launch.hidden = true;
            size.disabled = true;
            status.innerHTML = message;
            dismiss.textContent = 'Close';
            dismiss.disabled = false;
            dismiss.focus();
        };
        if (submitted.has(key)) {
            finish(`A launch was already requested. Check the live batch and refresh the leaderboard. ${monitor}`);
            return;
        }
        let plan, revision = 0;
        const review = async () => {
            if (pending || !dialog.open) return;
            const request = ++revision;
            plan = null;
            launch.hidden = true;
            status.textContent = 'Checking for missing prompts…';
            const choice = size.value === 'all' ? source : { ...source, limit: Number(size.value) };
            try {
                const response = await previewCompletion(choice);
                if (!dialog.open || request !== revision) return;
                plan = checkedPlan(response, choice);
                status.innerHTML = confirmationHtml(plan);
                launch.textContent = `Run ${plan.testCount} ${plan.testCount === 1 ? 'test' : 'tests'}`;
                launch.hidden = false;
            } catch (error) {
                if (dialog.open && request === revision) finish(esc(error.message));
            }
        };
        size.addEventListener('change', review);
        launch.addEventListener('click', async () => {
            if (!plan || !dialog.open || pending || submitted.has(key)) return;
            pending = true;
            submitted.add(key);
            size.disabled = launch.disabled = dismiss.disabled = true;
            const keepOpen = e => e.preventDefault();
            dialog.addEventListener('cancel', keepOpen);
            status.textContent = 'Starting batch…';
            try {
                const result = await startCompletion({ ...source, token: plan.token, limit: plan.limit });
                if (result?.status !== 'success' || !result.data?.batch_id) throw new Error('Missing batch receipt.');
                finish(`Batch ${esc(result.data.batch_id)} started. ${monitor} and refresh this page after scoring to see updated coverage.`);
            } catch (error) {
                if (error.status >= 400 && error.status < 500) {
                    submitted.delete(key);
                    finish(`${esc(error.message)} Refresh the leaderboard to check current coverage.`);
                } else {
                    finish(`Launch unconfirmed. Check the live batch before retrying. ${monitor} · ${esc(error.message)}`);
                }
            } finally {
                pending = false;
                dialog.removeEventListener('cancel', keepOpen);
            }
        });
        await review();
    });
}
