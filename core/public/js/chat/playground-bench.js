/* Playground test bench: host, model and persona one click away.
   These selects own nothing. They mirror the canonical controls of the
   "Take the controls" drawer and drive them with the same change events. */
(function (root, factory) {
  const api = factory(root);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.AgentXPlaygroundBench = api;
})(typeof window === 'undefined' ? globalThis : window, function (root) {
  'use strict';
  const ROUTED = [['quick', 'Auto · Fast'], ['standard', 'Auto · Balanced'], ['deep', 'Auto · Deep reasoning']];
  const optionList = select => Array.from(select?.options || [])
    .map(option => ({ value: option.value, label: option.textContent.trim(), disabled: option.disabled === true }));

  // The route select folds the routed modes and the explicit hosts into one choice.
  function routeGroups(hosts = []) {
    return [
      { label: 'Core chooses host and model', options: ROUTED.map(([mode, label]) => ({ value: 'mode:' + mode, label })) },
      // The drawer spells out each host address; the bench keeps the name and its model count.
      { label: 'You choose', options: hosts.filter(host => host.value).map(host => ({ ...host, value: 'host:' + host.value, label: host.label.replace(/\s*\(https?:\/\/[^)]*\)/, '') })) }
    ].filter(group => group.options.length);
  }
  function routeValue(mode, host) {
    return mode === 'manual' ? 'host:' + (host || '') : 'mode:' + (ROUTED.some(([id]) => id === mode) ? mode : 'standard');
  }
  // What a route choice means for the canonical controls.
  function routeChange(value) {
    const [kind, ...rest] = String(value || '').split(':'), id = rest.join(':');
    if (kind === 'host' && id) return { mode: 'manual', host: id };
    return { mode: ROUTED.some(([mode]) => mode === id) ? id : 'standard', host: null };
  }

  // What Core's routing gives a routed mode before any turn is sent. Fast and Deep
  // ride one fixed lane. Balanced classifies each turn, so it has one answer only
  // when every lane it can land on shares a model and a host.
  function expectedRoute(mode, routing) {
    if (!routing?.taskModels) return null;
    const fixed = routing.modeTasks?.[mode];
    const tasks = fixed ? [fixed] : mode === 'standard' ? routing.taskTypes || [] : [];
    const entries = tasks.map(task => routing.taskModels[task]);
    if (!entries.length || entries.some(entry => !entry?.model)) return null;
    const targets = new Map(entries.map(entry => [entry.model + '\u0000' + (entry.host || ''), entry]));
    if (targets.size > 1) return { varies: targets.size };
    const [entry] = targets.values();
    return { model: entry.model, host: routing.hostNames?.[entry.host] || entry.host || '' };
  }
  function expectedLabel(route) {
    if (!route) return 'Chosen by Core';
    return route.varies ? 'Varies per message · ' + route.varies + ' routes' : [route.model, route.host].filter(Boolean).join(' · ');
  }

  function fill(select, groups, value) {
    const signature = JSON.stringify(groups);
    if (select.dataset.signature !== signature) {
      const doc = select.ownerDocument;
      const option = item => { const node = doc.createElement('option'); node.value = item.value; node.textContent = item.label; node.disabled = item.disabled === true; return node; };
      select.replaceChildren(...groups.map(group => {
        if (!group.label) return group.options.map(option);
        const node = doc.createElement('optgroup'); node.label = group.label; node.append(...group.options.map(option)); return node;
      }).flat());
      select.dataset.signature = signature;
    }
    if (select.value !== value) select.value = value;
  }

  function mount(doc = root.document) {
    const bench = doc.getElementById('chatBench');
    const routing = doc.getElementById('routingModeSelect'), host = doc.getElementById('hostInput');
    const model = doc.getElementById('modelSelect'), prompt = doc.getElementById('promptSelect');
    const route = doc.getElementById('benchRoute'), benchModel = doc.getElementById('benchModel'), persona = doc.getElementById('benchPersona');
    if (!bench || !routing || !host || !model || !prompt || !route || !benchModel || !persona) return null;
    const fire = select => select.dispatchEvent(new root.Event('change', { bubbles: true }));

    function sync() {
      const manual = routing.value === 'manual';
      fill(route, routeGroups(optionList(host)), routeValue(routing.value, host.value));
      // Routed modes resolve the model on the server: the bench shows what the routing
      // gives right now. The list of models belongs to an explicit host.
      const expected = manual ? null : expectedRoute(routing.value, root.AgentXPlaygroundRouting);
      const installed = optionList(model).filter(item => item.value);
      const hostLabel = host.selectedOptions?.[0]?.textContent?.replace(/\s*\(https?:\/\/[^)]*\)/, '').trim() || 'selected host';
      const choices = manual ? [{ options: optionList(model) }] : [
        { options: [{ value: '', label: expectedLabel(expected) }] },
        { label: 'Select manually on ' + hostLabel, options: installed }
      ];
      fill(benchModel, choices.filter(group => group.options.length), manual ? model.value : '');
      benchModel.disabled = manual ? model.disabled : !installed.some(item => !item.disabled);
      benchModel.title = manual ? 'Choose a model on this host' : 'Keep automatic routing or select an installed model on this host';
      fill(persona, [{ options: optionList(prompt) }], prompt.value);
      persona.disabled = prompt.disabled;
      bench.dataset.mode = manual ? 'manual' : 'routed';
    }

    route.addEventListener('change', () => {
      const next = routeChange(route.value);
      const modeChanged = routing.value !== next.mode;
      routing.value = next.mode;
      if (next.host && host.value !== next.host) { host.value = next.host; fire(host); }
      if (modeChanged) fire(routing);
      sync();
    });
    benchModel.addEventListener('change', () => {
      if (!benchModel.value) return;
      if (routing.value === 'manual') {
        model.value = benchModel.value;
        fire(model);
      } else {
        doc.dispatchEvent(new root.CustomEvent('agentx:playground-select-model', {
          detail: { model: benchModel.value, host: host.value }
        }));
      }
      sync();
    });
    doc.getElementById('benchTune')?.addEventListener('click', () => {
      const drawer = doc.getElementById('toggleConfigBtn');
      if (drawer?.getAttribute('aria-expanded') !== 'true') drawer?.click();
      const precision = doc.getElementById('headerDevToggle');
      if (precision?.getAttribute('aria-pressed') !== 'true') precision?.click();
      const section = doc.getElementById('tuningHeader');
      if (section?.getAttribute('aria-expanded') !== 'true') section?.click();
      section?.focus();
    });
    persona.addEventListener('change', () => { prompt.value = persona.value; fire(prompt); sync(); });

    const observer = new root.MutationObserver(sync);
    for (const select of [routing, host, model, prompt]) observer.observe(select, { childList: true, subtree: true, attributes: true, characterData: true });
    doc.addEventListener('change', event => { if ([routing, host, model, prompt].includes(event.target)) sync(); });
    // Some paths set a canonical value without an event; a choice always starts from the current state.
    bench.addEventListener('pointerdown', sync, true);
    bench.addEventListener('focusin', sync);
    root.addEventListener?.('agentx:playground-cockpit-ready', sync);
    doc.addEventListener('agentx:playground-routing', sync);
    sync();
    return { sync };
  }

  if (root.document) {
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', () => mount(), { once: true });
    else mount();
  }
  return { mount, routeGroups, routeValue, routeChange, expectedRoute, expectedLabel };
});
