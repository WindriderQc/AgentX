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
const tick = () => new Promise(resolve => setImmediate(resolve));

function fixture() {
  const elements = {}, listeners = {}, reads = [], downloads = [], closed = [];
  const context = {
    stickers: [sticker, other], backgrounds: [background], ready: true, enabled: true,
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
    async fetch(url, options) {
      reads.push([url, options]);
      if (!context.enabled) throw new Error('unavailable');
      if (url === statusUrl) return { ok: context.ready, json: async () => ({ ok: true,
        operation: { statusUrl, id: drawingId, state: 'completed', runtimeRestored: true, artifact: { url: imageUrl, sha256: 'a'.repeat(64) } } }) };
      if ([api + '?use=sticker', api + '?use=background'].includes(url)) return { ok: true, json: async () =>
        ({ ok: true, items: url.endsWith('sticker') ? context.stickers : context.backgrounds }) };
      const item = url === imageUrl ? background : [...context.stickers, ...context.backgrounds].find(entry =>
        entry.uses.some(role => url === [api, entry.id, entry.version, role, 'image'].join('/')));
      return { ok: Boolean(item), blob: async () => ({ type: 'image/png', width: item.width, height: item.height, url }) };
    },
    createImageBitmap: async blob => ({ ...blob, close: () => closed.push(blob.url) }),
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
