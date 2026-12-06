'use strict';

(function expose(root) {
  const ENDPOINT = '/api/voice-personas/private/contextual-images/preferences';

  function mount({ host, api }) {
    const button = document.createElement('button');
    button.className = 'button';
    button.type = 'button';
    button.textContent = 'Réglages des images';
    button.setAttribute('aria-haspopup', 'dialog');
    button.hidden = true;
    host.append(button);
    const dialog = document.createElement('dialog');
    dialog.className = 'screen-commands-dialog contextual-images-dialog';
    dialog.setAttribute('aria-labelledby', 'contextualImagesTitle');
    dialog.innerHTML = `<form>
      <header><h2 id="contextualImagesTitle">Images contextuelles</h2><button type="button" data-close aria-label="Fermer">×</button></header>
      <fieldset class="image-settings-fields" disabled>
        <label>Prompt de scène <textarea name="prompt" required rows="8" aria-describedby="contextualImagesHelp"></textarea></label>
        <small id="contextualImagesHelp">Core applique ce prompt aux échanges récents pour choisir une nouvelle scène.</small>
        <div class="image-settings-grid">
          <label>Échanges inclus <select name="turns"></select></label>
          <label>Intervalle minimal (s) <input name="intervalSeconds" type="number" required></label>
          <label>Résolution <select name="size"></select></label>
        </div>
      </fieldset>
      <output role="status" aria-live="polite"></output>
      <footer>
        <button type="button" class="button" data-default>Prompt par défaut</button>
        <button type="button" class="button" data-reload>Recharger</button>
        <button type="submit" class="button" data-save>Enregistrer</button>
      </footer>
    </form>`;
    document.body.append(dialog);
    const form = dialog.querySelector('form'), fields = form.elements, status = dialog.querySelector('output');
    const reset = dialog.querySelector('[data-default]'), reload = dialog.querySelector('[data-reload]');
    const save = dialog.querySelector('[data-save]'), group = dialog.querySelector('fieldset');
    let saved = null, busy = false;

    function sync() {
      group.disabled = save.disabled = reset.disabled = busy || !saved;
      reload.disabled = busy;
    }
    function render(view) {
      saved = view;
      const byKey = Object.fromEntries(view.catalog.map(field => [field.key, field]));
      const turnRange = byKey.turns;
      fields.turns.replaceChildren(...Array.from({ length: turnRange.max - turnRange.min + 1 }, (_, i) => {
        const count = turnRange.min + i;
        return new Option(String(count), String(count));
      }));
      fields.size.replaceChildren(...byKey.size.choices.map(choice => new Option(choice.label, choice.value)));
      fields.prompt.maxLength = byKey.prompt.maxLength;
      fields.intervalSeconds.min = byKey.intervalSeconds.min;
      fields.intervalSeconds.max = byKey.intervalSeconds.max;
      fields.intervalSeconds.step = byKey.intervalSeconds.step;
      for (const [key, value] of Object.entries(view.values)) fields.namedItem(key).value = value;
    }
    async function load() {
      busy = true; sync(); status.textContent = 'Chargement…';
      try { render(await api(ENDPOINT)); status.textContent = ''; }
      catch (error) { status.textContent = error.message || 'Réglages indisponibles.'; }
      finally { busy = false; sync(); }
    }
    button.onclick = () => { dialog.showModal(); void load(); };
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    reload.onclick = () => void load();
    reset.onclick = () => { fields.prompt.value = saved.defaults.prompt; fields.prompt.focus(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (!saved || busy) return;
      busy = true; sync(); status.textContent = 'Enregistrement…';
      const values = { prompt: fields.prompt.value, turns: Number(fields.turns.value),
        intervalSeconds: Number(fields.intervalSeconds.value), size: fields.size.value };
      try {
        render(await api(ENDPOINT, { method: 'PUT', body: JSON.stringify({ revision: saved.revision, values }) }));
        status.textContent = 'Enregistré. Ces réglages s’appliquent aux prochaines images.';
      } catch (error) { status.textContent = error.message || 'Enregistrement impossible.'; }
      finally { busy = false; sync(); }
    };
    sync();
    return { visible(value) { button.hidden = !value; if (!value && dialog.open) dialog.close(); },
      destroy() { button.remove(); dialog.remove(); } };
  }

  root.NestorContextualImagesSettings = Object.freeze({ mount });
}(typeof window === 'undefined' ? globalThis : window));
