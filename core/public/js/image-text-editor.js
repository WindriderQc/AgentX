/* global ImageTextProject */
(function (root) {
  'use strict';

  function init({ getContext, fetchImpl = root.fetch.bind(root) }) {
    const panel = document.getElementById('image-text-editor');
    if (!panel) return { refresh() {}, destroy() {} };
    const engine = root.ImageTextProject;
    const $ = name => document.getElementById(`image-text-${name}`);
    const events = [], urls = new Set(), invalidFields = new Set();
    let project = null, image = null, selected = null, dirty = false, imported = false;
    let layerImages = new Map(), layers, projectKey = 0;
    let busy = false, epoch = 0, contextKey = '', request = null, destroyed = false;
    let plannedHints = new Map(), rejected = false, reviewedProject = null;

    function listen(element, name, handler) {
      element.addEventListener(name, handler);
      events.push(() => element.removeEventListener(name, handler));
    }

    function context() { return getContext() || {}; }
    function key() {
      const { operation: op, locked } = context();
      return JSON.stringify([op?.id, op?.artifact?.sha256, op?.artifact?.width,
        op?.artifact?.height, op?.state, op?.runtimeRestored, Boolean(locked)]);
    }
    function readyOperation() {
      const { operation: op, locked } = context();
      return !locked && op?.state === 'completed' && op.runtimeRestored === true &&
        /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(op.id || '') && /^[a-f0-9]{64}$/i.test(op.artifact?.sha256 || '') &&
        Number.isInteger(op.artifact.width) && Number.isInteger(op.artifact.height) ? op : null;
    }
    function currentLabel() { return project?.labels.find(label => label.id === selected); }
    function plannedLabels() {
      const request = context().details?.request, policy = request?.textPolicy;
      if (!readyOperation() || !policy?.enabled || policy.strategy !== 'two-pass') return [];
      return root.ImageTextPolicy?.known(policy, request.constraints) ?? policy.labels;
    }
    function error(message = '') { $('error').textContent = message; $('error').hidden = !message; }
    // Errors raised by this editor already speak to the person; engine errors are rephrased.
    function notice(message) { return Object.assign(new Error(message), { notice: true }); }
    function friendlyError(err) {
      const message = err.message || '';
      if (message.includes('SHA-256')) return 'An image fingerprint does not match the project.';
      if (/^Embedded images exceed|^An image layer exceeds|^Choose a PNG|^A project can contain|^Animated PNG/.test(message)) return message;
      if (message.startsWith('File size')) return 'Each picture must be between 1 byte and 8 MiB.';
      if (/Source (dimensions|width|height|exceeds)/.test(message)) return 'The image dimensions are invalid or exceed the editor’s limits.';
      if (message.startsWith('Label text exceeds')) return `The text is limited to ${engine.MAX_TEXT_LENGTH} characters.`;
      if (message.startsWith('Label text contains')) return 'This text contains a character incompatible with SVG.';
      if (err.notice) return message;
      return 'The project or the image it contains is not valid. Check the file and the labels.';
    }
    function status(message) { $('status').textContent = message; }
    function describe() {
      if (!project) return 'Open a photo, choose a saved result or reopen a project. PNG and JPEG files up to 8 MiB.';
      const op = context().operation;
      const same = op?.id === project.source.operationId &&
        op.artifact?.sha256?.toLowerCase() === project.source.sha256;
      const origin = imported ? 'Reopened project, independent of the selection.' :
        project.source.operationId === 'file-background' ? 'Working on a separate background.' : same ?
        'Project of the selected image.' : 'Project kept; the library selection changed.';
      return `${origin}${dirty ? ' Changes to save as JSON.' : ''}`;
    }
    function controls() {
      panel.hidden = !readyOperation() && !project && !panel.open;
      $('prepare').disabled = busy || !readyOperation();
      const hasPlan = plannedLabels().length > 0;
      $('next').hidden = $('review').hidden = !hasPlan;
      $('planned').hidden = !hasPlan || rejected;
      $('planned').disabled = busy || !hasPlan || rejected;
      $('reject').textContent = rejected ? 'Review this background again' : 'Reject this background';
      $('reject').disabled = busy || !hasPlan;
      $('rejection').hidden = !hasPlan || !rejected;
      $('file').disabled = busy;
      if (layers) {
        layers.sync();
        document.getElementById('image-layer-source').disabled = busy;
        $('prepare').hidden = !readyOperation();
        $('label-heading').hidden = $('label').hidden = !project?.labels.length || !!layers.current();
        $('placement').hidden = !!layers.current() || layers.plain() || !currentLabel();
        $('placement-hint').hidden = $('placement').hidden || !plannedHints.get(selected);
      }
      $('workspace').hidden = !project;
      $('add').disabled = busy || !project || invalidFields.size > 0 || project.labels.length >= engine.MAX_LABELS;
      $('label').disabled = busy || !project?.labels.length;
      $('fields').disabled = busy || !currentLabel() || !!layers?.current() || !!layers?.plain();
      $('fields').hidden = !currentLabel() || !!layers?.current();
      $('background').disabled = busy || !currentLabel() || $('transparent').checked;
      for (const name of ['png', 'svg', 'json']) $(name).disabled = busy || !project || invalidFields.size > 0 || !!layers?.plain();
      if (!busy) status(describe());
    }
    function review(ctx) {
      if (reviewedProject === project) return;
      reviewedProject = project;
      for (const id of ['spelling', 'position', 'readability']) $(id).checked = false;
      $('proof').hidden = !project.labels.length;
      const warnings = $('warnings');
      warnings.replaceChildren();
      warnings.hidden = true;
      if (!project.labels.length) return;
      function warn(text) {
        const item = document.createElement('li'); item.textContent = text;
        warnings.append(item); warnings.hidden = false;
      }
      const report = engine.review(project, ctx);
      if (report.fallback) warn('Arial and Helvetica may be unavailable. Check accents and line lengths in the exported file.');
      report.labels.forEach((label, index) => {
        if (label.clipped) warn(`Label ${index + 1} may be clipped. Move it, reduce its size or add a line break.`);
        if (label.contrast !== null && label.contrast < 4.5) warn(`Label ${index + 1} has low contrast. Choose more distinct text and background colors.`);
      });
      if (report.labels.some(label => label.contrast === null)) warn('Check transparent labels against the image. Use a solid background if needed.');
    }
    function paint() {
      if (!project || !image) return;
      const canvas = $('canvas'), ctx = canvas.getContext('2d');
      if (!ctx) throw notice('The preview cannot be shown in this browser.');
      if (canvas.width !== project.source.width) canvas.width = project.source.width;
      if (canvas.height !== project.source.height) canvas.height = project.source.height;
      const preview = layers?.preview(project) || project;
      engine.draw(ctx, preview, image, layerImages);
      review(ctx);
      if (layers?.plain()) return;
      if (layers?.current()) { layers.outline(ctx, preview); return; }
      const label = currentLabel();
      if (label) {
        const x = label.x * canvas.width, y = label.y * canvas.height;
        const radius = Math.max(3, canvas.width / 250);
        ctx.save(); ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.strokeStyle = '#70c8ff'; ctx.lineWidth = Math.max(2, canvas.width / 600);
        ctx.stroke(); ctx.restore();
      }
    }
    function shortText(label, index) { return `${index + 1} · ${label.text.replace(/\s+/g, ' ').slice(0, 55) || 'Empty text'}`; }
    function renderList() {
      $('label').replaceChildren();
      project?.labels.forEach((label, index) => {
        const option = document.createElement('option');
        option.value = label.id; option.textContent = shortText(label, index);
        $('label').append(option);
      });
      if (selected) $('label').value = selected;
    }
    function renderFields() {
      const label = currentLabel();
      invalidFields.clear();
      $('content').value = label?.text || '';
      if ($('placement-hint')) {
        const hint = plannedHints.get(label?.id);
        $('placement-hint').hidden = !hint;
        $('placement-hint').textContent = hint ? `Desired placement: ${hint}. Click the image to place this text; the initial position is provisional.` : '';
      }
      $('count').textContent = `${Array.from($('content').value).length} / ${engine.MAX_TEXT_LENGTH} characters`;
      $('x').value = label ? Math.round(label.x * 10000) / 100 : '';
      $('y').value = label ? Math.round(label.y * 10000) / 100 : '';
      $('size').value = label?.fontSize || '';
      $('align').value = label?.align || 'left';
      $('color').value = fullColor(label?.color || '#ffffff');
      $('background').value = fullColor(label?.background || '#162231');
      $('transparent').checked = !label?.background;
      controls();
    }
    function fullColor(value) { return value.length === 4 ? `#${value.slice(1).split('').map(x => x + x).join('')}` : value; }
    function changeLabel(changes, fields = false) {
      if (busy || !currentLabel()) return;
      layers?.select('');
      const labels = project.labels.map(label => label.id === selected ? { ...label, ...changes } : label);
      try {
        project = engine.validate({ ...project, labels }); dirty = true;
        Object.keys(changes).forEach(name => invalidFields.delete(name));
        if (!invalidFields.size) error();
        const index = project.labels.findIndex(label => label.id === selected);
        $('label').options[index].textContent = shortText(currentLabel(), index);
        if (fields) renderFields();
        paint(); controls();
      } catch (err) {
        Object.keys(changes).forEach(name => invalidFields.add(name)); dirty = true;
        error(friendlyError(err)); controls();
      }
    }
    function replaceAllowed() {
      return !dirty || root.confirm('Replace the current project? Changes not saved as JSON will be lost.');
    }
    function start(message) {
      request?.abort(); request = new AbortController();
      busy = true; const token = ++epoch; error(); controls(); status(message);
      return { token, signal: request.signal };
    }
    function stale(token) { return destroyed || token !== epoch; }
    function finish(token) { if (!stale(token)) { busy = false; request = null; controls(); } }
    function fail(err, token) { if (!stale(token) && err.name !== 'AbortError') error(friendlyError(err)); }
    function toDataUrl(blob) {
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(notice('The image cannot be read.'));
        reader.readAsDataURL(blob);
      });
    }
    function decode(dataUrl) {
      return new Promise((resolve, reject) => {
        const result = new Image();
        result.onload = () => resolve(result);
        result.onerror = () => reject(notice('The project image cannot be decoded.'));
        result.src = dataUrl;
      });
    }
    async function checkedBitmap(source) {
      const decoded = await decode(source.dataUrl);
      if (decoded.naturalWidth !== source.width || decoded.naturalHeight !== source.height)
        throw notice('The image dimensions do not match the project.');
      return decoded;
    }
    async function layerBitmap(source) {
      const decoded = await checkedBitmap(source);
      // Pin the native pixels once. Drawing an HTML image at several scales
      // can otherwise make a later export depend on the decoder's cache.
      if (typeof root.createImageBitmap === 'function') return root.createImageBitmap(decoded);
      const canvas = document.createElement('canvas');
      canvas.width = source.width; canvas.height = source.height;
      canvas.getContext('2d').drawImage(decoded, 0, 0);
      return canvas;
    }
    async function install(candidate, token, fromImport) {
      await engine.verifySource(candidate);
      if (stale(token)) return;
      if (candidate.layers?.length && !layers) throw notice('Image layers are unavailable. Reload the workshop.');
      const decoded = await checkedBitmap(candidate.source);
      if (stale(token)) return;
      const bitmaps = new Map();
      for (const layer of candidate.layers || []) {
        bitmaps.set(layer.id, await layerBitmap(layer.source));
        if (stale(token)) return;
      }
      project = candidate; image = decoded; dirty = false; imported = fromImport;
      projectKey++; layerImages = bitmaps; layers?.reset();
      selected = project.labels[0]?.id || null;
      const origin = project.source.operationId.startsWith('file-') ? 'embedded background' : 'operation ' + project.source.operationId;
      $('source').textContent = `Original: ${project.source.width} × ${project.source.height} pixels · ${origin}`;
      panel.open = true; renderList(); renderFields(); paint();
    }
    async function openPhoto(file) {
      if (busy || !file || !replaceAllowed()) return false;
      const { token } = start('Checking the background…');
      try {
        const source = await engine.sourceFromFile(file, 'file-background');
        if (stale(token)) return false;
        await install(engine.create(source), token, false);
        if (stale(token)) return false;
        plannedHints.clear();
        return true;
      } catch (err) { fail(err, token); return false; } finally { finish(token); }
    }
    async function addPictures(files, { replace = false, name } = {}) {
      if (!project || busy || !files.length || !layers) return false;
      if (invalidFields.size) { error('Correct the text fields before adding a picture.'); return false; }
      const old = replace ? layers.current() : null;
      if (replace && (!old || old.locked || files.length !== 1)) return false;
      const items = [...(project.layers || [])];
      if (!replace && files.length + items.length > engine.MAX_LAYERS) {
        error('Choose fewer pictures. A project can contain up to eight image layers.'); return false;
      }
      const { token } = start('Checking image layers…');
      try {
        const images = new Map(layerImages);
        let id;
        for (const file of files) {
          const title = (name || file.name || 'Image').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
          const displayName = Array.from(title).slice(0, engine.MAX_LAYER_NAME).join('') || 'Image';
          let next = 1;
          while (items.some(item => item.id === 'image-' + next)) next++;
          id = old?.id || 'image-' + next;
          const source = await engine.sourceFromFile(file, 'file-' + id);
          if (stale(token)) return false;
          if (old) items[items.indexOf(old)] = layers.alignNative({ ...old, name: displayName, source });
          else items.push(layers.makeLayer(id, displayName, source, items));
          // Check the cumulative decoded budget before allocating the next bitmap.
          engine.validate({ ...project, schema: engine.LAYER_SCHEMA, layers: items });
          images.set(id, await layerBitmap(source));
          if (stale(token)) return false;
        }
        busy = false;
        return layers.apply(items, images, id);
      } catch (err) { fail(err, token); return false; } finally { finish(token); }
    }
    async function useVisual(file, { as, name }) {
      if (destroyed || busy) return false;
      panel.hidden = false; panel.open = true;
      let installed = false;
      if (as === 'background') installed = await openPhoto(file);
      else if (as === 'layer') {
        if (!project && readyOperation() && !await prepare()) return false;
        if (project) installed = await addPictures([file], { name });
        else if ($('error').hidden) error('Choose a background first.');
      }
      if (!destroyed) (installed ? $('canvas') : panel).scrollIntoView({ block: 'center' });
      return installed;
    }
    async function prepare(labels = []) {
      const op = readyOperation();
      if (busy || !op || !replaceAllowed()) return;
      const { token, signal } = start('Reading and checking the archived original…');
      try {
        const response = await fetchImpl(`/api/images/operations/${op.id}/image`, { signal, credentials: 'same-origin' });
        if (!response.ok) throw notice('The archived original cannot be loaded.');
        const advertised = Number(response.headers.get('content-length'));
        const maxBytes = Math.floor(engine.MAX_JSON_BYTES * .7);
        if (advertised > maxBytes) throw notice('This image is too large for the editable project.');
        const blob = await response.blob();
        if (stale(token)) return;
        if (blob.size > maxBytes) throw notice('This image is too large for the editable project.');
        const dataUrl = await toDataUrl(blob);
        if (stale(token)) return;
        let candidate = engine.create({ operationId: op.id, sha256: op.artifact.sha256.toLowerCase(),
          width: op.artifact.width, height: op.artifact.height, dataUrl });
        if (labels.length) candidate = engine.validate({ ...candidate, labels: labels.map((label, index) => {
          const identity = { id: `planned-${index}`, text: label.text };
          if (label.id === 'starter-invitation-title') {
            return { ...identity, x: .5, y: .45, fontSize: Math.max(12, Math.round(op.artifact.width * .058)),
              color: '#132d49', background: '#fff7de', align: 'center' };
          }
          return { ...identity, x: .08, y: .08 + index * .84 / labels.length,
            fontSize: Math.max(12, Math.min(40, Math.round(op.artifact.width / 40))), color: '#ffffff', background: '#162231', align: 'left' };
        }) });
        await install(candidate, token, false);
        if (stale(token)) return false;
        plannedHints = new Map(labels.map((label, index) => [`planned-${index}`, label.placement || 'to choose on the render']));
        dirty = !!labels.length; renderFields();
        return true;
      } catch (err) { fail(err, token); } finally { finish(token); }
    }
    async function importFile() {
      const file = $('file').files?.[0]; $('file').value = '';
      if (busy || !file || !replaceAllowed()) return;
      const { token } = start('Checking the project and its original image…');
      try {
        if (file.size > engine.MAX_JSON_BYTES) throw notice('The JSON project exceeds the allowed size.');
        const json = await file.text();
        if (stale(token)) return;
        const candidate = engine.parse(json);
        await install(candidate, token, true);
        if (!stale(token)) { plannedHints.clear(); renderFields(); }
      } catch (err) { fail(err, token); } finally { finish(token); }
    }
    function download(blob, extension) {
      const url = URL.createObjectURL(blob); urls.add(url);
      const link = document.createElement('a');
      link.href = url; link.download = `agentx-text-${project.source.operationId}.${extension}`;
      document.body.append(link); link.click(); link.remove();
      root.setTimeout(() => { URL.revokeObjectURL(url); urls.delete(url); }, 1000);
    }
    async function exportFile(format) {
      if (busy || !project || invalidFields.size) return;
      const { token } = start('Preparing the download…');
      try {
        if (format === 'png') {
          const canvas = document.createElement('canvas');
          canvas.width = project.source.width; canvas.height = project.source.height;
          engine.draw(canvas.getContext('2d'), project, image, layerImages);
          const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
          if (stale(token)) return;
          if (!blob) throw notice('The PNG cannot be exported.');
          download(blob, 'png');
        } else if (format === 'svg') download(new Blob([engine.svg(project)], { type: 'image/svg+xml' }), 'svg');
        else {
          download(new Blob([engine.stringify(project)], { type: 'application/json' }), 'json'); dirty = false;
        }
      } catch (err) { fail(err, token); } finally { finish(token); }
    }
    function add() {
      if (busy || !project || project.labels.length >= engine.MAX_LABELS) return;
      let index = 1; while (project.labels.some(label => label.id === `label-${index}`)) index++;
      const label = { id: `label-${index}`, text: 'New label', x: .1, y: .1,
        fontSize: Math.min(engine.MAX_FONT_SIZE, Math.max(16, Math.round(project.source.width / 35))),
        color: '#ffffff', background: '#162231', align: 'left' };
      project = engine.validate({ ...project, labels: [...project.labels, label] });
      selected = label.id; layers?.select(''); dirty = true; error(); renderList(); renderFields(); paint(); $('content').focus();
    }
    function remove() {
      if (busy || !currentLabel()) return;
      const index = project.labels.findIndex(label => label.id === selected);
      project = engine.validate({ ...project, labels: project.labels.filter(label => label.id !== selected) });
      selected = project.labels[Math.min(index, project.labels.length - 1)]?.id || null;
      dirty = true; error(); renderList(); renderFields(); paint();
    }
    function refresh() {
      const next = key();
      if (next !== contextKey) {
        contextKey = next; epoch++; request?.abort(); request = null; busy = false; rejected = false;
      }
      controls();
    }

    if (!engine) {
      error('The text editor cannot be loaded. Reload the page.');
      return { refresh() {}, destroy() {} };
    }
    if (root.ImageLayerEditor) {
      layers = root.ImageLayerEditor.mount({
        state: () => ({ project, images: layerImages, busy, invalid: !!invalidFields.size }),
        commit(next, images) {
          project = next; layerImages = images; dirty = true;
          error(); controls(); paint();
        },
        paint(sync = true) { if (sync) controls(); paint(); },
        listen, error
      });
      for (const id of ['source', 'files', 'replace']) {
        const input = document.getElementById('image-layer-' + id);
        listen(input, 'change', () => {
          const files = Array.from(input.files || []); input.value = '';
          return id === 'source' ? openPhoto(files[0]) : addPictures(files, { replace: id === 'replace' });
        });
      }
    }
    listen($('prepare'), 'click', () => prepare()); listen($('file'), 'change', importFile);
    listen($('planned'), 'click', () => {
      const labels = plannedLabels();
      if (!rejected && labels.length) return prepare(labels);
    });
    listen($('reject'), 'click', () => {
      if (busy || !plannedLabels().length) return;
      rejected = !rejected; controls();
    });
    listen($('add'), 'click', add); listen($('delete'), 'click', remove);
    listen($('label'), 'change', () => { layers?.select(''); selected = $('label').value; error(); renderFields(); paint(); });
    listen($('content'), 'input', () => {
      $('count').textContent = `${Array.from($('content').value).length} / ${engine.MAX_TEXT_LENGTH} characters`;
      changeLabel({ text: $('content').value });
    });
    for (const name of ['x', 'y', 'size']) listen($(name), 'input', () => {
      if (!$(name).value || !$(name).checkValidity()) {
        invalidFields.add(name === 'size' ? 'fontSize' : name); dirty = true;
        error('This placement or size exceeds the stated limits.'); controls(); return;
      }
      changeLabel(name === 'size' ? { fontSize: Number($(name).value) } : { [name]: Number($(name).value) / 100 });
    });
    listen($('align'), 'change', () => changeLabel({ align: $('align').value }));
    listen($('color'), 'input', () => changeLabel({ color: $('color').value }));
    listen($('background'), 'input', () => changeLabel({ background: $('background').value }));
    listen($('transparent'), 'change', () => changeLabel({ background: $('transparent').checked ? null : $('background').value }));
    listen($('canvas'), 'click', event => {
      if (busy || invalidFields.size || layers?.current() || layers?.plain() || !currentLabel()) return;
      const bounds = $('canvas').getBoundingClientRect();
      changeLabel({ x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
        y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height)) }, true);
    });
    listen($('canvas'), 'keydown', event => {
      const label = currentLabel(), directions = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
      if (busy || invalidFields.size || layers?.current() || layers?.plain() || !label || !directions[event.key]) return;
      event.preventDefault(); const [dx, dy] = directions[event.key], step = event.shiftKey ? 10 : 1;
      changeLabel({ x: Math.max(0, Math.min(1, label.x + dx * step / project.source.width)),
        y: Math.max(0, Math.min(1, label.y + dy * step / project.source.height)) }, true);
    });
    for (const format of ['png', 'svg', 'json']) listen($(format), 'click', () => exportFile(format));
    listen(root, 'beforeunload', event => { if (dirty) { event.preventDefault(); event.returnValue = ''; } });
    refresh();
    return { refresh, useVisual, hasProject: () => !!project, projectKey: () => projectKey,
      open() { panel.hidden = false; panel.open = true; $('file').focus(); }, destroy() {
      destroyed = true; epoch++; request?.abort(); events.forEach(removeListener => removeListener());
      urls.forEach(url => URL.revokeObjectURL(url)); urls.clear(); image = null; project = null; reviewedProject = null;
      layerImages.clear(); layers?.reset();
    } };
  }

  root.ImageTextEditor = { init };
})(window);
