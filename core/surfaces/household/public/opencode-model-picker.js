/* The personal surface reads only the models offered by Core for this instance. */
window.OpenCodeModelPicker = {
  fields: `<div id="ocSettings" hidden>
    <label class="ss-field">Modèle OpenCode<select id="ocModel"></select></label>
    <label class="ss-field">Titre du fil<input id="ocTitle" maxlength="120" placeholder="Facultatif"></label>
    <span id="ocNotice" class="ss-hint" role="status"></span>
    <button type="button" id="ocRefresh" class="ss-link">Actualiser les modèles</button>
    <small id="ocNativeSession" class="ss-hint" hidden></small>
  </div>`,
  mount(el, api) {
    const field = el('ocSettings'), picker = el('ocModel'), title = el('ocTitle'), notice = el('ocNotice');
    let active = false, locked = false, session, catalog, failure, summaryChanged, generation = 0;
    function draw() {
      const selected = session ? session.openCodeModel || catalog?.defaultModel : picker.value || catalog?.defaultModel;
      const row = catalog?.models.find(model => model.key === selected);
      const choices = [...(catalog?.models || [])];
      if (selected && !row) choices.unshift({ key: selected, label: selected, available: false });
      picker.replaceChildren(...choices.map(model => {
        const option = new Option(model.label + (model.available ? '' : ' (indisponible)'), model.key);
        option.disabled = !model.available;
        return option;
      }));
      picker.value = selected || '';
      title.disabled = picker.disabled = locked || Boolean(session);
      if (session) title.value = session.label || '';
      const message = failure || (!catalog ? 'Chargement des modèles…' : !row?.available
        ? 'Modèle indisponible. Actualisez le catalogue ou choisissez un autre modèle pour un nouveau fil.'
        : session && !session.openCodeModel ? 'Ancien fil : le prochain message utilisera ce modèle.' : '');
      notice.textContent = message;
      const native = el('ocNativeSession');
      native.hidden = !session?.openCodeSessionId;
      native.textContent = native.hidden ? '' : 'Session OpenCode : ' + session.openCodeSessionId;
      summaryChanged?.();
    }
    async function refresh() {
      const revision = ++generation;
      failure = ''; catalog = null; draw();
      try {
        const next = await api('/api/voice-personas/private/opencode-models');
        if (revision !== generation) return;
        catalog = next;
      } catch {
        if (revision !== generation) return;
        failure = 'Catalogue OpenCode indisponible. Réessayez avant de parler.';
      }
      draw();
    }
    picker.onchange = draw;
    el('ocRefresh').onclick = refresh;
    return {
      render(backend, current, busy, changed) {
        summaryChanged = changed;
        const nextActive = backend === 'opencode';
        field.hidden = !nextActive;
        const entered = nextActive && !active;
        active = nextActive; session = current; locked = busy;
        if (!active) return;
        if (entered) void refresh();
        else draw();
      },
      selection() {
        const key = session?.openCodeModel || picker.value || catalog?.defaultModel;
        return { ...(key && { openCodeModel: key }), label: title.value.trim() };
      },
      summary() { return picker.selectedOptions[0]?.textContent || ''; },
      reset() {
        ++generation; active = false; session = null; catalog = null;
        title.value = ''; picker.replaceChildren(); notice.textContent = '';
      },
    };
  },
};
