'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
class Element {
  constructor(tag) { this.tagName = tag; this.children = []; this.dataset = {}; this.listeners = {}; this.textContent = ''; this.isConnected = true;
    this.style = new Map(); this.style.setProperty = this.style.set.bind(this.style); }
  get ownerDocument() { return global.document; }
  get parentNode() { return this.parent; }
  set textContent(text) { this.value = text; this.children = []; }
  get textContent() { return this.value; }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  prepend(child) { child.parent = this; this.children.unshift(child); }
  replaceChildren(...children) { this.children = []; this.append(...children); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); this.parent = null; this.isConnected = false; }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  setAttribute() {}
  get childElementCount() { return this.children.length; }
  get lastElementChild() { return this.children.at(-1); }
  find(tag) { return this.tagName === tag ? this : this.children.map(child => child.find(tag)).find(Boolean); }
  text() { return [this.textContent, ...this.children.map(child => child.text())].join(' '); }
}
global.document = { createElement: tag => new Element(tag) };
require('../public/conversation-images');
require('../public/display-board');
const { create, resume } = globalThis.ConversationImages;
const id = '33333333-3333-4333-8333-333333333333';
const base = '/api/voice-personas/family/sessions/family-session';
const pending = { id, state: 'accepted', runtimeRestored: false, statusUrl: `${base}/images/${id}` };
const ready = { ...pending, state: 'completed', runtimeRestored: true,
  artifact: { url: pending.statusUrl + '/image', sha256: 'a'.repeat(64) } };
const block = operation => ({ key: 'image:' + id, kind: 'image', source: 'local', title: 'Robots', body: 'Two robots', operation });
const response = operation => ({ ok: true, json: async () => ({ ok: true, operation }) });
async function until(predicate) { for (let i = 0; i < 100; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)); } assert.fail('UI did not reach expected state'); }

test('only an explicit loaded Family drawing opens the composer, which follows the card lifecycle', () => {
  const calls = [], closed = [], holders = [];
  globalThis.FamilyComposer = { open: options => calls.push(options), closeForDrawing: url => closed.push(url) };
  try {
    const holder = create(block(ready), { space: 'family', language: 'fr', fetcher: null });
    holders.push(holder);
    assert.equal(holder.find('button'), undefined);
    holder.find('img').listeners.load();
    assert.equal(holder.dataset.familyDrawing, 'ready');
    assert.equal(holder.find('button').textContent, 'Ajouter un autocollant');
    holder.find('button').listeners.click();
    assert.deepEqual(calls, [{ language: 'fr', use: 'sticker', imageUrl: ready.artifact.url }]);
    holder._dispose();
    assert.equal(holder.dataset.familyDrawing, undefined);
    assert.deepEqual(closed, [ready.artifact.url]);
    holder.find('button').listeners.click();
    assert.equal(calls.length, 1);
    const privateUrl = ready.statusUrl.replace('/family/', '/private/');
    const personal = create(block({ ...ready, statusUrl: privateUrl, artifact: { ...ready.artifact, url: privateUrl + '/image' } }),
      { space: 'personal', fetcher: null });
    const illustration = create({ ...block(ready), presentation: 'illustration' }, { space: 'family', fetcher: null });
    holders.push(personal, illustration);
    for (const card of [personal, illustration]) {
      card.find('img').listeners.load();
      assert.equal(card.find('button'), undefined);
    }
  } finally {
    holders.forEach(holder => holder._dispose());
    delete globalThis.FamilyComposer;
  }
});

test('a preparing drawing becomes an image only after verified completion; all polling is read-only', async () => {
  const reads = [];
  const holder = create(block(pending), { space: 'family', delay: 5, fetcher: async (url, options) => {
    reads.push({ url, options }); return response(reads.length === 1 ? { ...pending, state: 'generating' } : ready);
  } });
  assert.equal(holder.find('img'), undefined);
  assert.equal(holder._presentationState(), 'loading');
  await until(() => holder.find('img'));
  assert.equal(holder.find('img').src, ready.artifact.url);
  holder.find('img').listeners.load();
  assert.equal(holder._presentationState(), 'visible');
  assert.match(holder.text(), /Your image is ready/);
  assert.equal(reads.length, 2);
  assert.ok(reads.every(read => read.url === pending.statusUrl && !read.options.method));
  // A family drawing never links to the adult workshop; a private one does.
  assert.equal(holder.find('a').href, ready.artifact.url);
  assert.doesNotMatch(holder.text(), /workshop/);
  holder._dispose();
  const personal = create(block({ ...pending, statusUrl: pending.statusUrl.replace('/family/', '/private/') }), { space: 'personal', fetcher: async () => new Promise(() => {}) });
  assert.equal(personal.find('a').href, '/images?operation=' + id);
  personal._dispose();
});

test('Nestor opens an empty frame, paints only real previews in order, and keeps the last until the PNG loads', async () => {
  const statusUrl = pending.statusUrl.replace('/family/', '/private/');
  const operation = { ...pending, state: 'queued', statusUrl, dimensions: { width: 576, height: 768 } };
  const final = { ...operation, ...ready, statusUrl, artifact: { ...ready.artifact, url: statusUrl + '/image' } };
  let stream, release;
  const receipt = new Promise(resolve => { release = resolve; });
  class EventStream {
    constructor(url) { this.url = url; this.listeners = {}; stream = this; }
    addEventListener(name, callback) { this.listeners[name] = callback; }
    preview(step, jpeg) { this.listeners.preview({ data: JSON.stringify({ step, jpeg }) }); }
    close() { this.closed = true; }
  }
  const images = [], paints = [], createElement = global.document.createElement;
  global.document.createElement = tag => {
    const element = createElement(tag);
    if (tag === 'canvas') element.getContext = () => ({ drawImage: image => paints.push(image.src) });
    if (tag === 'img') { element.naturalWidth = 32; element.naturalHeight = 24; images.push(element); }
    return element;
  };
  const holder = create(block(operation), { EventStream, fetcher: () => receipt });
  const stage = holder.children.find(child => child.className === 'conversation-drawing-frame');
  const canvas = stage.find('canvas');
  try {
    assert.equal(stage.hidden, false);
    assert.equal(holder.style.get('--drawing-ratio'), 0.75);
    assert.equal(canvas.hidden, true);
    assert.equal(stream.url, statusUrl + '/previews');
    assert.equal(holder.find('img'), undefined);
    stream.preview(1, 'AQ==');
    images[0].listeners.load();
    stream.preview(2, 'Ag==');
    images[1].listeners.load();
    stream.preview(1, 'Aw==');
    assert.deepEqual(paints, ['data:image/jpeg;base64,AQ==', 'data:image/jpeg;base64,Ag==']);
    assert.equal(canvas.hidden, false);
    assert.equal(holder._presentationState(), 'loading');
    release(response(final));
    await until(() => holder.find('img'));
    assert.equal(stream.closed, true);
    assert.equal(holder.find('img').src, final.artifact.url);
    assert.equal(stage.hidden, false);
    assert.equal(holder.find('img').hidden, true);
    holder.find('img').listeners.load();
    assert.equal(stage.hidden, true);
    assert.equal(holder._presentationState(), 'visible');
    assert.match(holder.text(), /Your image is ready/);
  } finally {
    global.document.createElement = createElement;
    release(response(final));
    holder._dispose();
  }
});
test('completed without restoration, a forged artifact URL, or an unrelated operation never display an image', async () => {
  for (const operation of [{ ...ready, runtimeRestored: false }, { ...ready, artifact: { ...ready.artifact, url: 'https://external.test/private.png' } },
    { ...ready, id: '44444444-4444-4444-8444-444444444444' }]) {
    let read = false;
    const holder = create(block(pending), { space: 'family', fetcher: async () => { read = true; return response(operation); } });
    await until(() => read); await new Promise(resolve => setImmediate(resolve));
    assert.equal(holder.find('img'), undefined); holder._dispose();
  }
  let called = false;
  const wrongSpace = create(block({ ...pending, statusUrl: pending.statusUrl.replace('/family/', '/private/') }),
    { space: 'family', fetcher: async () => { called = true; } });
  await new Promise(resolve => setTimeout(resolve, 10)); assert.equal(called, false); wrongSpace._dispose();
});
test('terminal failure does not loop or create another drawing, and removed cards stop watching', async () => {
  let reads = 0;
  const holder = create(block(pending), { space: 'family', delay: 5, fetcher: async () => { reads += 1; return response({ ...pending, state: 'unknown' }); } });
  await until(() => reads === 1); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(reads, 1); assert.match(holder.text(), /No new drawing is started/); holder._dispose();
  assert.equal(holder._presentationState(), 'unavailable');
  const disconnected = create(block(pending), { space: 'family', fetcher: async () => { assert.fail('A removed card must not poll'); } });
  disconnected.isConnected = false; await new Promise(resolve => setTimeout(resolve, 10)); disconnected._dispose();
});
test('resume recovers accepted operations missing from audit without POST, ignores foreign scopes, and respects navigation', async () => {
  const added = [], requests = [];
  const fetcher = async (url, options) => { requests.push({ url, options }); return { ok: true, json: async () => ({ ok: true,
    blocks: [block(pending), block({ ...pending, statusUrl: pending.statusUrl.replace('family-session', 'other-session') })] }) }; };
  await resume(base, item => added.push(item), { fetcher });
  assert.equal(added.length, 1); assert.equal(requests[0].url, base + '/images'); assert.equal(requests[0].options.method, undefined);
  await resume(base, () => assert.fail('Old session must not redraw after navigation'), { fetcher, current: () => false });
});
test('repeated stream and history receipts replace one card and dispose its old watcher', () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => response({ ...pending, state: 'unknown' });
  try {
    const container = new Element('section'), board = globalThis.DisplayBoard.create(container, { space: 'family' });
    board.add(block(pending)); board.add(block(pending));
    assert.equal(container.children[1].children.length, 1); assert.equal(board.has('image:' + id), true);
    board.clear(); assert.equal(board.has('image:' + id), false);
  } finally { globalThis.fetch = original; }
});

test('the kitchen drawing follows the selected conversation language through receipt and download', async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async () => response(ready);
  const visual = new Element('section');
  const screen = globalThis.DisplayBoard.createScreen({ text: new Element('section'), visual }, { space: 'family', getLanguage: () => 'fr' });
  try {
    screen.add(block(pending));
    assert.match(visual.text(), /Ta demande de dessin est reçue/);
    await until(() => visual.find('img'));
    visual.find('img').listeners.load();
    assert.match(visual.text(), /Ton image est prête/);
    assert.match(visual.text(), /Télécharger l’image/);
  } finally {
    screen.clear();
    globalThis.fetch = prevFetch;
  }
});

for (const [event, expected, text, rejected] of [
  ['load', 'visible', /Ton image est prête/, /Cette image est indisponible/],
  ['error', 'unavailable', /Cette image est indisponible/, /Ton image est prête/]
]) {
  test(`a restored drawing waits for actual image ${event} and an identical poll preserves it`, async () => {
    let release;
    const receipt = new Promise(resolve => { release = resolve; });
    const reads = [];
    const holder = create(block(ready), { space: 'family', language: 'fr', fetcher: async (url, options) => {
      reads.push({ url, options }); return receipt;
    }, displayRetryMs: [] });
    try {
      const img = holder.find('img');
      assert.ok(img);
      assert.equal(holder._presentationState(), 'loading');
      assert.doesNotMatch(holder.text(), /Ton image est prête/);
      img.listeners[event]();
      assert.equal(holder._presentationState(), expected);
      assert.match(holder.text(), text);
      assert.doesNotMatch(holder.text(), rejected);
      await until(() => reads.length === 1);
      release(response({ ...ready, artifact: { ...ready.artifact } }));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(holder._presentationState(), expected);
      assert.match(holder.text(), text);
      assert.doesNotMatch(holder.text(), rejected);
      assert.equal(holder.find('img'), event === 'load' ? img : undefined);
      assert.equal(reads[0].url, pending.statusUrl);
      assert.equal(reads[0].options.method, undefined);
    } finally {
      release(response(ready));
      holder._dispose();
    }
  });
}

test('an artifact that briefly fails stays pending, retries the same URL, and is visible only after load', async () => {
  let reads = 0;
  const holder = create(block(pending), { space: 'family', language: 'fr', delay: 1, displayRetryMs: [5, 5],
    fetcher: async () => response(++reads === 1 ? { ...pending, state: 'generating' } : ready) });
  try {
    await until(() => holder.find('img'));
    const first = holder.find('img');
    assert.equal(first.hidden, true);
    assert.equal(holder.find('a'), undefined);
    first.listeners.error();
    assert.equal(holder._presentationState(), 'loading');
    assert.doesNotMatch(holder.text(), /indisponible|est prête/);
    await until(() => holder.find('img'));
    const second = holder.find('img');
    assert.notEqual(second, first);
    assert.equal(second.src, first.src);
    assert.equal(second.hidden, true);
    second.listeners.load();
    assert.equal(second.hidden, false);
    assert.equal(holder._presentationState(), 'visible');
    assert.match(holder.text(), /Ton image est prête/);
    assert.equal(holder.find('a').href, first.src);
    assert.equal(reads, 2);
  } finally { holder._dispose(); }
});

test('persistent artifact failure is reported after the finite retry and never offers download', async () => {
  const holder = create(block(ready), { space: 'family', language: 'fr', displayRetryMs: [5],
    fetcher: async () => response(ready) });
  try {
    holder.find('img').listeners.error();
    assert.equal(holder._presentationState(), 'loading');
    await until(() => holder.find('img'));
    holder.find('img').listeners.error();
    assert.equal(holder._presentationState(), 'unavailable');
    assert.match(holder.text(), /Cette image est indisponible/);
    assert.equal(holder.find('a'), undefined);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(holder.find('img'), undefined);
  } finally { holder._dispose(); }
});

function guardianCue(cards, session = base, language = 'fr') {
  const cue = require('../public/reply-attribution').create({ family: true, visual: { querySelectorAll: () => cards } });
  cue.receive('next', { tools: { conversationRelay: {
    authority: 'core.conversation-continuity', role: 'relay', completed: true, handoffCategory: 'image_reserved'
  } } }, language, session);
  const row = new Element('div');
  cue.attach(row, 'next');
  return { label: row.children[0], cue };
}

test('the Guardian follows verified image phases, never a saved snapshot or another session', async t => {
  const reads = [];
  const card = create(block({ ...pending, state: 'generating' }), { space: 'family', delay: 1,
    fetcher: (url, options) => new Promise(resolve => reads.push({ resolve, url, options })) });
  t.after(() => card._dispose());
  const { label } = guardianCue([card]);
  assert.equal(label.text(), 'Gardien actif');
  for (const [index, [state, text]] of [
    ['queued', 'Gardien actif'], ['accepted', 'Gardien actif'], ['reserving', 'Préparation de l’image'],
    ['generating', 'Image en cours'], ['archiving', 'Sauvegarde de l’image'], ['restoring', 'Vérification de l’image']
  ].entries()) {
    await until(() => reads.length > index);
    reads[index].resolve(response({ ...pending, state }));
    await until(() => reads.length > index + 1);
    assert.equal(label.children[0]?.textContent ?? label.textContent, text);
    assert.equal(guardianCue([card], base + '-other').label.text(), 'Gardien actif');
  }
  reads[6].resolve(response(ready));
  await until(() => card.find('img'));
  assert.equal(label.text(), 'Réponse du Gardien');
  assert.equal(label.dataset.active, undefined);
  assert.equal(reads.length, 7);
  assert.ok(reads.every(read => read.url === pending.statusUrl && !read.options.method));
});

test('a disconnected, failed, invalid or closed image retires its cue without a new request', async t => {
  for (const end of ['network', 'failed', 'invalid', 'closed', 'new-turn']) {
    let reads = 0;
    const next = Promise.withResolvers();
    const card = create(block(pending), { space: 'family', delay: 1, fetcher: async () =>
      ++reads === 1 ? response({ ...pending, state: 'generating' }) : next.promise });
    t.after(() => card._dispose());
    await until(() => reads === 2);
    const { label, cue } = guardianCue([card], base, 'en');
    assert.equal(label.text(), 'Guardian active Creating image');
    if (end === 'closed' || end === 'new-turn') {
      if (end === 'closed') card._dispose();
      else cue.clear();
      assert.equal(label.text(), 'Guardian reply');
      next.resolve(response(ready));
    } else if (end === 'network') next.reject(new Error('offline'));
    else if (end === 'invalid') next.resolve(response({ ...pending, statusUrl: base + '/images/other' }));
    else next.resolve(response({ ...pending, state: 'failed' }));
    await until(() => label.text() === 'Guardian reply');
    card._dispose();
  }
});

test('Family illustrations never report personal image work on a Guardian reply', () => {
  const card = create({ ...block(pending), presentation: 'illustration' }, { space: 'family', fetcher: null });
  assert.equal(card._followDrawing, undefined);
  assert.equal(guardianCue([card]).label.text(), 'Gardien actif');
  card._dispose();
});
