'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runInNewContext } = require('node:vm');
const { readFileSync } = require('node:fs');
const script = readFileSync(require.resolve('../public/family-composer'), 'utf8');
const api = '/api/voice-personas/family/visuals';
const drawingId = '77777777-7777-4777-8777-777777777777';
const statusUrl = '/api/voice-personas/family/sessions/test-session/images/' + drawingId;
const imageUrl = statusUrl + '/image';
const sticker = { id: '11111111-1111-4111-8111-111111111111', version: 1, name: 'Étoile', uses: ['sticker'],
  aliases: ['Le club du lac'], width: 100, height: 80 };
const other = { ...sticker, id: '22222222-2222-4222-8222-222222222222', name: 'Lune' };
const background = { ...sticker, id: '33333333-3333-4333-8333-333333333333', name: 'Ciel', uses: ['background'],
  aliases: [], width: 800, height: 600 };
function plan(layout = 'rink') {
  return { layout, items: [other, sticker].map(({ id, version }, i) => ({
    id, version, role: layout === 'frame' ? 'badge' : i ? 'board' : 'team'
  })) };
}
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const elements = {}, listeners = {}, reads = [], downloads = [], closed = [];
  const context = {
    stickers: [sticker, other], backgrounds: [background], ready: true, enabled: true,
    hash: 'a'.repeat(64), calls: [],
    layout: { detected: true, placements: [{ x: .25, y: .5, size: 20 }, { x: .75, y: .2, size: 10 }] },
    reads, downloads, closed, get: id => elements['fc-' + id],
    async event(name) { listeners[name](); await tick(); }
  };
  const events = { addEventListener(name, callback) { listeners[name] = callback; } };
  class Element {
    constructor(tag) {
      this.tag = tag; this.listeners = {}; this.dataset = {}; this.children = [];
      this.hidden = false; this.value = ''; this.textContent = ''; this.paints = [];
    }
    set id(id) { elements[id] = this; }
    setAttribute(name, value) { this[name] = value; }
    append(...children) { this.children.push(...children); }
    replaceChildren(...children) { this.children = children; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    trigger(name, event = {}) { this.listeners[name](event); }
    click() {
      if (this.tag === 'a') downloads.push(this.href);
      else if (!this.disabled) (this.onclick || this.listeners.click)();
    }
    remove() { this.removed = true; }
    showModal() { this.open = true; }
    close() { this.open = false; }
    getBoundingClientRect() { return { left: 0, top: 0, width: 400, height: 300 }; }
    setPointerCapture() {}
    getContext() {
      return {
        clearRect: () => { this.paints = []; },
        drawImage: (image, ...placement) => this.paints.push([image.url, ...placement]),
        save() {}, restore() {}, setLineDash() {}, strokeRect: () => this.paints.push('outline')
      };
    }
    toBlob(callback) {
      context.export = this.paints;
      if (context.encode) context.encode(callback);
      else callback({});
    }
  }
  const document = { ...events, body: new Element('body'), createElement: tag => new Element(tag) };
  const window = {
    ...events,
    FamilyLogoLayout: { arrange(input) { context.calls.push(input); return context.layout; } },
    async fetch(url, options) {
      reads.push([url, options]);
      if (!context.enabled) throw new Error('unavailable');
      if (url === statusUrl) return { ok: context.ready, json: async () => ({ ok: true,
        operation: { statusUrl, id: drawingId, state: 'completed', runtimeRestored: true, artifact: { url: imageUrl, sha256: context.hash } } }) };
      if ([api + '?use=sticker', api + '?use=background'].includes(url)) return { ok: true, json: async () =>
        ({ ok: true, items: url.endsWith('sticker') ? context.stickers : context.backgrounds }) };
      const item = url === imageUrl ? background : [...context.stickers, ...context.backgrounds].find(entry =>
        entry.uses.some(role => url === [api, entry.id, entry.version, role, 'image'].join('/')));
      return { ok: Boolean(item), blob: async () => ({ type: 'image/png', width: item.width, height: item.height, url }) };
    },
    createImageBitmap: async blob => {
      context.onDecode?.(blob.url);
      return { ...blob, close: () => closed.push(blob.url) };
    },
    confirm: () => true
  };
  const url = { createObjectURL: () => 'blob:collage', revokeObjectURL() {} };
  runInNewContext(script, { window, document, URL: url, AbortController, setInterval: fn => { context.check = fn; },
    clearInterval() {}, setTimeout: fn => fn, clearTimeout() {} });
  return { ...context, state: context, document, editor: window.FamilyComposer };
}

test('rejects unscoped image URLs, private routes and unsupported uses before any read', () => {
  const { editor, reads } = fixture();
  for (const path of [imageUrl + '?other', imageUrl.replace('family', 'private'), '/api/images/operations/' + drawingId,
    'https://untrusted.invalid' + imageUrl, imageUrl.replace('test-session', '../family')]) {
    assert.equal(editor.open({ imageUrl: path }), null);
  }
  assert.equal(editor.open({ use: 'guide' }), null);
  assert.equal(reads.length, 0);
});

test('a spoken match waits for a fixed background, permits multiple placements and exports locally', async () => {
  const { editor, get, reads, state, downloads } = fixture();
  editor.open({ language: 'fr', use: 'sticker', choices: [sticker] });
  await tick();
  assert.equal(get('sticker').disabled, true);
  assert.deepEqual(get('items').children.map(el => el.dataset.id), [background.id]);
  get('items').children[0].click();
  await tick();
  assert.equal(get('canvas').hidden, false);
  assert.equal(get('layers').children[0].textContent, '1 · Étoile');
  assert.equal(get('layers').children.length, 1);
  get('search').value = 'EToiLe';
  get('search').trigger('input');
  assert.equal(get('items').children.length, 1);
  get('items').children[0].click();
  await tick();
  assert.equal(get('layers').children.length, 2);
  get('size').value = '50';
  get('size').trigger('input'); get('size').trigger('change');
  const canvas = get('canvas');
  canvas.trigger('pointerdown', { isPrimary: true, button: 0, pointerId: 1, clientX: 200, clientY: 150 });
  canvas.trigger('pointerup', { pointerId: 1, clientX: 200, clientY: 150 });
  canvas.trigger('keydown', { key: 'ArrowRight', shiftKey: true, preventDefault() {}, stopPropagation() {} });
  get('save').click(); await tick();
  assert.deepEqual(downloads, ['blob:collage']);
  assert.equal(state.export.length, 3, 'The selection outline never appears in the PNG');
  assert.deepEqual(state.export[2].slice(1), [223, 150, 375, 300]);
  assert(reads.every(([, options]) => !options.method && options.redirect === 'error' && options.cache === 'no-store'));
  assert(reads.every(([url]) => url.startsWith(api)));
  get('remove').click(); await tick();
  assert.equal(get('layers').children.length, 1);
  get('undo').click(); await tick();
  assert.equal(get('layers').children.length, 2);
  editor.close();
  assert.equal(canvas.width, 0);
});

test('homonyms require a fresh choice and stale named versions never pick a replacement', async () => {
  const { editor, get, reads, state } = fixture();
  editor.open({ imageUrl, use: 'sticker', choices: [sticker, other] });
  await tick();
  assert.equal(get('items').children.length, 2);
  assert.equal(get('layers').children.length, 0);
  get('search').value = 'club-du lac';
  get('search').trigger('input');
  assert.equal(get('items').children.length, 2);
  state.stickers = [{ ...sticker, version: 2 }];
  get('items').children[0].click(); await tick();
  assert.equal(get('layers').children.length, 0);
  assert.equal(get('items').children.length, 0);
  assert(!reads.some(([url]) => url.endsWith('/sticker/image')));
  editor.close();
  editor.open({ imageUrl, use: 'sticker', choices: [sticker] });
  await tick();
  assert.equal(get('items').children.length, 0);
  assert.equal(get('layers').children.length, 0);
  editor.closeForDrawing(imageUrl + '-other');
  assert.equal(get('canvas').hidden, false);
  editor.closeForDrawing(imageUrl);
  assert.equal(get('canvas').hidden, true);
});

test('revocation while encoding prevents the download, removes revoked pixels and blocks undo', async () => {
  const { editor, get, downloads, state, closed } = fixture();
  editor.open({ imageUrl, choices: [sticker] });
  await tick();
  assert.equal(get('layers').children.length, 1);
  state.encode = callback => { state.stickers = [other]; callback({}); };
  get('save').click(); await tick();
  assert.equal(downloads.length, 0);
  assert.equal(get('layers').children.length, 0);
  assert.equal(get('canvas').paints.length, 1);
  assert.equal(get('undo').disabled, true);
  assert(closed.some(url => url.endsWith('/sticker/image')));
  assert(!get('items').children.some(button => button.dataset.id === sticker.id));
  assert.match(get('status').textContent, /retirée/);
  editor.close();
});

test('offline, hidden, expired and mismatched scopes hide assets and block stale downloads', async () => {
  const { editor, get, document, downloads, event, state } = fixture();
  editor.open({ imageUrl, choices: [sticker] }); await tick();
  await event('offline');
  assert.equal(get('canvas').width, 0);
  assert.equal(get('items').children.length, 0);
  assert.equal(get('layers').children.length, 0);
  assert.equal(get('save').disabled, true);
  await event('online');
  assert.equal(get('layers').children.length, 1);
  document.hidden = true; await event('visibilitychange');
  assert.equal(get('canvas').hidden, true);
  state.stickers = [];
  document.hidden = false; await event('visibilitychange');
  assert.equal(get('layers').children.length, 0);
  assert.equal(get('canvas').hidden, false);
  state.ready = false;
  get('save').click(); await tick();
  assert.equal(get('canvas').hidden, true);
  assert.equal(get('retry').hidden, false);
  assert.equal(downloads.length, 0);
  state.ready = true;
  state.stickers = [background];
  get('retry').click(); await tick();
  assert.equal(get('canvas').hidden, true);
  assert.equal(get('items').children.length, 0);
  editor.close();
});

test('a revoked background clears the surface, leaving no way to download the former copy', async () => {
  const { editor, get, state } = fixture();
  editor.open({ use: 'background', choices: [background] }); await tick();
  assert.equal(get('canvas').hidden, false);
  state.backgrounds = [];
  state.check(); await tick();
  assert.equal(get('canvas').hidden, true);
  assert.equal(get('save').disabled, true);
  assert.equal(get('undo').disabled, true);
  assert.equal(get('background')['aria-pressed'], 'true');
  editor.close();
});

test('only a bounded plan for a scoped drawing may place logos', () => {
  const { editor, reads } = fixture();
  const valid = plan();
  const item = valid.items[0];
  for (const options of [
    { plan: valid }, { imageUrl, plan: valid, choices: [sticker] }, { imageUrl, plan: valid, use: 'background' },
    { imageUrl: '/api/images/original', plan: valid }, { imageUrl, plan: { ...valid, layout: 'other' } }
  ]) assert.equal(editor.open(options), null);
  for (const items of [[], [null], new Array(9).fill(item), [{ ...item, id: '../other' }],
    [{ ...item, version: 0 }], [{ ...item, role: 'other' }]]) {
    assert.equal(editor.open({ imageUrl, plan: { layout: 'rink', items } }), null);
  }
  assert.equal(reads.length, 0);
});

test('a drawing receives editable logos in requested order once and undo removes the whole layout', async () => {
  const { editor, get, event, state, reads } = fixture();
  const request = plan();
  request.items[0].url = '/private';
  editor.open({ imageUrl, plan: request });
  request.items.reverse();
  await tick();
  const input = state.calls[0];
  assert.equal(input.background.url, imageUrl);
  assert.deepEqual(JSON.parse(JSON.stringify(input.plan)), plan());
  const urls = [other, sticker].map(s => [api, s.id, 1, 'sticker', 'image'].join('/'));
  assert.deepEqual(Array.from(input.icons, i => i.url), urls);
  assert.deepEqual(get('layers').children.map(e => e.textContent), ['1 · Lune', '2 · Étoile']);
  assert.equal(get('status').dataset.tone, 'success');
  assert.equal(get('save').disabled, false);
  get('canvas').trigger('keydown', { key: 'ArrowRight', preventDefault() {}, stopPropagation() {} });
  await event('offline'); await event('online');
  state.check(); await tick();
  get('save').click(); await tick();
  assert.deepEqual(state.export, [[imageUrl, 0, 0], [urls[0], 125, 240, 150, 120], [urls[1], 564, 90, 75, 60]]);
  get('undo').click(); await tick();
  assert.deepEqual(get('canvas').paints[2], [urls[1], 563, 90, 75, 60]);
  get('undo').click(); await tick();
  assert.equal(get('layers').children.length, 0);
  assert.equal(get('undo').disabled, true);
  assert.equal(state.calls.length, 1);
  assert(reads.every(([url]) => url.startsWith(api) || [imageUrl, statusUrl].includes(url)));
  editor.close();
});

test('a fallback marks approximate board positions, not ordinary framing', async () => {
  const { editor, get, state } = fixture();
  state.layout.detected = false;
  for (const language of ['fr', 'en']) {
    editor.open({ imageUrl, language, plan: plan() }); await tick();
    assert.equal(get('status').dataset.tone, 'warning');
    assert.match(get('status').textContent, language === 'fr' ? /bandes/ : /boards/);
    assert.equal(get('layers').children.length, 2);
    assert.equal(get('save').disabled, false);
    editor.close();
  }
  editor.open({ imageUrl, language: 'en', plan: plan('frame') }); await tick();
  assert.equal(get('status').dataset.tone, 'success');
  assert.match(get('status').textContent, /resize/);
  editor.close();
});

test('a version change before or during decoding places no logos and never substitutes a new version', async () => {
  for (const stage of ['before', 'during', 'after']) {
    const { editor, get, state, reads, closed } = fixture();
    const replace = () => { state.stickers = [{ ...sticker, version: 2 }, other]; };
    if (stage === 'before') replace();
    else state.onDecode = url => { if (url.includes(stage === 'during' ? other.id : sticker.id)) replace(); };
    editor.open({ imageUrl, plan: plan() }); await tick();
    assert.equal(state.calls.length, 0);
    assert.equal(get('layers').children.length, 0);
    assert.deepEqual(get('canvas').paints, [[imageUrl, 0, 0]]);
    assert.match(get('status').textContent, /Aucun logo/);
    assert(!reads.some(([url]) => url.endsWith('/2/sticker/image')));
    if (stage === 'before') assert(!reads.some(([url]) => url.endsWith('/sticker/image')));
    else assert.equal(closed.filter(url => url.endsWith('/sticker/image')).length, stage === 'during' ? 1 : 2);
    editor.close();
  }
});

test('the arrangement respects the total decode budget and pinned drawing revision', async () => {
  const { editor, get, state } = fixture();
  state.stickers = [sticker, other].map(row => ({ ...row, width: 6000, height: 2600 }));
  editor.open({ imageUrl, plan: plan() }); await tick();
  assert.equal(state.calls.length, 0);
  assert.match(get('status').textContent, /trop grandes/);
  assert.equal(get('layers').children.length, 0);
  editor.close();
  state.stickers = [sticker, other];
  state.onDecode = url => { if (url === imageUrl) state.hash = 'b'.repeat(64); };
  editor.open({ imageUrl, plan: plan() }); await tick();
  assert.equal(state.calls.length, 0);
  assert.equal(get('save').disabled, true);
  assert.equal(get('canvas').hidden, true);
  editor.close();
});

test('offline loading can resume and a revoked auto-placement still blocks export', async () => {
  const { editor, get, state, event, downloads } = fixture();
  state.enabled = false;
  editor.open({ imageUrl, plan: plan() }); await tick();
  assert.equal(get('retry').hidden, false);
  state.enabled = true;
  await event('online');
  assert.equal(get('layers').children.length, 2);
  state.encode = done => { state.stickers = [other]; done({}); };
  get('save').click(); await tick();
  assert.equal(downloads.length, 0);
  assert.equal(get('layers').children.length, 1);
  assert.equal(get('undo').disabled, true);
  assert.equal(state.calls.length, 1);
  assert.match(get('status').textContent, /retirée/);
  editor.close();
});
