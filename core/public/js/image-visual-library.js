/* global ImageTextProject */
(function (root) {
  'use strict';

  const base = '/api/images/visuals';
  const limit = 8, maxBytes = 8 * 1024 * 1024;
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const digest = /^[a-f0-9]{64}$/;
  const categories = { logo: 'Logo', photo: 'Photo', character: 'Character', background: 'Background', other: 'Other' };
  const requestOptions = { credentials: 'same-origin', redirect: 'error', cache: 'no-store' };
  const versionPath = item => base + '/' + item.id + '/versions/' + item.version;
  const validItem = item => item && uuid.test(item.id) && digest.test(item.sha256) &&
    Number.isSafeInteger(item.version) && item.version >= 1 && typeof item.name === 'string' &&
    Array.isArray(item.aliases) && item.aliases.every(alias => typeof alias === 'string') &&
    Object.hasOwn(categories, item.category) && typeof item.archived === 'boolean' &&
    ['image/png', 'image/jpeg'].includes(item.mime);
  const notice = message => Object.assign(new Error(message), { notice: true });

  function init({ editor, getContext, fetchImpl = root.fetch.bind(root) }) {
    const panel = document.getElementById('image-visual-library');
    if (!panel) return null;
    const $ = id => document.getElementById('image-visual-' + id);
    const engine = root.ImageTextProject, events = [];
    let selected = null, draft = null, pending = null, existing = null;
    let busy = false, destroyed = false, offset = 0, total = 0;
    let searchTimer = null, listing = null, listFailed = false;
    const listen = (element, name, handler) => {
      element.addEventListener(name, handler);
      events.push(() => element.removeEventListener(name, handler));
    };
    const node = (tag, text) => {
      const el = document.createElement(tag);
      el.textContent = text;
      return el;
    };
    const feedback = (status = '', error = '', duplicate = null) => {
      existing = duplicate;
      $('existing').hidden = !existing;
      $('status').textContent = status;
      $('error').textContent = error;
      $('error').hidden = !error;
      if (error) $('feedback').scrollIntoView({ block: 'nearest' });
    };
    const sharing = root.ImageVisualSharing?.init({
      fetchImpl, requestOptions, listen, refresh,
      onConflict() {
        selected = null; inspect();
        feedback('', 'This visual or its Family copy changed. Select it again to check the latest version.');
        void browse(offset);
      }
    });
    const blocked = () => busy || Boolean(pending) || destroyed || Boolean(sharing?.locked());
    function currentRender() {
      const { operation: op, locked } = getContext() || {};
      return !locked && op?.state === 'completed' && op.runtimeRestored === true &&
        uuid.test(op.id) && digest.test(op.artifact?.sha256) ? op : null;
    }
    function refresh() {
      const disabled = blocked(), result = currentRender();
      sharing?.disable(busy || Boolean(pending) || destroyed);
      $('file').disabled = disabled;
      $('result').disabled = disabled || !result;
      $('draft').disabled = disabled;
      $('search').disabled = $('archived').disabled = disabled;
      $('prev').disabled = disabled || Boolean(listing) || !offset;
      $('next').disabled = disabled || Boolean(listing) || offset + limit >= total;
      for (const button of $('list').children) {
        button.disabled = disabled;
        button.setAttribute('aria-pressed', String(button.dataset.id === selected?.id));
      }
      for (const name of ['layer', 'background', 'replace', 'archive']) $(name).disabled = disabled;
      $('retry').hidden = !pending && !listFailed;
      $('retry').disabled = busy;
      $('retry').textContent = pending ? 'Retry the same request' : 'Reload my visuals';
      $('target').textContent = selected?.archived ? 'Restore this visual to use or edit it.' :
        editor?.hasProject?.() ? 'Layers go on your open project. A new background starts a separate project.' :
        result ? 'Add a layer to the selected render, or start with this visual as the background.' :
          'Use a background first, or select a finished render before adding layers.';
    }

    function inspect() {
      const original = draft ? draft.item : selected, file = draft?.source;
      const source = file || original;
      $('draft').hidden = !draft;
      $('actions').hidden = !selected || Boolean(draft);
      for (const id of ['layer', 'background', 'replace']) $(id).hidden = Boolean(selected?.archived);
      $('archive').textContent = selected?.archived ? 'Restore' : 'Archive';
      $('file-label').textContent = draft ? 'Change file' : 'Import a file';
      $('heading').textContent = draft ? (draft.item ? 'Edit ' + draft.item.name : 'Keep this visual') :
        selected?.name || 'Originals for your projects';
      $('preview').hidden = !source;
      if (source) {
        $('preview').src = file ? file.dataUrl : versionPath(original) + '/thumbnail';
        const type = file ? draft.mime : original.mime;
        const version = original ? categories[original.category] + ' · v' + original.version + ' · ' : '';
        $('info').textContent = version + (type === 'image/png' ? 'PNG' : 'JPEG') +
          ' · ' + source.width + ' × ' + source.height + ' px';
      } else {
        $('preview').removeAttribute('src');
        $('info').textContent = 'Import a file, keep a finished render or select a saved visual.';
      }
      $('tags').hidden = Boolean(draft) || !selected?.aliases.length;
      $('tags').textContent = selected?.aliases.join(' · ') || '';
      void sharing?.select(draft ? null : selected);
      if (draft) {
        $('save').textContent = draft.item ? 'Save new version' : 'Save visual';
        $('change').hidden = !draft.item;
        $('save-help').textContent = (draft.item && !file ? 'Keep the current file or choose a replacement. ' : '') +
          (draft.item ? 'Existing projects and Family copies keep their version. ' : '') +
          'Original files can include private metadata such as location.';
      }
      refresh();
    }

    function select(item) {
      if (blocked() || (draft && !root.confirm('Discard the unsaved visual details?'))) return;
      selected = item; draft = null;
      feedback(); inspect();
      $('actions').scrollIntoView({ block: 'nearest' });
      return true;
    }
    function card(item) {
      const button = document.createElement('button'), image = document.createElement('img');
      button.type = 'button'; button.dataset.id = item.id;
      image.alt = ''; image.loading = 'lazy'; image.decoding = 'async';
      image.src = versionPath(item) + '/thumbnail';
      button.append(image, node('strong', item.name), node('small', categories[item.category] + ' · v' + item.version));
      button.addEventListener('click', () => select(item));
      return button;
    }
    function stopListing() {
      root.clearTimeout(searchTimer);
      listing?.abort();
      listing = null;
    }
    async function browse(start = 0) {
      if (destroyed || !panel.open) return;
      stopListing();
      const controller = new AbortController();
      listing = controller;
      listFailed = false;
      $('count').textContent = 'Reading your library…';
      $('list').replaceChildren();
      refresh();
      const query = $('search').value.trim(), archived = $('archived').checked;
      const params = new URLSearchParams({ q: query, archived: archived ? '1' : '0', offset: start, limit });
      try {
        const response = await fetchImpl(base + '?' + params, { ...requestOptions, signal: controller.signal });
        const data = await response.json();
        if (listing !== controller) return;
        if (!response.ok || !data.ok || !Array.isArray(data.items) || !data.items.every(validItem) ||
          !Number.isSafeInteger(data.total) || data.total < 0) throw new Error();
        if (start > 0 && !data.items.length) return browse(0);
        total = data.total; offset = start;
        $('count').textContent = data.items.length ? (start + 1) + '–' + (start + data.items.length) + ' of ' + total :
          query ? 'No matching visuals.' : archived ? 'No archived visuals.' : 'Your visual library is empty.';
        $('pages').hidden = total <= limit;
        $('list').replaceChildren(...data.items.map(card));
      } catch {
        if (listing !== controller) return;
        $('count').textContent = 'The library could not be read. Your project and draft are unchanged.';
        $('pages').hidden = true;
        listFailed = true;
      } finally {
        if (listing === controller) { listing = null; refresh(); }
      }
    }

    async function original(path) {
      const response = await fetchImpl(path, requestOptions);
      if (!response.ok) throw notice('The original cannot be read. Check the selection and try again.');
      const tooLarge = notice('This original is larger than 8 MiB.');
      if (Number(response.headers.get('content-length')) > maxBytes) throw tooLarge;
      const bytes = await response.blob();
      if (bytes.size > maxBytes) throw tooLarge;
      if (!['image/png', 'image/jpeg'].includes(bytes.type)) throw notice('Expected a PNG or JPEG image.');
      return bytes;
    }
    function beginDraft(item = null) {
      draft = { item };
      $('name').value = item?.name || '';
      $('aliases').value = item?.aliases.join(', ') || '';
      $('category').value = item?.category || 'other';
    }
    async function run(message, action) {
      if (busy || destroyed) return;
      busy = true; feedback(message); refresh();
      try { await action(); }
      catch (err) {
        if (destroyed) return;
        feedback('', err.notice ? err.message : 'The visual could not be read. Check the file and try again.', err.duplicate);
      } finally {
        busy = false;
        if (!destroyed) refresh();
      }
    }
    function stage(file, render) {
      if (blocked() || (!file && !render)) return;
      return run('Checking the original…', async () => {
        const blob = file || await original('/api/images/operations/' + render.id + '/image');
        let source;
        try { source = await engine.sourceFromFile(blob, render?.id || 'library-import'); }
        catch { throw notice('Use a static PNG or JPEG up to 8 MiB, 16 megapixels and 8,192 px per side.'); }
        if (destroyed) return;
        if (render && (render.id !== currentRender()?.id || source.sha256 !== currentRender()?.artifact.sha256 ||
            source.sha256 !== render.artifact.sha256 ||
            source.width !== render.artifact.width || source.height !== render.artifact.height)) {
          throw notice('The selected render changed or its original could not be verified. Select it again.');
        }
        if (!draft) beginDraft();
        if (!$('name').value.trim()) $('name').value = file ? file.name.replace(/\.(png|jpe?g)$/i, '').slice(0, 100) :
          'Render ' + render.id.slice(0, 8);
        draft.source = source;
        draft.mime = blob.type;
        feedback(); inspect();
      }).then(() => { if (!destroyed && draft && !$('error').textContent) $('name').focus(); });
    }

    // A reply may be lost after the revision was committed. Preserve the entire
    // request in this tab and replay the identical body until Core replies.
    function send() {
      if (!pending) return;
      const { route, body, archive } = pending;
      return run('Saving the visual…', async () => {
        let response, data;
        try {
          response = await fetchImpl(route, {
            ...requestOptions, method: 'POST', headers: { 'Content-Type': 'application/json' }, body
          });
          data = await response.json();
        } catch { /* No confirmed result yet. */ }
        if (destroyed) return;
        if (!response?.ok || !data?.ok || !validItem(data.item)) {
          if (response?.status >= 400 && response.status < 500 && data?.ok === false) {
            pending = null;
            if (response.status === 409) void browse(offset);
            if (data.code === 'VISUAL_DUPLICATE' && validItem(data.existing)) {
              const duplicate = data.existing;
              const same = (draft?.source || draft?.item)?.sha256 === duplicate.sha256;
              const scope = duplicate.archived ? 'archived' : 'saved';
              const message = same ? 'Already ' + scope + ' as “' + duplicate.name + '”.' :
                'This file belongs to a previous version of “' + duplicate.name + '”. The ' + scope + ' version uses a different image.';
              throw Object.assign(notice(message), { duplicate });
            }
            throw notice(data.message || 'The library refused this change. Review your selection.');
          }
          throw notice('Save not confirmed. Keep this tab open and retry the same request to check its result.');
        }
        pending = null; draft = null;
        selected = archive ? null : data.item;
        inspect();
        const result = archive ? (data.item.archived ? 'Archived ' : 'Restored ') : 'Saved ';
        feedback(result + data.item.name + ' · v' + data.item.version + '.');
        if (!archive) { $('archived').checked = false; $('search').value = ''; }
        void browse(archive ? offset : 0);
      });
    }
    function submit(item, archive) {
      if (blocked()) return;
      const requestId = root.crypto?.randomUUID?.();
      if (!requestId) { feedback('', 'Open the Workshop over HTTPS to save visuals.'); return; }
      const payload = { requestId };
      if (item) payload.expectedVersion = item.version;
      if (archive) {
        const message = item.archived ? 'Restore this visual to your library?' :
          'Archive this visual? Existing projects keep their copy. Archiving does not withdraw a shared Family copy.';
        if (!root.confirm(message)) return;
        payload.archived = !item.archived;
      } else {
        payload.name = $('name').value.trim();
        payload.aliases = $('aliases').value.split(',').map(alias => alias.trim()).filter(Boolean);
        payload.category = $('category').value;
        if (!payload.name) { feedback('', 'Give the visual a name.'); $('name').focus(); return; }
        if (payload.aliases.length > 8 || payload.aliases.some(alias => alias.length > 64)) {
          feedback('', 'Use up to eight aliases of 64 characters each.'); $('aliases').focus(); return;
        }
        if (draft.source) payload.dataUrl = draft.source.dataUrl;
      }
      const route = item ? base + '/' + item.id + (archive ? '/archive' : '/versions') : base;
      pending = { route, body: JSON.stringify(payload), archive };
      return send();
    }
    function use(as) {
      if (blocked() || !selected || selected.archived) return;
      const hasProject = editor?.hasProject?.(), key = editor?.projectKey?.(), render = currentRender(), item = selected;
      if (as === 'layer' && !hasProject && !render) {
        feedback('', 'Choose a background first or select a finished render above.');
        return;
      }
      return run('Checking the selected version…', async () => {
        const blob = await original(versionPath(item) + '/image');
        const hash = await engine.hashBytes(new Uint8Array(await blob.arrayBuffer()));
        if (destroyed) return;
        if (hash !== item.sha256 || blob.type !== item.mime) throw notice('The file does not match the selected version.');
        if (editor?.projectKey?.() !== key || (as === 'layer' && !hasProject &&
            (editor.hasProject() || currentRender()?.id !== render.id))) {
          throw notice('The background changed. Check the project before trying again.');
        }
        const file = new File([blob], item.name, { type: item.mime });
        const installed = await editor.useVisual(file, { as, name: item.name });
        if (!destroyed) feedback(installed ? 'Opened ' + item.name + ' in the editor.' : 'No visual added. Check the editor.');
      });
    }

    listen(panel, 'toggle', () => {
      if (!panel.open) { stopListing(); return; }
      if (selected && !draft && !blocked()) void sharing?.select(selected);
      void browse(offset);
    });
    listen($('search'), 'input', () => {
      stopListing();
      searchTimer = root.setTimeout(() => browse(), 200);
    });
    listen($('archived'), 'change', () => {
      if (blocked()) return;
      if (!draft) { selected = null; inspect(); }
      return browse();
    });
    listen($('next'), 'click', () => browse(offset + limit));
    listen($('prev'), 'click', () => browse(Math.max(0, offset - limit)));
    listen($('file'), 'change', () => {
      const file = $('file').files[0];
      $('file').value = '';
      return stage(file);
    });
    listen($('result'), 'click', () => stage(null, currentRender()));
    listen($('change'), 'click', () => $('file').click());
    listen($('replace'), 'click', () => {
      if (blocked() || !selected || selected.archived) return;
      beginDraft(selected); feedback(); inspect(); $('name').focus();
    });
    listen($('save'), 'click', () => draft && submit(draft.item, false));
    listen($('discard'), 'click', () => { if (!blocked()) { draft = null; feedback(); inspect(); } });
    listen($('archive'), 'click', () => selected && submit(selected, true));
    listen($('existing'), 'click', () => {
      if (!existing || !select(existing)) return;
      $('search').value = selected.name;
      $('archived').checked = selected.archived;
      return browse();
    });
    listen($('retry'), 'click', () => pending ? send() : browse(offset));
    for (const action of ['layer', 'background']) listen($(action), 'click', () => use(action));
    listen(root, 'beforeunload', event => {
      if (pending || draft || sharing?.locked()) { event.preventDefault(); event.returnValue = ''; }
    });
    inspect();
    if (panel.open) void browse();
    return {
      refresh,
      open() { panel.open = true; panel.scrollIntoView({ block: 'start' }); refresh(); },
      destroy() {
        destroyed = true; stopListing(); sharing?.destroy();
        events.forEach(remove => remove());
        $('list').replaceChildren(); $('preview').removeAttribute('src');
        selected = draft = pending = existing = null;
      }
    };
  }

  root.ImageVisualLibrary = { init };
})(window);
