(function () {
    'use strict';

    // The principal card: the Standard/Abliterated switch and the model each
    // option names. The operator chooses both models here; the product ships none.
    // It opens as a compact pop-over card from the machine card's brain icon.
    const shared = window.NerveCenterShared;
    const esc = value => shared.escapeHtml(String(value ?? ''));

    function compactTokens(size) {
        const value = Number(size);
        return Number.isFinite(value) && value > 0 ? `${Math.floor(value / 1000)}K ctx` : '';
    }

    function choiceLabel(principalModel) {
        return principalModel?.options?.find(option => option.value === principalModel.selected)?.label || '';
    }

    /** Icon title and attention flag for the dock button. */
    function summary(principalModel) {
        if (!principalModel) return null;
        const label = choiceLabel(principalModel);
        const attention = !principalModel.available
            || principalModel.options.some(option => !option.model)
            || Boolean(principalModel.model && !principalModel.selected)
            || Boolean(principalModel.divergentRoutes?.length);
        return {
            title: `Principal model: ${label || 'none'}${principalModel.model ? ` · ${principalModel.model}` : ''}`,
            attention
        };
    }

    function optionRow(option, principalModel) {
        const inUse = option.value === principalModel.selected;
        const pickable = principalModel.available && Boolean(option.model) && !inUse;
        return `<div class="nc-choice${inUse ? ' is-on' : ''}" data-option="${esc(option.value)}">
            <button type="button" class="nc-choice-pick nc-principal-pick" role="radio" aria-checked="${inUse}"
                data-option="${esc(option.value)}" ${pickable ? '' : 'disabled'}>
                <span class="nc-choice-dot" aria-hidden="true"></span>
                <span class="nc-choice-name">${esc(option.label)}</span>
                <code class="nc-choice-model">${option.model ? esc(option.model) : 'Not set'}</code>
                ${inUse ? '<span class="nc-choice-state">in use</span>' : ''}
            </button>
            <button type="button" class="nc-icon-btn nc-principal-edit" data-option="${esc(option.value)}"
                aria-label="Choose the ${esc(option.label)} model" title="Choose the ${esc(option.label)} model"><i class="fas fa-pen" aria-hidden="true"></i></button>
        </div>`;
    }

    function notes(principalModel) {
        const unset = principalModel.options.filter(option => !option.model);
        const lines = [];
        if (!principalModel.model) lines.push('Configure the principal pin first.');
        if (unset.length) {
            lines.push(`Choose a model installed on ${esc(principalModel.hostUrl || 'the principal host')} for ${unset.map(option => esc(option.label)).join(' and ')}. Nothing loads until you apply a choice.`);
        }
        if (principalModel.model && !principalModel.selected) {
            lines.push(`The pin (${esc(principalModel.model)}) is neither choice; name it as one to use the switch.`);
        }
        if (principalModel.divergentRoutes?.length) {
            lines.push(`Routes on this host that name an unpinned model block the switch: ${principalModel.divergentRoutes.map(task => esc(task)).join(', ')}.`);
        }
        return lines.map(line => `<p class="nc-pop-note"><i class="fas fa-circle-exclamation" aria-hidden="true"></i> ${line}</p>`).join('');
    }

    function build(principalModel) {
        if (!principalModel) return '';
        const context = compactTokens(principalModel.contextSize);
        return `<div class="nc-pop-card" id="ncPrincipalCard">
            <header class="nc-pop-head">
                <span class="nc-pop-icon principal" aria-hidden="true"><i class="fas fa-brain"></i></span>
                <div class="nc-pop-heading">
                    <h4 class="nc-pop-title">Principal model</h4>
                    <span class="nc-pop-sub">Main chats, automatic chats and DSH</span>
                </div>
                ${context ? `<span class="nc-pop-meta" title="Context: ${esc(principalModel.contextSize)} tokens">${esc(context)}</span>` : ''}
            </header>
            <div class="nc-choice-list" role="radiogroup" aria-label="Principal model">
                ${principalModel.options.map(option => optionRow(option, principalModel)).join('')}
            </div>
            <div class="nc-pop-confirm" id="ncPrincipalConfirm" hidden>
                <span class="nc-pop-confirm-text" id="ncPrincipalConfirmText"></span>
                <div class="nc-pop-actions">
                    <button type="button" id="ncPrincipalApply" class="nc-btn nc-btn-go">Load</button>
                    <button type="button" id="ncPrincipalConfirmCancel" class="nc-btn nc-btn-quiet">Cancel</button>
                </div>
            </div>
            <div id="ncPrincipalEditor" class="nc-pop-confirm nc-principal-editor" hidden>
                <label for="ncPrincipalModelPick" id="ncPrincipalEditorLabel" class="nc-pop-confirm-text"></label>
                <select id="ncPrincipalModelPick" class="nc-inline-select"></select>
                <span class="nc-pop-hint" id="ncPrincipalEditorNote"></span>
                <div class="nc-pop-actions">
                    <button type="button" id="ncPrincipalSave" class="nc-btn nc-btn-go">Save</button>
                    <button type="button" id="ncPrincipalCancel" class="nc-btn nc-btn-quiet">Cancel</button>
                </div>
            </div>
            ${notes(principalModel)}
        </div>`;
    }

    async function putJson(url, body) {
        const reply = await shared.fetchJson(url, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...body, requestId: globalThis.crypto?.randomUUID?.() })
        });
        if (reply.status !== 'success') throw new Error(reply.message || 'The change failed');
        return reply.data;
    }

    // Outline the option waiting for its confirmation (null clears it).
    function markPicked(card, value) {
        card.querySelectorAll('.nc-choice').forEach(choice => choice.classList.toggle('is-picked', choice.dataset.option === value));
    }

    function attachSwitch(principalModel, reload) {
        const card = document.getElementById('ncPrincipalCard');
        const confirm = document.getElementById('ncPrincipalConfirm');
        const button = document.getElementById('ncPrincipalApply');
        if (!card || !confirm || !button) return;
        card.querySelectorAll('.nc-principal-pick').forEach(pick => pick.addEventListener('click', () => {
            const option = principalModel.options.find(entry => entry.value === pick.dataset.option);
            if (!option || option.value === principalModel.selected) return;
            document.getElementById('ncPrincipalEditor').hidden = true;
            document.getElementById('ncPrincipalConfirmText').innerHTML = `Switch to <strong>${esc(option.label)}</strong>? It loads <code>${esc(option.model)}</code> now; a busy host refuses.`;
            button.dataset.option = option.value;
            markPicked(card, option.value);
            confirm.hidden = false;
            button.focus();
        }));
        document.getElementById('ncPrincipalConfirmCancel')?.addEventListener('click', () => {
            confirm.hidden = true;
            markPicked(card, null);
        });
        button.addEventListener('click', async () => {
            button.disabled = true;
            button.textContent = 'Loading…';
            try {
                const data = await putJson('/api/nerve-center/principal-model', {
                    selected: button.dataset.option, expectedModel: principalModel.model });
                Toast.success(`Principal model: ${data.model}`);
                shared.invalidateEcosystemSnapshot();
            } catch (error) { Toast.error(error.message); }
            finally { await reload(); }
        });
    }

    async function openEditor(principalModel, option) {
        const editor = document.getElementById('ncPrincipalEditor');
        const pick = document.getElementById('ncPrincipalModelPick');
        const save = document.getElementById('ncPrincipalSave');
        const inUse = option.value === principalModel.selected;
        document.getElementById('ncPrincipalConfirm').hidden = true;
        document.getElementById('ncPrincipalEditorLabel').textContent = `${option.label} model`;
        document.getElementById('ncPrincipalEditorNote').textContent = inUse
            ? 'In use: saving loads it on the principal host now.'
            : 'Saving only names it; it loads when you switch to this option.';
        save.textContent = inUse ? 'Save and load' : 'Save';
        save.dataset.option = option.value;
        pick.innerHTML = '<option value="">Loading installed models…</option>';
        pick.disabled = true;
        save.disabled = true;
        editor.hidden = false;
        try {
            const reply = await shared.fetchJson('/api/nerve-center/principal-model/installed');
            const models = reply.status === 'success' ? reply.data.models : [];
            if (!models.length) throw new Error(reply.message || 'The principal host lists no model');
            pick.innerHTML = models.map(name => `<option value="${esc(name)}" ${name === option.model ? 'selected' : ''}>${esc(name)}</option>`).join('');
            pick.disabled = false;
            save.disabled = false;
            pick.focus();
        } catch (error) {
            pick.innerHTML = '<option value="">No model listed</option>';
            Toast.error(error.message);
        }
    }

    function attachEditor(principalModel, reload) {
        const card = document.getElementById('ncPrincipalCard');
        if (!card) return;
        card.querySelectorAll('.nc-principal-edit').forEach(button => button.addEventListener('click', () => {
            const option = principalModel.options.find(entry => entry.value === button.dataset.option);
            if (option) openEditor(principalModel, option);
        }));
        document.getElementById('ncPrincipalCancel')?.addEventListener('click', () => {
            document.getElementById('ncPrincipalEditor').hidden = true;
        });
        const save = document.getElementById('ncPrincipalSave');
        save?.addEventListener('click', async () => {
            const model = document.getElementById('ncPrincipalModelPick').value;
            if (!model) return;
            save.disabled = true;
            save.textContent = 'Saving…';
            try {
                await putJson('/api/nerve-center/principal-model/choices', {
                    option: save.dataset.option, model,
                    expectedRevision: principalModel.choicesRevision, expectedModel: principalModel.model });
                Toast.success(`${save.dataset.option === 'standard' ? 'Standard' : 'Abliterated'}: ${model}`);
                shared.invalidateEcosystemSnapshot();
            } catch (error) { Toast.error(error.message); }
            finally { await reload(); }
        });
    }

    function attach(principalModel, reload) {
        if (!principalModel) return;
        attachSwitch(principalModel, reload);
        attachEditor(principalModel, reload);
    }

    window.NerveCenterPrincipalModel = { build, attach, summary, compactTokens };
})();
