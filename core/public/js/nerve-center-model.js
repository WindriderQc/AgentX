/**
 * Nerve Center — Principal model and runtime topology.
 *
 * Core keeps one principal choice (Standard or Abliterated, served as
 * agentx-primary) on one host. Its card and the runtime topology card sit
 * behind two icons (a dock) placed in the header of the live card of the
 * machine that hosts the principal model; each icon pops its card over the
 * page. Until that card exists (or if no machine matches), the dock stays in
 * its own "Principal model and topology" section. The dock is built once per
 * load and moved, never rebuilt, when the live cards refresh, so a choice in
 * progress keeps its state. While its cards are closed, it refreshes its data
 * in place at most once a minute, so a page left open never pops an old mode.
 * This stays the one place that changes the principal model.
 */
(function () {
    'use strict';

    const shared = window.NerveCenterShared;
    const principalCard = window.NerveCenterPrincipalModel;
    const topologyCard = window.NerveCenterRuntimeTopology;
    const state = { principal: null, topology: null };
    const esc = value => shared.escapeHtml(String(value ?? ''));

    function addressOf(url) {
        try { return new URL(url).hostname; } catch (_) { return ''; }
    }

    // Held by reference: a detached panel is not in the document, so no id lookup finds it.
    let panelNode = null;
    function panel() { return panelNode || document.getElementById('ncModelPanel'); }

    // The machine address that hosts the principal model, or null.
    function principalAddress() {
        return state.principal?.hostUrl ? addressOf(state.principal.hostUrl) || null : null;
    }

    // Move the panel into the matching machine card, or back to its section.
    function place() {
        const node = panel();
        const section = document.getElementById('sectionModel');
        const body = document.getElementById('sectionModelBody');
        if (!node || !section || !body) return false;
        const address = principalAddress();
        const slot = address
            ? [...document.querySelectorAll('[data-model-slot]')].find(el => el.dataset.modelSlot === address) : null;
        const target = slot || body;
        if (node.parentNode !== target) target.appendChild(node);
        section.hidden = Boolean(slot);
        return Boolean(slot);
    }

    // The live cards keep the panel out of their re-render, then call place().
    function detach() {
        const node = panel();
        if (node && node.parentNode) node.parentNode.removeChild(node);
        return node;
    }

    function openCard() {
        try { return panel()?.querySelector?.('.nc-pop:popover-open') || null; } catch (_) { return null; }
    }

    // After a change rebuilt the dock, show again the card the operator had open.
    function reopenCard(id) {
        const pop = id ? document.getElementById(id) : null;
        if (!pop?.showPopover || openCard()) return;
        pop.showPopover({ source: document.querySelector?.(`[popovertarget="${id}"]`) || undefined });
    }

    // An open card or a focused control keeps the live refresh from moving the dock
    // (a moved pop-over closes).
    function holdsFocus() {
        const node = panel();
        if (!node) return false;
        return Boolean((document.activeElement && node.contains(document.activeElement)) || openCard());
    }

    function dockButton(id, popId, icon, kind, info) {
        const classes = ['nc-dock-btn', kind, info.attention ? 'attention' : '', info.switching ? 'switching' : ''].filter(Boolean).join(' ');
        return `<button type="button" class="${classes}" id="${id}" popovertarget="${popId}"
            title="${esc(info.title)}" aria-label="${esc(info.title)}"><i class="fas ${icon}" aria-hidden="true"></i></button>`;
    }

    function dockHtml() {
        const principalInfo = principalCard.summary?.(state.principal) || { title: 'Principal model' };
        const topologyInfo = topologyCard.summary?.(state.topology) || null;
        const topologyHtml = topologyCard.build(state.topology);
        return `<div class="nc-model-dock" id="ncModelPanel" role="group" aria-label="Principal model and runtime topology">
            <div class="nc-dock-item">
                ${dockButton('ncPrincipalToggle', 'ncPrincipalPop', 'fa-brain', 'principal', principalInfo)}
                <div class="nc-pop" id="ncPrincipalPop" popover="auto" role="dialog" aria-label="Principal model">${principalCard.build(state.principal)}</div>
            </div>
            ${topologyHtml ? `<div class="nc-dock-item">
                ${dockButton('ncTopologyToggle', 'ncTopologyPop', 'fa-diagram-project', 'mode', topologyInfo || { title: 'Runtime mode' })}
                <div class="nc-pop" id="ncTopologyPop" popover="auto" role="dialog" aria-label="Runtime mode">${topologyHtml}</div>
            </div>` : ''}
        </div>`;
    }

    // Pop-overs live in the top layer: place each under its icon, inside the window.
    function position(pop) {
        const button = document.querySelector?.(`[popovertarget="${pop.id}"]`);
        if (!button || !pop.matches?.(':popover-open')) return;
        const anchor = button.getBoundingClientRect();
        const width = pop.offsetWidth;
        const left = Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12));
        const below = window.innerHeight - anchor.bottom - 22;
        const above = anchor.top - 22;
        const up = below < 260 && above > below;
        pop.style.left = `${Math.round(left)}px`;
        pop.style.top = up ? 'auto' : `${Math.round(anchor.bottom + 10)}px`;
        pop.style.bottom = up ? `${Math.round(window.innerHeight - anchor.top + 10)}px` : 'auto';
        pop.style.maxHeight = `${Math.round(Math.max(200, up ? above : below))}px`;
        pop.style.setProperty('--nc-caret-x', `${Math.round(anchor.left + anchor.width / 2 - left)}px`);
        pop.classList.toggle('up', up);
    }

    // A card stays invisible until it is placed, so it never flashes at the page centre.
    function wireDock(node) {
        node?.querySelectorAll?.('.nc-pop').forEach(pop => pop.addEventListener('toggle', event => {
            if (event.newState === 'open') position(pop);
            pop.classList.toggle('placed', event.newState === 'open');
        }));
    }

    let windowWired = false;
    function wireWindow() {
        if (windowWired || typeof window.addEventListener !== 'function') return;
        windowWired = true;
        const follow = () => { const pop = openCard(); if (pop) position(pop); };
        window.addEventListener('resize', follow);
        window.addEventListener('scroll', follow, { passive: true, capture: true });
    }

    const STALE_MS = 60000;
    let loadedAt = 0;
    let refreshing = false;

    async function readModel() {
        const [principalJson, topologyJson] = await Promise.all([
            shared.fetchJson('/api/nerve-center/principal-model'),
            // Read-only and optional: a failure leaves the topology card out.
            shared.fetchJson('/api/nerve-center/runtime-topology').catch(() => null)
        ]);
        return {
            principal: principalJson.status === 'success' ? principalJson.data : null,
            topology: topologyJson?.status === 'success' ? topologyJson.data : null
        };
    }

    // After a change: reload the dock and the live cards, then reopen the card in use.
    async function reload() {
        const reopen = openCard()?.id || null;
        await loadModel();
        await window.NerveCenterLive?.loadLive?.({ quiet: true });
        reopenCard(reopen);
    }

    function attachDock() {
        principalCard.attach(state.principal, reload);
        topologyCard.attach?.(state.topology, reload);
        wireDock(panelNode);
        wireWindow();
        loadedAt = Date.now();
    }

    /**
     * Rebuild the dock in place when its data is over a minute old and nobody
     * uses it. The live refresh calls it; a failed read waits for the next one.
     */
    async function refresh({ now = Date.now() } = {}) {
        const old = panelNode;
        if (refreshing || !old?.parentNode || now - loadedAt < STALE_MS || holdsFocus()) return false;
        // A running switch is followed by its card, which reloads the dock when it ends.
        if (topologyCard.summary?.(state.topology)?.switching) return false;
        refreshing = true;
        try {
            const next = await readModel();
            if (!next.principal || panelNode !== old || !old.parentNode || holdsFocus()) return false;
            Object.assign(state, next);
            const holder = document.createElement('div');
            holder.innerHTML = dockHtml();
            const fresh = holder.firstElementChild;
            old.replaceWith(fresh);
            panelNode = fresh;
            attachDock();
            return true;
        } catch (_) {
            return false;
        } finally {
            refreshing = false;
        }
    }

    async function loadModel() {
        const body = document.getElementById('sectionModelBody');
        if (!body) return;
        shared.trackSectionFocus?.(body);
        detach();
        panelNode = null;
        shared.renderSectionLoading(body, 'Loading the principal model...');
        try {
            const firstPrincipal = !state.principal;
            Object.assign(state, await readModel());
            body.innerHTML = dockHtml();
            panelNode = document.getElementById('ncModelPanel');
            attachDock();
            // The live cards may have rendered first: let them name the principal host.
            place();
            if (firstPrincipal && state.principal && document.querySelector('[data-model-slot]')) {
                window.NerveCenterLive?.loadLive?.({ quiet: true });
            }
            shared.restoreSectionFocus?.(body);
        } catch (err) {
            console.error('[NerveCenter] loadModel failed', err);
            shared.renderSectionError(body, `Failed to load the principal model: ${err.message}`);
            const section = document.getElementById('sectionModel');
            if (section) section.hidden = false;
        } finally {
            shared.finishSectionLoad(body);
        }
    }

    window.NerveCenterModel = { loadModel, refresh, place, detach, holdsFocus, principalAddress, state };
})();
