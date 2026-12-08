(function () {
    'use strict';

    // Runtime topology (#360): the modes the instance declared for a GPU host
    // group, which one is running, and the switch between them. A switch drains
    // the group, so it needs a typed confirmation. The card reads only Core:
    // it stays readable when the host actuator is unreachable. It opens as a
    // compact pop-over card from the machine card's mode icon.
    const shared = window.NerveCenterShared;

    const STATUS = {
        active: 'Active', partial: 'Partly running', inactive: 'Inactive'
    };
    const GROUP_STATE = {
        active: null,
        conflict: 'More than one mode looks active: check the endpoints.',
        transitional: 'No mode is fully running: a mode is starting, stopping or missing a pin.',
        none_active: 'No declared mode is running.'
    };
    const REASON = {
        not_registered: 'not a registered inference host',
        offline: 'runtime not reachable',
        no_pins: 'no pinned model',
        pins_not_resident: 'pinned model not loaded'
    };
    const STEPS = ['requested', 'draining', 'actuating', 'loading', 'verifying', 'active'];
    const STATE_LABEL = {
        requested: 'Requested',
        draining: 'Draining the group (waiting for running work)',
        actuating: 'Switching the runtime services',
        loading: 'Loading the pinned models',
        verifying: 'Checking residency, a test answer and pin drift',
        rolling_back: 'Rolling back to the previous mode',
        active: 'Active',
        refused: 'Refused (nothing changed)',
        rolled_back: 'Rolled back: the previous mode serves again',
        uncertain: 'Uncertain: the group stays fenced until operator recovery'
    };
    const WHY = {
        host_busy: 'other work holds the group (a workload, a claim or a maintenance lease)',
        drain_timeout: 'running requests did not finish within the drain bound',
        benchmark_claim_active: 'a Benchmark claim holds a host of the group',
        maintenance_recovery_required: 'a maintenance lease waits for operator recovery',
        already_active: 'the target was already running',
        core_restarted: 'Core restarted during the switch',
        actuator_not_reached: 'the host actuator was not reached',
        actuator_not_configured: 'no host actuator is configured'
    };
    const TERMINAL = ['active', 'refused', 'rolled_back', 'uncertain'];
    const POLL_MS = 3000;

    function esc(value) { return shared.escapeHtml(String(value ?? '')); }

    function why(reason) {
        if (!reason) return '';
        return WHY[reason] || reason.replace(/_/g, ' ');
    }

    function confirmationPhrase(groupId, mode) {
        return `SWITCH ${groupId} TO ${mode}`;
    }

    function endpointRow(endpoint) {
        const pins = endpoint.pins.length
            ? endpoint.pins.map(pin => `${esc(pin.model)}${pin.contextSize ? ` · ${esc(pin.contextSize)}` : ''}`).join(', ')
            : 'no pin';
        const state = endpoint.ready ? 'ready' : esc(REASON[endpoint.reason] || endpoint.reason || 'unknown');
        const gpus = endpoint.resources.length ? (endpoint.resources.length === 1 ? '1 GPU' : `${endpoint.resources.length} GPUs`) : '';
        const where = String(endpoint.url || '').replace(/^https?:\/\//, '');
        return `<li class="nc-topology-endpoint${endpoint.ready ? ' ready' : ''}">
            <span class="nc-topology-role">${esc(endpoint.role)}</span>
            <code title="${esc(endpoint.url)}">${esc(where)}</code>${endpoint.hostName ? ` <span class="nc-muted">${esc(endpoint.hostName)}</span>` : ''}
            ${gpus ? `<span class="nc-muted">· ${esc(gpus)}</span>` : ''}
            <span class="nc-topology-endpoint-foot"><span class="nc-topology-pins">${pins}</span><span class="nc-topology-state">${state}</span></span>
        </li>`;
    }

    /** The word beside a mode in the switch list. */
    function modeState(mode, activeMode, intendedMode) {
        if (mode.id === activeMode) return 'running now';
        if (intendedMode && mode.id === intendedMode) return 'starting';
        if (mode.status === 'partial') return STATUS.partial.toLowerCase();
        return 'parked';
    }

    // Endpoints of one mode, inside the folded details.
    function modeBlock(mode, activeMode, intendedMode) {
        return `<div class="nc-topology-mode" data-topology-mode="${esc(mode.id)}">
            <div class="nc-topology-mode-head"><strong>${esc(mode.label)}</strong>
                <span class="nc-muted">${esc(STATUS[mode.status] || mode.status)} · ${esc(modeState(mode, activeMode, intendedMode))}</span></div>
            <ul class="nc-topology-endpoints">${mode.endpoints.map(endpoint => endpointRow(endpoint)).join('')}</ul>
        </div>`;
    }

    function time(value) {
        return value ? new Date(value).toLocaleTimeString() : '';
    }

    /** Progress or receipt of one switch record. */
    function progressHtml(record) {
        if (!record) return '';
        const reached = new Set((record.transitions || []).map(item => item.state));
        const terminal = TERMINAL.includes(record.state);
        const steps = STEPS.map(step => {
            const done = reached.has(step) && (step !== record.state || terminal);
            const current = step === record.state && !terminal;
            return `<li class="${current ? 'nc-step-current' : done ? 'nc-step-done' : 'nc-step-pending'}">${esc(STATE_LABEL[step])}${current ? ' …' : done ? ' ✓' : ''}</li>`;
        }).join('');
        const lines = [`<strong>${esc(record.fromMode || '?')} → ${esc(record.targetMode)}</strong>: ${esc(STATE_LABEL[record.state] || record.state)}`];
        if (record.reason) lines.push(`Reason: ${esc(why(record.reason))}`);
        if (record.message && !terminal) lines.push(esc(record.message));
        if (record.blockers?.length) {
            lines.push(`Waiting for: ${record.blockers.map(item => esc(`${item.kind || 'work'}${item.owner ? ` (${item.owner})` : ''}`)).join(', ')}`);
        }
        const verification = record.verification;
        if (terminal && verification?.residency) {
            const resident = verification.residency.every(item => item.ok) ? 'all pins on GPU at their context' : 'residency incomplete';
            const smoke = verification.smoke ? (verification.smoke.every(item => item.ok) ? 'test answer ok' : 'test answer failed') : null;
            const drift = verification.drift ? `pin drift ${verification.drift.status}` : null;
            lines.push(esc([resident, smoke, drift].filter(Boolean).join(' · ')));
            const unverified = (verification.context || []).filter(item => item.status !== 'verified');
            if (unverified.length) {
                lines.push(esc(`Context not yet measured by the Profiler: ${unverified.map(item => `${item.url} (${item.pinnedContext || '?'})`).join(', ')}`));
            }
        }
        if (record.timings?.totalMs) lines.push(`Took ${esc(Math.round(record.timings.totalMs / 1000))} s.`);
        if (record.state === 'uncertain') {
            lines.push('Read the actuator status for this request, bring the host to a known mode, then recover the maintenance lease (Operations guide, “Switching modes”).');
        }
        const when = record.finishedAt ? `Ended ${esc(time(record.finishedAt))}.` : record.createdAt ? `Started ${esc(time(record.createdAt))}.` : '';
        return `<div class="nc-topology-progress" data-switch-state="${esc(record.state)}">
            <p>${lines.join('<br>')}</p>
            ${record.state === 'refused' && !reached.has('actuating') ? '' : `<ol class="nc-topology-steps">${steps}</ol>`}
            <p class="nc-muted">Switch ${esc(record.requestId)}. ${when}</p>
        </div>`;
    }

    function switching(group) {
        const info = group.switch || {};
        return Boolean(info.inProgress || (info.last && !TERMINAL.includes(info.last.state)));
    }

    // Why the modes cannot be picked right now, or ''.
    function blockedReason(group) {
        const info = group.switch || {};
        if (!info.actuatorConfigured) return 'Switching is not available: no host actuator is configured (AGENTX_TOPOLOGY_ACTUATORS_JSON).';
        if (switching(group)) return 'A switch is running.';
        if (group.state !== 'active') return 'A switch needs exactly one running mode.';
        return '';
    }

    function modeChoice(group, mode, blocked) {
        const info = group.switch || {};
        const on = mode.id === group.activeMode;
        const intended = !on && info.intendedMode && mode.id === info.intendedMode;
        return `<div class="nc-choice${on ? ' is-on' : ''}${intended ? ' is-next' : ''}" data-topology-choice="${esc(mode.id)}">
            <button type="button" class="nc-choice-pick nc-topology-target" role="radio" aria-checked="${on}"
                data-group="${esc(group.id)}" data-mode="${esc(mode.id)}" ${on || blocked ? 'disabled' : ''}>
                <span class="nc-choice-dot" aria-hidden="true"></span>
                <span class="nc-choice-name">${esc(mode.label)}</span>
                <span class="nc-choice-state">${esc(modeState(mode, group.activeMode, info.intendedMode))}</span>
            </button>
        </div>`;
    }

    function confirmBlock(group) {
        return `<div class="nc-pop-confirm nc-topology-confirm" data-group="${esc(group.id)}" hidden>
            <p class="nc-pop-warn"><i class="fas fa-triangle-exclamation" aria-hidden="true"></i>
                Drains this group for 5 to 15 min: requests wait or get “topology switch in progress”. Models reload; prompt caches are lost.</p>
            <label class="nc-pop-hint">Type <code class="nc-topology-phrase"></code> to confirm</label>
            <input type="text" class="nc-topology-phrase-input" data-group="${esc(group.id)}" autocomplete="off" spellcheck="false"
                aria-label="Confirmation phrase">
            <div class="nc-pop-actions">
                <button type="button" class="nc-btn nc-btn-go nc-topology-confirm-go" data-group="${esc(group.id)}" disabled>Switch now</button>
                <button type="button" class="nc-btn nc-btn-quiet nc-topology-confirm-cancel" data-group="${esc(group.id)}">Cancel</button>
            </div>
        </div>`;
    }

    function groupBlock(group, labelled) {
        const info = group.switch || {};
        const record = info.last || null;
        const running = switching(group);
        const blocked = blockedReason(group);
        const notes = [GROUP_STATE[group.state], record?.state === 'uncertain' ? STATE_LABEL.uncertain : null, blocked || null]
            .filter(Boolean);
        // The receipt and endpoints fold away; they open while a switch runs.
        return `<section class="nc-topology-group" data-topology-group="${esc(group.id)}" data-active-mode="${esc(group.activeMode || '')}">
            ${labelled ? `<h5 class="nc-topology-group-title">${esc(group.label)}</h5>` : ''}
            <div class="nc-choice-list" role="radiogroup" aria-label="${esc(group.label)} mode">
                ${group.modes.map(mode => modeChoice(group, mode, blocked)).join('')}
            </div>
            ${notes.map(note => `<p class="nc-pop-note"><i class="fas fa-circle-exclamation" aria-hidden="true"></i> ${esc(note)}</p>`).join('')}
            ${info.actuatorConfigured ? confirmBlock(group) : ''}
            <details class="nc-topology-details"${running ? ' open' : ''}>
                <summary>${running ? 'Switch progress' : 'Last switch and endpoints'}</summary>
                <div class="nc-topology-progress-slot" id="ncTopologyProgress-${esc(group.id)}">${progressHtml(record)}</div>
                ${group.modes.map(mode => modeBlock(mode, group.activeMode, info.intendedMode)).join('')}
            </details>
        </section>`;
    }

    function card(body, sub = '') {
        return `<div class="nc-pop-card" id="ncTopologyCard">
            <header class="nc-pop-head">
                <span class="nc-pop-icon mode" aria-hidden="true"><i class="fas fa-diagram-project"></i></span>
                <div class="nc-pop-heading">
                    <h4 class="nc-pop-title">Runtime mode</h4>
                    ${sub ? `<span class="nc-pop-sub">${sub}</span>` : ''}
                </div>
            </header>
            ${body}
        </div>`;
    }

    function build(topology) {
        if (!topology || !topology.configured) return '';
        if (!topology.valid) {
            return card('<p class="nc-pop-note"><i class="fas fa-circle-exclamation" aria-hidden="true"></i> The topology declaration is invalid; fix AGENTX_RUNTIME_TOPOLOGY_JSON in the instance env file.</p>');
        }
        const single = topology.groups.length === 1;
        const sub = single ? esc(topology.groups[0].label) : 'Parked modes are stopped on purpose, without alerts';
        return card(topology.groups.map(group => groupBlock(group, !single)).join(''),
            `${sub}${topology.observedAt ? ` · <span title="Observed">${esc(time(topology.observedAt))}</span>` : ''}`);
    }

    /** Icon title and state for the dock button, or null when no mode is declared. */
    function summary(topology) {
        if (!topology || !topology.configured) return null;
        if (!topology.valid) return { title: 'Runtime mode: the declaration is invalid', attention: true, switching: false };
        const label = group => group.modes.find(mode => mode.id === group.activeMode)?.label || 'none running';
        const groups = topology.groups;
        return {
            title: groups.length === 1 ? `Runtime mode: ${label(groups[0])}` : `Runtime modes: ${groups.map(group => `${group.label} ${label(group)}`).join(', ')}`,
            attention: groups.some(group => group.state !== 'active' || group.switch?.last?.state === 'uncertain'),
            switching: groups.some(switching)
        };
    }

    function newRequestId() {
        const random = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        return `nc-${random}`.slice(0, 100);
    }

    async function submitSwitch(fetchJson, body) {
        const reply = await fetchJson('/api/nerve-center/runtime-topology/switch', {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
        });
        if (reply.status !== 'success') throw new Error(reply.message || 'The switch was refused');
        return reply.data;
    }

    /** Follow a switch until it ends; `onUpdate` gets each record. */
    async function followSwitch(fetchJson, requestId, onUpdate, { sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), limit = 1200 } = {}) {
        for (let read = 0; read < limit; read += 1) {
            let record = null;
            try {
                const reply = await fetchJson(`/api/nerve-center/runtime-topology/switch/${encodeURIComponent(requestId)}`);
                record = reply.status === 'success' ? reply.data : null;
            } catch { record = null; } // a missed read is retried; the switch runs in Core
            if (record) {
                onUpdate(record);
                if (TERMINAL.includes(record.state)) return record;
            }
            await sleep(POLL_MS);
        }
        return null;
    }

    // Outline the mode waiting for its confirmation (null clears it).
    function markPicked(card, groupId, mode) {
        card.querySelectorAll?.(`[data-topology-group="${groupId}"] .nc-choice`)?.forEach(choice => {
            choice.classList.toggle('is-picked', choice.dataset.topologyChoice === mode);
        });
    }

    function attach(topology, reload, { doc = document, fetchJson = shared.fetchJson, toast = globalThis.Toast } = {}) {
        if (!topology?.configured || !topology.valid) return;
        const card = doc.getElementById('ncTopologyCard');
        if (!card) return;
        for (const group of topology.groups) {
            const info = group.switch || {};
            const slot = doc.getElementById(`ncTopologyProgress-${group.id}`);
            const update = record => { if (slot) slot.innerHTML = progressHtml(record); };
            const pending = info.inProgress?.id || (info.last && !TERMINAL.includes(info.last.state) ? info.last.requestId : null);
            if (pending) followSwitch(fetchJson, pending, update).then(() => reload());
        }
        const confirmOf = groupId => card.querySelector(`.nc-topology-confirm[data-group="${groupId}"]`);
        // Picking a parked mode opens the typed confirmation for it.
        card.querySelectorAll('.nc-topology-target').forEach(pick => pick.addEventListener('click', () => {
            const groupId = pick.dataset.group;
            const confirm = confirmOf(groupId);
            if (!confirm) return;
            confirm.dataset.target = pick.dataset.mode;
            markPicked(card, groupId, pick.dataset.mode);
            confirm.querySelector('.nc-topology-phrase').textContent = confirmationPhrase(groupId, pick.dataset.mode);
            confirm.hidden = false;
            const input = confirm.querySelector('.nc-topology-phrase-input');
            input.value = '';
            confirm.querySelector('.nc-topology-confirm-go').disabled = true;
            input.focus?.();
        }));
        card.querySelectorAll('.nc-topology-phrase-input').forEach(input => input.addEventListener('input', () => {
            const groupId = input.dataset.group;
            const go = card.querySelector(`.nc-topology-confirm-go[data-group="${groupId}"]`);
            go.disabled = input.value.trim() !== confirmationPhrase(groupId, confirmOf(groupId).dataset.target);
        }));
        card.querySelectorAll('.nc-topology-confirm-cancel').forEach(button => button.addEventListener('click', () => {
            confirmOf(button.dataset.group).hidden = true;
            markPicked(card, button.dataset.group, null);
        }));
        card.querySelectorAll('.nc-topology-confirm-go').forEach(button => button.addEventListener('click', async () => {
            const groupId = button.dataset.group;
            const group = topology.groups.find(item => item.id === groupId);
            const confirm = confirmOf(groupId);
            const targetMode = confirm.dataset.target;
            const input = card.querySelector(`.nc-topology-phrase-input[data-group="${groupId}"]`);
            if (!targetMode || input.value.trim() !== confirmationPhrase(groupId, targetMode)) return;
            button.disabled = true;
            const slot = doc.getElementById(`ncTopologyProgress-${groupId}`);
            const update = record => { if (slot) slot.innerHTML = progressHtml(record); };
            try {
                const record = await submitSwitch(fetchJson, { groupId, targetMode,
                    expectedActiveMode: group.activeMode, requestId: newRequestId() });
                confirm.hidden = true;
                const details = slot?.closest?.('details');
                if (details) details.open = true;
                doc.getElementById('ncTopologyToggle')?.classList?.add('switching');
                update(record);
                const final = await followSwitch(fetchJson, record.requestId, update);
                if (final?.state === 'active') toast?.success?.(`Topology: ${groupId} runs ${final.targetMode}`);
                else if (final) toast?.error?.(`Topology switch ${STATE_LABEL[final.state] || final.state}${final.reason ? `: ${why(final.reason)}` : ''}`);
            } catch (error) {
                toast?.error?.(error.message);
                button.disabled = false;
            } finally {
                await reload();
            }
        }));
    }

    window.NerveCenterRuntimeTopology = { build, attach, summary, progressHtml, confirmationPhrase, followSwitch, submitSwitch };
})();
