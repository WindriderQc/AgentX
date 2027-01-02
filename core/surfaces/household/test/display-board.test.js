'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// A minimal DOM: enough for the board to build its cards without a browser.
class Element {
  constructor(tag) {
    this.tagName = tag.toUpperCase(); this.children = []; this.dataset = {}; this.listeners = {}; this.textContent = ''; this.hidden = false;
    const classes = new Set();
    this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
  }
  setAttribute(name, value) { this[name] = value; }
  append(...nodes) { nodes.forEach(node => { node.parent = this; }); this.children.push(...nodes); }
  prepend(node) { node.parent = this; this.children.unshift(node); }
  insertBefore(node, before) { node.parent = this; this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
  replaceChildren(...nodes) { this.children = nodes; }
  addEventListener(type, handler) { this.listeners[type] = handler; }
  get childElementCount() { return this.children.length; }
  get lastElementChild() { const last = this.children.at(-1); return { remove: () => this.children.pop(), ...last }; }
  querySelector(selector) { return this.find(node => String(node.className || '').split(/\s+/).includes(selector.slice(1))); }
  find(predicate) {
    for (const child of this.children) {
      if (predicate(child)) return child;
      const nested = child.find?.(predicate);
      if (nested) return nested;
    }
    return null;
  }
  text() { return [this.textContent, ...this.children.map(child => child.text?.() || '')].join(' '); }
}
global.document = { createElement: tag => new Element(tag) };
require('../public/display-board');
const { create, safeUrl } = globalThis.DisplayBoard;

test('mixed table cards retain surrounding prose, lists and subsequent tables in order', () => {
  const body = 'Heading\r\n| A | B |\r\n|---|---|\r\n| 1 | 2 |\r\n\r\n- First\n- Second\n\n| C | D |\n| 3 | 4 |\nEnd';
  const card = globalThis.DisplayBoard.render({ kind: 'table', body }, {});
  const parts = card.find(el => el.className === 'display-block-mixed').children;
  assert.deepEqual(parts.map(el => el.tagName), ['PRE', 'DIV', 'PRE', 'DIV', 'PRE']);
  assert.deepEqual(parts.map(el => el.text().trim().replace(/\s+/g, ' ')),
    ['Heading', 'A B 1 2', '- First - Second', 'C D 3 4', 'End']);
  assert.equal(card._displayBlock.body, body);
});

test('table fallbacks keep ambiguous cells and untrusted prose as inert text', () => {
  for (const body of ['| name | cost |\n| --- | --- |\n| a\\|b | 3 |', 'A | B\nX | Y']) {
    const card = globalThis.DisplayBoard.render({ kind: 'table', body }, {});
    assert.equal(card.find(el => el.tagName === 'PRE').textContent, body);
  }
  const card = globalThis.DisplayBoard.render({ kind: 'table', body: '| A | B |\n| - | - |\n<img src=x>' }, {});
  assert.equal(card.find(el => el.tagName === 'PRE').textContent, '<img src=x>');
  assert.equal(card.find(el => el.tagName === 'IMG'), null);
  assert.equal(card.find(el => el.tagName === 'TABLE').children.length, 2);
});

test('only an explicitly shown image reveals the workspace; history, companion and search cards do not', () => {
  const previous = globalThis.NestorPagePresentation;
  let reveals = 0;
  globalThis.NestorPagePresentation = { mount: () => ({ board: new Element('section'), update() {},
    canFollow: () => true, active: () => false, revealImage: () => { reveals++; } }) };
  try {
    const screen = globalThis.DisplayBoard.createScreen({ text: new Element('section'), visual: new Element('section') });
    const image = { kind: 'image', body: 'Synthetic landscape', source: 'web', status: 'found',
      image: { url: 'https://images.example.test/picture.jpg', sourceLabel: 'Synthetic source' } };
    assert.equal(screen.add(image), true);
    assert.equal(reveals, 1);
    screen.restore([image]);
    screen.addCompanion(image);
    screen.add({ kind: 'link', body: 'https://source.example.test/article' });
    screen.add({ kind: 'image' }); // invalid block
    assert.equal(reveals, 1, 'Only the explicit, accepted image add requests focus on its content');
  } finally { globalThis.NestorPagePresentation = previous; }
});

test('the board stays hidden until something is shown, newest first', () => {
  const container = new Element('section');
  const board = create(container, { secrets: true });
  assert.equal(container.hidden, true);
  board.add({ id: 'b1', kind: 'list', title: 'Étapes', body: '1. a' });
  board.add({ id: 'b2', kind: 'code', title: '', body: 'npm test' });
  assert.equal(container.hidden, false);
  const list = container.children[1];
  assert.deepEqual(list.children.map(card => card.dataset.kind), ['code', 'list']);
  assert.equal(list.children[0].find(node => node.className === 'display-block-title').textContent, 'Code');
  board.add({ kind: 'list', title: '   ', body: '- Un outil' });
  assert.equal(list.children[0].find(node => node.className === 'display-block-title').textContent, 'Liste');
  board.clear();
  assert.equal(container.hidden, true);
});

test('a secret is masked until revealed and never rendered in Famille', () => {
  const container = new Element('section');
  create(container, { secrets: false }).add({ id: 'b1', kind: 'secret', title: 'Clé', body: 'sk-live' });
  assert.equal(container.hidden, true, 'Famille drops a secret block entirely');

  const privateBoard = new Element('section');
  create(privateBoard, { secrets: true }).add({ id: 'b1', kind: 'secret', title: 'Clé', body: 'sk-live' });
  const card = privateBoard.children[1].children[0];
  assert.doesNotMatch(card.text(), /sk-live/);
  const value = card.find(node => node.dataset.masked === 'true');
  const reveal = card.find(node => node.textContent === 'Show');
  reveal.listeners.click();
  assert.equal(value.textContent, 'sk-live');
  reveal.listeners.click();
  assert.doesNotMatch(value.textContent, /sk-live/);
});

test('a restored secret says it was not retained', () => {
  const container = new Element('section');
  create(container, { secrets: true }).restore([{ id: 'b1', kind: 'secret', title: 'Clé', body: '', redacted: true }]);
  assert.match(container.text(), /not kept/);
});

test('a rediscovered drawing stays behind the resumed Famille photo and new explicit requests can take focus', () => {
  const visual = new Element('section'), text = new Element('section');
  const screen = globalThis.DisplayBoard.createScreen({ visual, text }, { space: 'family' });
  const photoUrl = '/api/photos/frame/12345678-1234-4123-8123-123456789abc/image';
  const photo = { kind: 'image', source: 'family-task', key: 'family-tidy-photo', title: 'Jouets', body: 'Le bac bleu',
    status: 'found', image: { url: photoUrl } };
  const drawing = { kind: 'image', source: 'local', title: 'Dessin', body: 'Dinosaure', key: 'image:earlier', status: 'queued' };
  screen.restore([photo]);
  screen.add(drawing, { recovered: true });
  const cards = visual.children[1].children;
  assert.deepEqual(cards.map(card => card.dataset.key), [photo.key, drawing.key]);
  assert.equal(cards[0].find(element => element.tagName === 'IMG').src, photoUrl);
  screen.add({ ...drawing, key: 'image:new' });
  assert.equal(cards[0].dataset.key, 'image:new');
  for (const url of ['https://example.test/photo', photoUrl + '?other=1', '/api/photos/assets/other/thumbnail']) {
    screen.add({ ...photo, image: { url } });
    assert.equal(visual.children[1].children[0].find(element => element.tagName === 'IMG'), null);
  }
});

test('links open http(s) targets and exact same-origin Core image operations', () => {
  assert.equal(safeUrl('https://example.test/a'), 'https://example.test/a');
  assert.equal(safeUrl('www.example.test'), 'https://www.example.test/');
  assert.equal(safeUrl('javascript:alert(1)'), '');
  const studio = '/images?operation=33333333-3333-4333-8333-333333333333';
  assert.equal(safeUrl(studio), studio);
  assert.equal(safeUrl('//external.test/images?operation=33333333-3333-4333-8333-333333333333'), '');
  assert.equal(safeUrl(studio + '&redirect=https://external.test'), '');
  const container = new Element('section');
  create(container).add({ id: 'studio', kind: 'link', title: 'Studio d’images', body: studio });
  assert.equal(container.find(element => element.tagName === 'A').href, studio);
});

test('the page loads the board before the conversation that mounts it', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
  assert.ok(html.indexOf('display-board.js') > 0 && html.indexOf('display-board.js') < html.indexOf('conversation-page.js'));
  assert.ok(html.includes('display-board.css'));
  assert.ok(html.indexOf('markdown-links.js') > 0 && html.indexOf('markdown-links.js') < html.indexOf('display-board.js'));
});

test('Markdown link cards use labels, preserve targets and respect family link settings', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: key => store.get(key) ?? null };
  const url = 'https://example.test/wiki/Sky_(astronomy)?year=2026';
  const body = `[Le ciel de novembre](${url}) https://example.test/next`;
  const card = space => {
    const container = new Element('section');
    create(container, { space }).add({ kind: 'link', body });
    return container;
  };
  try {
    const personal = card('personal'), link = personal.find(node => node.tagName === 'A');
    assert.equal(link.textContent, 'Le ciel de novembre');
    assert.equal(link.href, url);
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noopener noreferrer');
    assert.doesNotMatch(personal.text(), /\[|\]\(/);
    const family = card('family');
    assert.equal(family.find(node => node.tagName === 'A'), null);
    assert.ok(family.text().includes(url), 'the URL remains readable when links are disabled');
    store.set('household.space.family.links', 'clickable');
    assert.equal(card('family').find(node => node.tagName === 'A').href, url);
    const unsafe = new Element('section');
    create(unsafe).add({ kind: 'link', body: '[Ouvrir](javascript:alert(1)) <img src=x onerror=alert(1)>' });
    assert.equal(unsafe.find(node => ['A', 'IMG'].includes(node.tagName)), null);
  } finally { delete globalThis.localStorage; }
});

test('pictures go to their own zone, with provenance, and a missing one says so', () => {
  const text = new Element('section'), visual = new Element('section');
  const screen = globalThis.DisplayBoard.createScreen({ text, visual }, { secrets: false });
  assert.equal(screen.add({ id: 'b1', kind: 'list', title: '', body: '- a' }), true, 'a drawn block is reported');
  assert.equal(screen.add({ id: 'b0', kind: 'secret', title: '', body: 'x' }), false, 'a refused one is not');
  screen.add({ id: 'b2', kind: 'image', source: 'web', title: 'Girafe', body: 'girafe', status: 'found',
    image: { url: 'https://images.example.test/g.jpg', origin: 'https://zoo.example.test/g', originTitle: 'Zoo', sourceLabel: 'Internet' } });
  assert.deepEqual(text.children[1].children.map(card => card.dataset.kind), ['list']);
  assert.deepEqual(visual.children[1].children.map(card => card.dataset.kind), ['image']);
  const card = visual.children[1].children[0];
  const img = card.find(node => node.tagName === 'IMG');
  assert.equal(img.src, 'https://images.example.test/g.jpg');
  assert.equal(img.referrerPolicy, 'no-referrer');
  assert.equal(card.find(node => node.tagName === 'A').href, 'https://zoo.example.test/g');
  assert.match(card.text(), /Internet/);

  screen.add({ id: 'b3', kind: 'image', source: 'photos', title: '', body: 'cabane', status: 'found',
    image: { url: '/api/voice-personas/family/visuals/file?source=photos&path=a.jpg', sourceLabel: 'Photos de la famille' } });
  assert.equal(visual.children[1].children[0].find(node => node.tagName === 'IMG').src, '/api/voice-personas/family/visuals/file?source=photos&path=a.jpg');
  for (const image of [null, { url: 'javascript:alert(1)' }, { url: '/etc/passwd' }]) {
    screen.add({ id: 'b4', kind: 'image', body: 'licorne', status: image ? 'found' : 'missing', image });
    const latest = visual.children[1].children[0];
    assert.equal(latest.find(node => node.tagName === 'IMG'), null);
    assert.match(latest.text(), /No image found for “licorne”/);
  }
  screen.clear();
  assert.equal(text.hidden && visual.hidden, true);
});

test('on the Famille screen, the zone that drew last is what Nestor reads first', () => {
  const previous = globalThis.AgentXPresentationObservation;
  globalThis.AgentXPresentationObservation = { observe: card => ({ kind: card.dataset.kind }) };
  try {
    const text = new Element('section'), visual = new Element('section');
    const screen = globalThis.DisplayBoard.createScreen({ text, visual }, { space: 'family' });
    screen.add({ id: 'b1', kind: 'list', title: 'Étapes', body: '- a' });
    screen.add({ id: 'b2', kind: 'image', source: 'web', title: 'Girafe', body: 'girafe', status: 'found',
      image: { url: 'https://images.example.test/g.jpg', sourceLabel: 'Internet' } });
    assert.deepEqual(screen.context().map(row => row.kind), ['image', 'list'], 'the newer picture comes first');
    screen.add({ id: 'b3', kind: 'code', title: '', body: 'x' });
    assert.deepEqual(screen.context().map(row => row.kind), ['code', 'image']);
    screen.add({ id: 'b0', kind: 'secret', title: '', body: 'x' });
    assert.deepEqual(screen.context().map(row => row.kind), ['code', 'image'], 'a refused block changes nothing');
    screen.clear();
    screen.restore([{ id: 'b1', kind: 'image', source: 'web', title: 'Girafe', body: 'girafe', status: 'found',
      image: { url: 'https://images.example.test/g.jpg', sourceLabel: 'Internet' } }, { id: 'b2', kind: 'list', title: '', body: '- a' }]);
    assert.deepEqual(screen.context().map(row => row.kind), ['list', 'image'], 'a restored turn keeps its order');
  } finally { globalThis.AgentXPresentationObservation = previous; }
});

test('a math picture is drawn by <llmx-stage> in the Images zone and its receipt goes back to the dock', async () => {
  const bus = new EventTarget(), receipts = [];
  globalThis.addEventListener = bus.addEventListener.bind(bus);
  globalThis.dispatchEvent = bus.dispatchEvent.bind(bus);
  globalThis.addEventListener('persona-scene-receipt', event => receipts.push(event.detail));
  const created = [];
  const originalCreate = document.createElement;
  document.createElement = tag => { const element = originalCreate(tag); if (tag === 'llmx-stage') created.push(element); return element; };
  globalThis.customElements = { get: name => name === 'llmx-stage', whenDefined: () => new Promise(() => {}) };
  try {
    const text = new Element('section'), visual = new Element('section');
    const screen = globalThis.DisplayBoard.createScreen({ text, visual }, { space: 'family' });
    screen.add({ key: 'scene', kind: 'scene', title: '8 + 5 = 13', scene: { kind: 'add', a: 8, b: 5 } });
    screen.add({ key: 'scene', kind: 'scene', title: 'On compte jusqu’à 12', scene: { kind: 'count', to: 12 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(visual.children[1].children.length, 1, 'the newer picture replaces the previous one');
    assert.equal(text.hidden, true, 'pictures never land in the text zone');
    assert.deepEqual(created.at(-1).scene, { kind: 'count', to: 12 });
    created.at(-1).listeners['llmx-scene-applied']();
    assert.deepEqual(receipts, [{ space: 'family', receipt: { status: 'applied' } }]);
    created.at(-1).listeners['llmx-scene-rejected']({ detail: { reason: 'out-of-bounds' } });
    assert.deepEqual(receipts.at(-1).receipt, { status: 'rejected', reason: 'out-of-bounds' });

    // Without the 3D element the caption is the picture, and the dock records that it was not drawn.
    globalThis.customElements = undefined;
    screen.add({ key: 'scene', kind: 'scene', title: '2 + 2 = 4', scene: { kind: 'add', a: 2, b: 2 } });
    await new Promise(resolve => setImmediate(resolve));
    assert.match(visual.children[1].children[0].text(), /2 \+ 2 = 4/);
    assert.deepEqual(receipts.at(-1), { space: 'family', receipt: { status: 'rejected', reason: 'no-face' } });
  } finally {
    document.createElement = originalCreate;
    delete globalThis.customElements;
  }
});

test('bold written by the model shows as emphasis, not asterisks', () => {
  const container = new Element('section');
  create(container, {}).add({ id: 'b1', kind: 'list', title: '', body: '1. **Optimisation du RAG** : re-ranking' });
  const body = container.children[1].children[0].children[1];
  assert.deepEqual(body.children.map(child => [child.tagName, child.textContent]), [['SPAN', '1. '], ['STRONG', 'Optimisation du RAG'], ['SPAN', ' : re-ranking']]);
  assert.doesNotMatch(container.text(), /\*\*/);
});

test('Famille shows external links as text unless the household turned them on', () => {
  const store = new Map();
  globalThis.localStorage = { getItem: key => store.get(key) ?? null };
  const linkOf = space => {
    const container = new Element('section');
    create(container, { space }).add({ id: 'b1', kind: 'link', title: 'Site', body: 'https://example.org/page' });
    return container.find(child => child.tagName === 'A');
  };
  try {
    assert.equal(linkOf('family'), null, 'text by default for children');
    assert.equal(linkOf('personal')?.href, 'https://example.org/page', 'the personal space keeps its links');
    store.set('household.space.family.links', 'clickable');
    assert.equal(linkOf('family')?.href, 'https://example.org/page');
  } finally {
    delete globalThis.localStorage;
  }
});

test('a page block frames the rebuilt screen address in the personal space only', () => {
  globalThis.AgentXScreenPages = require('../../../public/js/screen-pages');
  try {
    const container = new Element('section');
    const board = create(container, { space: 'personal' });
    assert.equal(board.add({ id: 'b1', kind: 'page', title: 'Pipeline', body: 'pipeline status=blocked' }), true);
    board.add({ id: 'b2', kind: 'page', title: 'Pipeline', body: 'pipeline task=812' });
    assert.equal(container.children[1].children.length, 1, 'one live frame per page');
    assert.equal(container.find(child => child.tagName === 'IFRAME').src, '/pipeline?view=screen&from=nestor&task=812');
    assert.equal(container.find(child => child.tagName === 'A').href, '/pipeline?from=nestor&task=812');
    assert.equal(board.add({ id: 'b3', kind: 'page', title: 'x', body: 'javascript:alert(1)' }), false);
    const family = new Element('section');
    assert.equal(create(family, { space: 'family' }).add({ id: 'b1', kind: 'page', title: 'Pipeline', body: 'pipeline' }), false);
  } finally {
    delete globalThis.AgentXScreenPages;
  }
});

test('service cards preserve the conversation with a user-opened link and keep blocked frames honest', () => {
  const pages = require('../../../public/js/screen-pages');
  globalThis.AgentXScreenPages = pages.createCatalog([
    { id: 'home-assistant', label: 'Home Assistant', href: 'http://home.test:8123', mode: 'link' },
    { id: 'service', label: 'Service', href: 'https://service.test/ui', mode: 'frame' }
  ]);
  const bus = new EventTarget(), opened = [];
  globalThis.dispatchEvent = bus.dispatchEvent.bind(bus);
  bus.addEventListener('nestor-guided-visit', event => opened.push(event.detail));
  try {
    const container = new Element('section'), board = create(container, { space: 'personal' });
    board.add({ kind: 'page', body: 'home-assistant' });
    assert.equal(container.find(el => el.tagName === 'IFRAME'), null);
    const link = container.find(el => el.tagName === 'A');
    assert.equal(link.href, 'http://home.test:8123/'); assert.equal(link.rel, 'noopener noreferrer');
    link.listeners.click(); assert.deepEqual(opened, [{ page: 'home-assistant', label: 'Home Assistant' }]);
    assert.deepEqual(board.context(), [{ page: 'home-assistant', status: 'external' }]);
    board.add({ kind: 'page', body: 'service' });
    const frame = container.find(el => el.tagName === 'IFRAME');
    assert.equal(frame.sandbox, 'allow-scripts allow-same-origin allow-forms allow-popups');
    Object.defineProperty(frame, 'contentDocument', { get: () => { throw new Error('Cross origin'); } });
    frame.listeners.load(); assert.match(container.text(), /reste vide/);
    frame.listeners.error(); assert.match(container.text(), /indisponible/);
    assert.deepEqual(board.context()[0], { page: 'service', status: 'external' });
    board.clear(); assert.equal(frame.src, 'about:blank');
    assert.deepEqual(board.context(), []);
  } finally { delete globalThis.AgentXScreenPages; }
});

test('Family renders the curated Math Lab numbers frame but not an owner-only page', () => {
  const pages = require('../../../public/js/screen-pages');
  globalThis.AgentXScreenPages = pages;
  const numbers = 'https://workshop.example/math-lab.html?level=numbers';
  pages.configure([{ id: 'math-lab', label: 'Math Lab', href: numbers, mode: 'frame' },
    { id: 'private-system', label: 'Private', href: 'https://admin.example', mode: 'frame' }]);
  try {
    const visual = new Element('section'), text = new Element('section');
    const screen = globalThis.DisplayBoard.createScreen({ visual, text }, { space: 'family' });
    assert.equal(screen.add({ kind: 'page', body: 'private-system' }), false);
    assert.equal(screen.add({ kind: 'page', body: 'math-lab url=https://wrong.example' }), true);
    const frame = visual.find(node => node.tagName === 'IFRAME');
    assert.equal(frame?.src, numbers);
    assert.equal(frame.referrerPolicy, 'no-referrer');
  } finally {
    pages.configure();
    delete globalThis.AgentXScreenPages;
  }
});

test('Family renders the task page at the requested day in its visual board', () => {
  const pages = require('../../../public/js/screen-pages');
  globalThis.AgentXScreenPages = pages;
  pages.configure([{ id: 'kids-tasks', label: 'Tâches des enfants', href: '/kid', mode: 'frame' }]);
  try {
    const visual = new Element('section'), text = new Element('section');
    const screen = globalThis.DisplayBoard.createScreen({ visual, text }, { space: 'family' });
    assert.equal(screen.add({ kind: 'page', body: 'kids-tasks day=tomorrow profileId=ignored' }), true);
    const frame = visual.find(node => node.tagName === 'IFRAME');
    assert.equal(frame?.src, '/kid?view=screen&from=nestor&day=tomorrow');
    assert.equal(text.hidden, true);
    assert.equal(screen.add({ kind: 'page', body: 'kids-tasks day=today' }), true);
    assert.equal(frame.src, 'about:blank');
    assert.equal(visual.find(node => node.tagName === 'IFRAME')?.src, '/kid?view=screen&from=nestor&day=today');
  } finally {
    pages.configure();
    delete globalThis.AgentXScreenPages;
  }
});

test('a plant card shows only a Core plant photo or illustration address, and only in Famille (#1707)', () => {
  const photo = '/api/family/plants/0123456789abcdef01234567/photos/abcdefabcdefabcdefabcdef';
  const drawn = '/api/family/plants/0123456789abcdef01234567/illustration';
  const card = url => ({ kind: 'image', source: 'family-plant', key: 'family-plant-card', title: 'Gérard', body: 'Pothos doré', status: 'found', image: { url, sourceLabel: 'Ma jungle' } });
  const image = (block, space = 'family') => {
    const visual = new Element('section'), text = new Element('section');
    globalThis.DisplayBoard.createScreen({ visual, text }, { space }).add(block);
    return visual.find(element => element.tagName === 'IMG');
  };
  assert.equal(image(card(photo)).src, photo);
  assert.equal(image(card(drawn)).src, drawn);
  for (const url of ['https://evil.test/plant.png', drawn + '?view=manage', '/api/family/plants/../secret', '/api/photos/frame/x/image']) assert.equal(image(card(url)), null, url);
  assert.equal(image(card(photo), 'personal'), null);
});
