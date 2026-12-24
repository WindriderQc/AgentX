(function (root) {
  'use strict';
  // The project owns pixels and geometry. Selection, guides and drag handles are preview-only.
  function mount({ state, commit, paint, listen, error }) {
    const engine = root.ImageTextProject;
    const $ = key => document.getElementById('image-layer-' + key);
    const canvas = document.getElementById('image-text-canvas');
    const clamp = (x, min, max) => Math.min(max, Math.max(min, x));
    const list = () => state().project?.layers || [];
    const current = () => list().find(l => l.id === selected);
    const blocked = () => state().busy || state().invalid;
    const undo = [], redo = [];
    let selected = '', plain = false, drag = null, slide = null;
    function reset() {
      undo.length = redo.length = 0;
      selected = list().at(-1)?.id || '';
      drag = slide = null;
      plain = false;
    }
    function snapshot() { return { layers: list(), images: state().images, selected }; }
    // Share immutable sources between gestures. Retire older replacements before
    // they can accumulate an unbounded collection of decoded pictures.
    function remember(history, entry, next) {
      history.push(entry);
      const images = new Set(next.images.values());
      let bytes = 0, pixels = 0;
      for (let i = history.length - 1; i >= 0; i--) {
        const h = history[i];
        for (const l of h.layers) {
          const image = h.images.get(l.id);
          if (images.has(image)) continue;
          images.add(image);
          pixels += l.source.width * l.source.height;
          bytes += l.source.dataUrl.length;
        }
        if (pixels > engine.MAX_LAYER_PIXELS || bytes > engine.MAX_LAYER_PROJECT_BYTES * 4 / 3 + 512 || history.length - i > 24) {
          history.splice(0, i + 1); break;
        }
      }
    }
    function apply(layers, images = state().images, selection = selected, from = null) {
      if (blocked()) return false;
      try {
        const candidate = engine.validate({ ...state().project, schema: engine.LAYER_SCHEMA, layers });
        const previous = snapshot(), next = { layers: candidate.layers, images };
        if (from) { from.pop(); remember(from === undo ? redo : undo, previous, next); }
        else { remember(undo, previous, next); redo.length = 0; }
        selected = selection; drag = slide = null; plain = false;
        commit(candidate, images);
        return true;
      } catch (err) {
        error('The layer could not be applied. Check the size, name and project limits.');
        return false;
      }
    }
    function restore(stack) {
      const h = stack.at(-1);
      if (h) apply(h.layers, h.images, h.selected, stack);
    }
    function alignNative(layer) {
      const { width, height } = state().project.source;
      if (Math.abs(layer.width * width - layer.source.width) >= .00001 || layer.rotation % 90 !== 0) return layer;
      // Anchor native-size edges on integer pixels, including odd dimensions.
      const { dx, dy } = bounds(layer);
      const snap = (n, span, half) => {
        const h = Math.round(half * 2) / 2;
        return (clamp(Math.round(n * span - h), Math.ceil(-h), Math.floor(span - h)) + h) / span;
      };
      return { ...layer, x: snap(layer.x, width, dx), y: snap(layer.y, height, dy) };
    }
    function update(patch, allowLocked = false) {
      const layer = current();
      if (!layer || blocked() || (layer.locked && !allowLocked)) return;
      const next = { ...layer, ...patch };
      const placed = ['x', 'y', 'width', 'rotation'].some(k => k in patch) ? alignNative(next) : next;
      const changed = Object.keys(placed).some(k => placed[k] !== layer[k]);
      if (changed) apply(list().map(l => l === layer ? placed : l));
      else { drag = slide = null; paint(); }
    }
    function bounds(layer) {
      const b = engine.layerBox(state().project, layer);
      const theta = layer.rotation * Math.PI / 180;
      const c = Math.abs(Math.cos(theta)), s = Math.abs(Math.sin(theta));
      const dx = (b.width * c + b.height * s) / 2, dy = (b.height * c + b.width * s) / 2;
      return { left: b.x - dx, right: b.x + dx, top: b.y - dy, bottom: b.y + dy, dx, dy };
    }
    function anchor(layer, i) {
      const { width, height } = state().project.source;
      const { dx, dy } = bounds(layer);
      const margin = Math.min(width, height) * .05;
      const point = (side, half, span) => {
        const low = Math.min(span / 2, Math.round(half + margin));
        return [low / span, .5, 1 - low / span][side];
      };
      return { x: point(i % 3, dx, width), y: point(Math.floor(i / 3), dy, height) };
    }
    function makeLayer(id, name, source, others) {
      const base = state().project.source;
      const width = Math.max(.001, Math.min(.2, .25 * base.height / base.width * source.width / source.height));
      const layer = { id, name, source, width, x: .5, y: .5, rotation: 0, locked: false, visible: true };
      for (const i of [2, 0, 8, 6, 1, 7, 3, 5, 4]) {
        Object.assign(layer, anchor(layer, i));
        if (!overlaps(layer, others)) break;
      }
      return alignNative(layer);
    }
    function overlaps(l, others) {
      const a = bounds(l);
      return others.some(other => {
        if (!other.visible || l.id === other.id) return false;
        const b = bounds(other);
        return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
      });
    }
    function details(l) {
      const { width, height } = state().project.source, b = engine.layerBox(state().project, l);
      $('percent').textContent = Number((l.width * 100).toFixed(2)) + '%';
      $('degrees').textContent = l.rotation + '°';
      $('dimensions').textContent = Math.round(b.width) + ' × ' + Math.round(b.height) + ' px';
      const warnings = [], area = bounds(l);
      if (!l.visible) warnings.push('Hidden. The JSON project still includes this picture.');
      else {
        if (area.left < -.001 || area.right > width + .001 || area.top < -.001 || area.bottom > height + .001)
          warnings.push('Part of the image is outside the background.');
        if (b.width > l.source.width + .001) warnings.push('Larger than the original. Check sharpness.');
        if (overlaps(l, list())) warnings.push('Image bounds overlap. Check placement.');
      }
      $('warning').hidden = !warnings.length;
      $('warning').textContent = warnings.join(' ');
    }
    function sync() {
      const layers = list(), disabled = blocked();
      if (layers.length && !current() && !state().project.labels.length) selected = layers.at(-1).id;
      const l = current();
      if (disabled) drag = slide = null;
      if (!layers.length) plain = false;
      $('bar').hidden = !layers.length && !undo.length && !redo.length;
      $('manager').hidden = !layers.length;
      $('count').textContent = layers.length + ' / ' + engine.MAX_LAYERS + ' images';
      $('files').disabled = disabled || layers.length >= engine.MAX_LAYERS;
      $('undo').disabled = disabled || !undo.length;
      $('redo').disabled = disabled || !redo.length;
      $('plain').hidden = !layers.length;
      $('plain').disabled = disabled;
      $('plain').textContent = plain ? 'Back to composition' : 'View background';
      $('plain').setAttribute('aria-pressed', String(plain));
      $('select').disabled = disabled || plain;
      $('select').replaceChildren();
      for (const item of [...layers].reverse()) {
        const option = document.createElement('option');
        option.value = item.id;
        option.textContent = item.name + (item.locked ? ' · locked' : '') + (item.visible ? '' : ' · hidden');
        $('select').append(option);
      }
      if (state().project?.labels.length) {
        const text = document.createElement('option');
        text.value = ''; text.textContent = 'Edit text';
        $('select').append(text);
      }
      $('select').value = selected;
      $('options').hidden = !l || plain;
      canvas.classList.toggle('placing-image', !!l && !l.locked && l.visible && !plain && !disabled);
      if (!l) return;
      $('lock').checked = l.locked; $('show').checked = l.visible;
      $('lock').disabled = disabled || plain;
      $('show').disabled = $('transform').disabled = disabled || l.locked || plain;
      $('scale').value = l.width * 100; $('angle').value = l.rotation;
      $('forward').disabled = l === layers.at(-1);
      $('back').disabled = l === layers[0];
      const native = l.source.width / state().project.source.width;
      $('native').disabled = native > 2 || native < .001;
      details(l);
    }
    function select(id) {
      selected = id; plain = false; drag = slide = null;
    }
    function preview(project) {
      if (plain) return { ...project, labels: [], layers: [] };
      const tentative = drag?.patch || slide;
      if (!tentative) return project;
      return { ...project, layers: list().map(l => l.id === selected ? { ...l, ...tentative } : l) };
    }
    function outline(ctx, project) {
      const layer = project.layers?.find(l => l.id === selected);
      if (!layer?.visible) return;
      const b = engine.layerBox(project, layer);
      const scale = canvas.width / Math.max(canvas.clientWidth || canvas.width, 1);
      ctx.save();
      ctx.translate(b.x, b.y); ctx.rotate(layer.rotation * Math.PI / 180);
      ctx.lineWidth = scale * 2; ctx.strokeStyle = 'rgba(0,0,0,.75)';
      ctx.strokeRect(-b.width / 2, -b.height / 2, b.width, b.height);
      ctx.lineWidth = scale; ctx.setLineDash([6 * scale, 4 * scale]); ctx.strokeStyle = '#b7ffe8';
      ctx.strokeRect(-b.width / 2, -b.height / 2, b.width, b.height);
      ctx.restore();
      if (drag || slide) details(layer);
    }
    function position(event) {
      const rect = canvas.getBoundingClientRect();
      return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
    }
    function hitTest(layer, point) {
      const b = engine.layerBox(state().project, layer);
      const dx = point.x * canvas.width - b.x, dy = point.y * canvas.height - b.y;
      const theta = layer.rotation * Math.PI / 180, c = Math.cos(theta), s = Math.sin(theta);
      return Math.abs(dx * c + dy * s) <= b.width / 2 && Math.abs(dy * c - dx * s) <= b.height / 2;
    }
    listen(canvas, 'pointerdown', event => {
      if (!current() || plain || blocked() || !event.isPrimary || event.button !== 0) return;
      const start = position(event);
      const hit = [...list()].reverse().find(l => l.visible && hitTest(l, start));
      if (hit) { select(hit.id); paint(); }
      const l = current();
      if (l.locked || !l.visible) return;
      canvas.setPointerCapture(event.pointerId);
      drag = { id: event.pointerId, start, hit, patch: hit ? null : start };
    });
    function move(event) {
      if (!drag || drag.id !== event.pointerId || blocked()) return;
      const p = position(event), l = current();
      drag.patch = { x: clamp(p.x + (drag.hit ? l.x - drag.start.x : 0), 0, 1),
        y: clamp(p.y + (drag.hit ? l.y - drag.start.y : 0), 0, 1) };
      paint(false);
    }
    listen(canvas, 'pointermove', move);
    listen(canvas, 'pointerup', event => {
      if (!drag || drag.id !== event.pointerId) return;
      const p = position(event);
      if (drag.hit && p.x === drag.start.x && p.y === drag.start.y) { cancelDrag(); return; }
      move(event);
      const patch = drag?.patch;
      drag = null;
      if (patch) update(patch);
    });
    function cancelDrag() { if (drag) { drag = null; paint(); } }
    listen(canvas, 'pointercancel', cancelDrag);
    listen(canvas, 'lostpointercapture', cancelDrag);
    listen(canvas, 'keydown', e => {
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      const l = current();
      if (!l?.visible || l.locked || plain || blocked() || !d) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      update({ x: clamp(l.x + step * d[0] / canvas.width, 0, 1), y: clamp(l.y + step * d[1] / canvas.height, 0, 1) });
    });
    for (const [key, prop, scale] of [['angle', 'rotation', 1], ['scale', 'width', 100]]) {
      listen($(key), 'input', () => {
        if (!current() || current().locked || blocked()) return;
        slide = { [prop]: Number($(key).value) / scale };
        paint(false);
      });
      listen($(key), 'change', () => {
        const saved = slide; slide = null;
        if (saved) update(saved);
      });
    }
    listen($('select'), 'change', () => { select($('select').value); paint(); });
    listen($('plain'), 'click', () => { plain = !plain; paint(); });
    listen($('show'), 'change', () => update({ visible: $('show').checked }));
    listen($('lock'), 'change', () => update({ locked: $('lock').checked }, true));
    listen($('native'), 'click', () => update({ width: current().source.width / state().project.source.width }));
    listen($('undo'), 'click', () => restore(undo));
    listen($('redo'), 'click', () => restore(redo));
    listen($('remove'), 'click', () => {
      if (!current() || current().locked) return;
      const images = new Map(state().images), layers = list().filter(l => l.id !== selected);
      images.delete(selected);
      apply(layers, images, layers.at(-1)?.id || '');
    });
    for (const [id, step] of [['forward', 1], ['back', -1]]) {
      listen($(id), 'click', () => {
        const layers = [...list()], index = layers.indexOf(current());
        if (index < 0 || current().locked || !layers[index + step]) return;
        layers.splice(index + step, 0, ...layers.splice(index, 1));
        apply(layers);
      });
    }
    for (const button of $('anchors').querySelectorAll('button')) {
      listen(button, 'click', () => { if (current()) update(anchor(current(), Number(button.dataset.anchor))); });
    }
    return { sync, reset, current, select, makeLayer, alignNative, apply, preview, outline, plain: () => plain };
  }
  root.ImageLayerEditor = { mount };
})(window);
