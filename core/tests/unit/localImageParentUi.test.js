'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const source = fs.readFileSync(path.join(__dirname, '../../public/js/local-images.js'), 'utf8');
const starterSource = fs.readFileSync(path.join(__dirname, '../../public/js/image-starters.js'), 'utf8');
const constraintsSource = fs.readFileSync(path.join(__dirname, '../../public/js/image-brief-constraints.js'), 'utf8');
const constraintsUiSource = fs.readFileSync(path.join(__dirname, '../../public/js/image-brief-constraints-ui.js'), 'utf8');
const starterData = JSON.parse(fs.readFileSync(path.join(__dirname, '../../public/data/image-starters.json'), 'utf8'));
const parentId = '11111111-1111-4111-8111-111111111111';
const childId = '22222222-2222-4222-8222-222222222222';
const checksum = 'a'.repeat(64);
const archived = id => ({ id, state: 'completed', runtimeRestored: true, profile: 'quality', label: 'Fixture',
  createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
  artifact: { sha256: checksum, width: 1024, height: 1024, url: `/api/images/operations/${id}/image` } });

class Element {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.listeners = {}; this.dataset = {}; this.value = ''; this.files = []; }
  get options() { return this.children; }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  addEventListener(name, handler) { (this.listeners[name] ||= []).push(handler); }
  dispatchEvent(event) { return Promise.all((this.listeners[event.type] || []).map(handler => handler(event))); }
  querySelectorAll(tag) { return this.children.flatMap(child => [
    ...(child.tagName === tag ? [child] : []), ...child.querySelectorAll(tag) ]); }
  focus() {}
}
const settle = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const tabStorage = () => {
  const data = new Map();
  return { data, getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
};
async function studio({ creation = false, failFirst = false, sessionStorage = tabStorage(), lookup, refused = false, lineage, requested = parentId, availableRecipe, historicalRecipe, execution, exportFailure, exportPending, starterFailure = false,
  constraintsEnabled = false, draftConstraints, expert, expertEnabled = false } = {}) {
  const elements = new Map();
  const get = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  const size = new Element('option'); size.value = '1024,1024'; size.textContent = 'Square';
  get('image-size').append(size); get('image-size').value = size.value;
  get('image-prompt').value = 'Edit the chosen scene'; get('image-seed').value = '';
  const post = [], canvas = jest.fn(), imageDecode = jest.fn();
  get('image-form').reset = () => { get('image-prompt').value = ''; get('image-seed').value = ''; get('image-references').files = []; };
  const detail = id => ({ id, recipe: { id: 'quality', label: 'Fixture', steps: 4, ...(historicalRecipe && { declaredIdentity: historicalRecipe }) }, ...(execution && { execution }),
    request: { prompt: 'Edit the chosen scene', seed: 42, width: 1024, height: 1024 }, ...(lineage && { lineage }) });
  const fetch = jest.fn(async (url, options) => {
    let data;
    if (url === '/data/image-starters.json') return { ok: !starterFailure, json: async () => starterData };
    if (options.method === 'POST') {
      post.push(JSON.parse(options.body));
      if (failFirst && post.length === 1) throw new Error('Fixture connection interrupted');
      if (refused && post.length === 1) return { ok: false, status: 400, json: async () => ({
        ok: false, code: 'LOCAL_IMAGE_ERROR', beforeAcceptance: true, message: 'Fixture rejected' }) };
      data = { operation: archived(childId) };
    } else if (url === '/api/images/studio-action') {
      if (lookup) return lookup(options);
      data = { operationId: childId };
    } else if (url.endsWith('/export')) {
      if (exportPending) await exportPending;
      if (exportFailure) return { ok: false, json: async () => ({ message: exportFailure }) };
      return { ok: true, json: async () => ({ schemaVersion: 1, parts: [{ name: 'graph.json' }, { name: 'reference-0-source.jpg' }, { name: 'output.png' }] }) };
    } else if (url.endsWith('/status')) data = { configured: true, defaultProfile: 'quality', profiles: [{ id: 'quality', label: 'Fixture', maxPixels: 4194304 }] };
    else if (url.endsWith('/workshop')) data = { profiles: [{ id: 'quality', family: 'qwen21', label: 'Fixture', steps: 4, maxPixels: 4194304, ...(availableRecipe && { declaredIdentity: availableRecipe }) }], worker: null };
    else if (url.endsWith('/draft')) data = { draft: { profile: 'quality', prompt: 'Edit the chosen scene', width: 1024, height: 1024, seed: 42,
      ...(draftConstraints && { constraints: draftConstraints, visualPrompt: 'Edit the chosen scene' }) } };
    else if (url.endsWith('/details')) data = { details: detail(requested) };
    else if (url.endsWith('/operations')) data = { operations: [archived(parentId)] };
    else data = { operation: { ...archived(url.endsWith(childId) ? childId : requested), ...(expert && { expert }) } };
    if (creation && data.profiles) {
      data.creationProfile = 'creator';
      data.profiles[0].sizes = [{ width: 2048, height: 2048, ratio: '1:1' }];
      data.profiles.push({ id: 'creator', label: 'New', maxPixels: 1048576, creationOnly: true, qualifiedSizes: [{ width: 1024, height: 1024 }] });
      data.workers = [{ label: 'Editor', profiles: ['quality'] }, { label: 'Creator', profiles: ['creator'] }];
    }
    return { ok: true, json: async () => ({ ok: true, ...data }) };
  });
  const context = vm.createContext({ document: { getElementById: get, createElement: tag => {
    const el = new Element(tag);
    if (tag === 'canvas') { canvas(); el.getContext = () => ({ drawImage() {} }); el.toDataURL = () => 'data:image/jpeg;base64,bWFudWFs'; }
    return el;
  } }, fetch, Intl, Date, URLSearchParams, location: { search: `?operation=${requested}` },
  localStorage: { setItem() {} }, sessionStorage, crypto: webcrypto, TextEncoder, atob,
  URL: { createObjectURL: () => 'blob:fixture', revokeObjectURL() {} },
  Image: class { constructor() { this.width = 2; this.height = 2; } async decode() { imageDecode(); } },
  Event: class { constructor(type) { this.type = type; } }, queueMicrotask, setTimeout: jest.fn(), clearTimeout: jest.fn() });
  let expertController;
  if (expertEnabled) context.AgentXImageExpert = { mount: options => { expertController = options; return { refresh() {} }; } };
  vm.runInContext(constraintsSource, context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/js/image-text-policy.js'), 'utf8'), context);
  if (constraintsEnabled) vm.runInContext(constraintsUiSource, context);
  vm.runInContext(starterSource, context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/js/image-reference-selection.js'), 'utf8'), context);
  for (const script of ['image-workshop-display.js', 'image-pending.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../../public/js', script), 'utf8'), context);
  }
  vm.runInContext(source, context);
  await settle();
  const fire = async (id, type = 'click') => { await get(id).dispatchEvent({ type, preventDefault() {} }); await settle(); };
  return { get, fire, post, canvas, imageDecode, fetch, expertController, sessionStorage };
}

test('the chosen archive sends its exact parent identity without converting the browser preview', async () => {
  const ui = await studio(); await ui.fire('image-use-reference'); await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(1);
  expect(ui.post[0]).toMatchObject({ parent: { operationId: parentId, sha256: checksum }, references: [] });
  expect(ui.canvas).not.toHaveBeenCalled(); expect(ui.imageDecode).not.toHaveBeenCalled();
});

test('choosing a starter is read-only and applying it preserves the parent and rendering settings', async () => {
  const ui = await studio(); await ui.fire('image-use-reference');
  ui.get('image-seed').value = '73';
  const original = ui.get('image-prompt').value;
  ui.get('image-starter').value = 'precise-edit'; await ui.fire('image-starter', 'change');
  expect(ui.get('image-prompt').value).toBe(original); expect(ui.post).toHaveLength(0);
  expect(ui.get('image-starter-references').textContent).toContain('Currently: 1');
  expect(ui.get('image-starter-recipe').textContent).toContain('Fixture');
  expect(ui.get('image-starter-replace').textContent).toContain('replaces the current brief');
  await ui.fire('image-starter-apply');
  expect(ui.get('image-prompt').value).toContain('[modification précise et emplacement]');
  expect(ui.get('image-seed').value).toBe('73'); expect(ui.post).toHaveLength(0);
  await ui.fire('image-form', 'submit');
  expect(ui.post[0]).toMatchObject({ profile: 'quality', width: 1024, height: 1024, seed: 73,
    parent: { operationId: parentId, sha256: checksum } });
});
test('starter reference guidance counts the chosen parent plus a separate upload', async () => {
  const ui = await studio(); await ui.fire('image-use-reference');
  ui.get('image-references').files = [{ type: 'image/png', name: 'scene.png' }];
  await ui.fire('image-references', 'change');
  ui.get('image-starter').value = 'two-image-composition'; await ui.fire('image-starter', 'change');
  expect(ui.get('image-starter-references').textContent).toContain('2 references. Currently: 2');
  expect(ui.post).toHaveLength(0);
});
test('a pending generation locks starter application and a missing catalogue leaves manual briefs usable', async () => {
  const ui = await studio(); ui.get('image-starter').value = 'illustration';
  await ui.fire('image-starter', 'change');
  // Holding the POST tests the same admission lock used by other studio controls.
  let release; const pending = new Promise(resolve => { release = resolve; });
  ui.fetch.mockImplementationOnce(async () => { await pending; return { ok: false, json: async () => ({ message: 'Fixture interruption' }) }; });
  const submitted = ui.fire('image-form', 'submit'); await settle();
  expect(ui.get('image-starter-apply').disabled).toBe(true);
  const prompt = ui.get('image-prompt').value; await ui.fire('image-starter-apply');
  expect(ui.get('image-prompt').value).toBe(prompt); release(); await submitted;
  const offline = await studio({ starterFailure: true });
  expect(offline.get('image-starter-status').textContent).toContain('write your brief directly');
  await offline.fire('image-form', 'submit'); expect(offline.post).toHaveLength(1);
});
function expectRecovered(ui) {
  expect(ui.post).toHaveLength(1);
  expect(ui.fetch).toHaveBeenCalledWith('/api/images/studio-action', {
    method: 'GET', cache: 'no-store', headers: { 'X-Image-Action-Key': ui.post[0].actionKey }
  });
  expect(ui.fetch).toHaveBeenCalledWith('/api/images/operations/' + childId, { method: 'GET' });
  expect(ui.get('image-status').textContent).toContain('Image ready');
  expect(ui.sessionStorage.data.size).toBe(0);
}
test('an interrupted POST recovers by its exact action identity and preserves the chosen parent', async () => {
  const ui = await studio({ failFirst: true }); await ui.fire('image-use-reference');
  await ui.fire('image-form', 'submit');
  expectRecovered(ui);
  expect(ui.post[0].parent).toEqual({ operationId: parentId, sha256: checksum });
});
test('one manually uploaded working copy accompanies the chosen parent separately', async () => {
  const ui = await studio(); await ui.fire('image-use-reference');
  ui.get('image-references').files = [{ type: 'image/png', name: 'fixture.png' }];
  await ui.fire('image-form', 'submit');
  expect(ui.post[0]).toMatchObject({ parent: { operationId: parentId, sha256: checksum }, references: ['bWFudWFs'] });
  expect(ui.canvas).toHaveBeenCalledTimes(1); expect(ui.imageDecode).toHaveBeenCalledTimes(1);
});
test('two uploaded files with a chosen parent refuse before POST', async () => {
  const ui = await studio(); await ui.fire('image-use-reference');
  ui.get('image-references').files = [{ type: 'image/png' }, { type: 'image/png' }];
  await ui.fire('image-form', 'submit'); expect(ui.post).toHaveLength(0);
  expect(ui.get('image-status').textContent).toContain('Two references');
});
test('starting a new brief clears the archived parent', async () => {
  const ui = await studio(); await ui.fire('image-use-reference'); await ui.fire('image-new');
  ui.get('image-prompt').value = 'A new scene'; await ui.fire('image-form', 'submit');
  expect(ui.post[0].parent).toBeUndefined(); expect(ui.post[0].references).toEqual([]);
});
test.each([undefined, { version: 1, items: [{ id: 'title', kind: 'exact-text', text: 'ÉCOSYSTÈME & atelier' }] }])(
  'restoring an archived brief retains Hermes provenance after the constraints controller changes its value (%j)', async draftConstraints => {
    const expert = { sessionId: '33333333-3333-4333-8333-333333333333', turnId: '44444444-4444-4444-8444-444444444444' };
    const ui = await studio({ constraintsEnabled: true, draftConstraints, expert });
    expect(ui.get('image-prompt').value).toBe('Edit the chosen scene');
    await ui.fire('image-form', 'submit');
    expect(ui.post).toHaveLength(1);
    expect(ui.post[0].expert).toEqual(expert);
    expect(ui.post[0].constraints).toEqual(draftConstraints);
    expect(ui.post[0].prompt).toBe('Edit the chosen scene');
  });
test('editing a brief refreshes its protected budget and rejects overflow before decoding references or posting', async () => {
  const draftConstraints = { version: 1, items: [{ id: 'title', kind: 'exact-text', text: 'Fixture title' }] };
  const ui = await studio({ constraintsEnabled: true, draftConstraints });
  expect(ui.get('image-create').disabled).toBe(false);
  ui.get('image-prompt').value = 'x'.repeat(8000);
  await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(true);
  expect(ui.get('image-constraints-counter').dataset.invalid).toBe('true');
  expect(ui.get('image-constraints-counter').textContent).toContain('exceed 8,000');
  ui.get('image-references').files = [{ type: 'image/png', name: 'fixture.png' }];
  await ui.fire('image-form', 'submit');
  expect(ui.get('image-status').textContent).toContain('exceed 8,000');
  expect(ui.post).toHaveLength(0);
  expect(ui.imageDecode).not.toHaveBeenCalled(); expect(ui.canvas).not.toHaveBeenCalled();
  ui.get('image-prompt').value = 'A shorter visual brief';
  await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(false);
  expect(ui.get('image-constraints-counter').dataset.invalid).toBe('false');
});
test('a full long brief blocks generation but keeps a valid Hermes planning context and counter visible', async () => {
  const draftConstraints = { version: 1, items: [{ id: 'title', kind: 'exact-text', text: 'Fixture title' }] };
  const ui = await studio({ constraintsEnabled: true, draftConstraints, expertEnabled: true });
  const prompt = 'Detailed scene '.repeat(710) + ' END OF COMPLETE BRIEF';
  ui.get('image-prompt').value = prompt; await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(true);
  expect(ui.expertController.getContext()).toMatchObject({ prompt, constraintsInvalid: false, constraints: draftConstraints });
  expect(ui.get('image-brief-counter').textContent).toContain('Refine my brief');
  expect(ui.get('image-prompt').value).toBe(prompt);
  ui.get('image-prompt').value = 'x'.repeat(32001); await ui.fire('image-form', 'input');
  expect(ui.expertController.getContext().constraintsInvalid).toBe(true);
  expect(ui.get('image-brief-counter').textContent).toContain('32,000');
});
test('applying a condensed Hermes proposal refreshes rendering controls and preserves provenance, parent and seed', async () => {
  const ui = await studio({ constraintsEnabled: true, expertEnabled: true });
  await ui.fire('image-use-reference'); ui.get('image-seed').value = '73';
  ui.get('image-prompt').value = 'x'.repeat(9958); await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(true);
  const expert = { sessionId: '33333333-3333-4333-8333-333333333333', turnId: '44444444-4444-4444-8444-444444444444' };
  ui.expertController.apply('A condensed complete scene', expert); await settle();
  expect(ui.get('image-create').disabled).toBe(false);
  expect(ui.get('image-brief-counter').dataset.invalid).toBe('false');
  await ui.fire('image-form', 'submit');
  expect(ui.post[0]).toMatchObject({ prompt: 'A condensed complete scene', expert, seed: 73, parent: { operationId: parentId, sha256: checksum } });
});
test('applying a starter refreshes a previously oversized brief without an extra input event', async () => {
  const ui = await studio({ constraintsEnabled: true });
  ui.get('image-prompt').value = 'x'.repeat(9958); await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(true);
  ui.get('image-starter').value = 'illustration'; await ui.fire('image-starter', 'change'); await ui.fire('image-starter-apply');
  expect(ui.get('image-create').disabled).toBe(false);
  expect(ui.get('image-brief-counter').dataset.invalid).toBe('false');
});
test('direct generation submission refuses a raw over-budget brief before decoding references even if trimming would fit', async () => {
  const ui = await studio({ constraintsEnabled: true });
  const prompt = ' '.repeat(32000) + 'A'; ui.get('image-prompt').value = prompt;
  ui.get('image-references').files = [{ type: 'image/png', name: 'fixture.png' }];
  await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(0); expect(ui.imageDecode).not.toHaveBeenCalled();
  expect(ui.get('image-prompt').value).toBe(prompt);
  expect(ui.get('image-status').textContent).toContain('32,000');
});
test('the raw render budget blocks an 8010-unit padded brief even though the canonical description fits', async () => {
  const ui = await studio({ constraintsEnabled: true, expertEnabled: true });
  const prompt = ' '.repeat(20) + 'x'.repeat(7990);
  ui.get('image-prompt').value = prompt; await ui.fire('image-form', 'input');
  expect(ui.get('image-create').disabled).toBe(true);
  expect(ui.expertController.getContext().constraintsInvalid).toBe(false);
  expect(ui.get('image-brief-counter').dataset.invalid).toBe('true');
  expect(ui.get('image-brief-counter').textContent).toContain('entered text');
  ui.get('image-references').files = [{ type: 'image/png', name: 'fixture.png' }];
  await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(0); expect(ui.imageDecode).not.toHaveBeenCalled();
  expect(ui.get('image-prompt').value).toBe(prompt);
  expect(ui.get('image-status').textContent).toContain('entered brief exceeds 8,000');
});
test('historical child details show the recorded parent link and archive preview', async () => {
  const ui = await studio({ requested: childId, lineage: { version: 1, parent: { operationId: parentId, sha256: checksum, width: 512, height: 512 } } });
  await settle();
  const details = ui.get('image-saved-recipe');
  expect(details.querySelectorAll('a').map(node => node.href)).toContain(`/images?operation=${parentId}`);
  expect(details.querySelectorAll('img').map(node => node.src)).toContain(`/api/images/operations/${parentId}/image`);
  expect(ui.post).toHaveLength(0);
});
test('manual-only lineage renders details without an invented parent link', async () => {
  const ui = await studio({ requested: childId, lineage: { version: 1, references: [{ sourceSha256: checksum, workerSha256: checksum }] } });
  await settle();
  expect(ui.get('image-result-details').hidden).toBe(false);
  expect(ui.get('image-saved-recipe').querySelectorAll('a')).toHaveLength(0);
  expect(ui.get('image-saved-recipe').querySelectorAll('img')).toHaveLength(0);
  expect(ui.post).toHaveLength(0);
});

test('a declared recipe uses the available pair and recovers the original receipt after an interruption', async () => {
  const ui = await studio({ availableRecipe: { id: 'current-recipe', version: '2' }, failFirst: true });
  await ui.fire('image-form', 'submit');
  expectRecovered(ui);
  expect(ui.post[0]).toMatchObject({ recipeId: 'current-recipe', recipeVersion: '2' });
});
test('profiles without a declared recipe preserve legacy request fields', async () => {
  const ui = await studio(); await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(1);
  expect(ui.post[0].recipeId).toBeUndefined(); expect(ui.post[0].recipeVersion).toBeUndefined();
});
test('historical recipe facts retain their saved pair and prepared graph digest', async () => {
  const ui = await studio({ availableRecipe: { id: 'current-recipe', version: '2' },
    historicalRecipe: { id: 'saved-recipe', version: '1' }, execution: { graphSha256: checksum } });
  await settle();
  const values = ui.get('image-saved-recipe').querySelectorAll('dd').map(el => el.textContent);
  expect(values).toContain('saved-recipe'); expect(values).toContain('1'); expect(values).toContain(checksum);
  expect(values).not.toContain('current-recipe'); expect(values).not.toContain('2');
  expect(ui.post).toHaveLength(0);
});
test('old details do not invent historical recipe or graph facts from the current profile', async () => {
  const ui = await studio({ availableRecipe: { id: 'current-recipe', version: '2' } }); await settle();
  const labels = ui.get('image-saved-recipe').querySelectorAll('dt').map(el => el.textContent);
  expect(labels).not.toContain('Recorded recipe'); expect(labels).not.toContain('Recorded version');
  expect(labels).not.toContain('Prepared graph (SHA-256)'); expect(ui.post).toHaveLength(0);
});

test('an archive export requires a manual click and downloads historical pieces without a POST', async () => {
  const ui = await studio();
  expect(ui.fetch.mock.calls.some(([url]) => url.endsWith('/export'))).toBe(false);
  expect(ui.get('image-export').hidden).toBe(false);
  await ui.fire('image-export-prepare');
  const links = ui.get('image-export-links').querySelectorAll('a');
  expect(links.map(link => link.download)).toEqual(['image-recipe.json', 'graph.json', 'reference-0-source.jpg', 'output.png']);
  expect(links.map(link => link.href)).toContain(`/api/images/operations/${parentId}/export/parts/graph.json`);
  expect(ui.post).toHaveLength(0); expect(ui.canvas).not.toHaveBeenCalled();
});
test('a refused export leaves no fabricated download links', async () => {
  const ui = await studio({ exportFailure: 'Historical references unavailable' });
  await ui.fire('image-export-prepare');
  expect(ui.get('image-export-status').textContent).toBe('Historical references unavailable');
  expect(ui.get('image-export-links').querySelectorAll('a')).toHaveLength(0);
  expect(ui.get('image-export-prepare').disabled).toBe(false); expect(ui.post).toHaveLength(0);
});
test('leaving an image while its export is pending discards stale download links', async () => {
  let release; const exportPending = new Promise(resolve => { release = resolve; });
  const ui = await studio({ exportPending });
  await ui.fire('image-export-prepare'); await ui.fire('image-new'); release(); await settle();
  expect(ui.get('image-export').hidden).toBe(true);
  expect(ui.get('image-export-links').querySelectorAll('a')).toHaveLength(0);
  expect(ui.post).toHaveLength(0);
});

const pendingButtons = ui => ui.get('image-pending').querySelectorAll('button');
const missingReceipt = () => ({ ok: false, status: 404, json: async () => ({ ok: false, code: 'LOCAL_IMAGE_ERROR' }) });
async function clickPending(ui, label) {
  const button = pendingButtons(ui).find(el => el.textContent === label);
  expect(button.disabled).toBe(false);
  await button.dispatchEvent({ type: 'click' }); await settle();
}

test('a lost connection survives a reload with only the original key and draft digest, including for uploads', async () => {
  const ui = await studio({ failFirst: true, lookup: () => { throw new Error('Offline'); } });
  ui.get('image-references').files = [{ type: 'image/png', name: 'private.png' }];
  await ui.fire('image-form', 'submit'); await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(1);
  expect(ui.post[0].references).toEqual(['bWFudWFs']);
  const { actionKey } = ui.post[0];
  expect([...ui.sessionStorage.data.values()].map(JSON.parse)).toEqual([[
    { actionKey, fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), aside: false }
  ]]);
  expect(ui.get('image-create').disabled).toBe(true);
  expect(pendingButtons(ui).map(el => el.textContent)).toEqual(['Check again']);
  const resumed = await studio({ sessionStorage: ui.sessionStorage });
  expect(resumed.post).toHaveLength(0);
  expect(resumed.fetch).toHaveBeenCalledWith('/api/images/studio-action', expect.objectContaining({
    method: 'GET', headers: { 'X-Image-Action-Key': actionKey }
  }));
  expect(resumed.fetch).toHaveBeenCalledWith('/api/images/operations/' + childId, { method: 'GET' });
  expect(resumed.fetch).not.toHaveBeenCalledWith('/api/images/operations/' + parentId + '/draft', expect.anything());
  expect(resumed.sessionStorage.data.size).toBe(0);
  expect(resumed.get('image-pending').hidden).toBe(true);
});

test('a lost creation keeps its automatic format after reload and the same brief cannot dispatch again', async () => {
  const options = { creation: true, requested: '', lookup: missingReceipt };
  const first = await studio({ ...options, failFirst: true });
  await first.fire('image-form', 'submit');
  expect(first.post).toHaveLength(1);
  expect(first.post[0]).toMatchObject({ profile: 'creator', width: 1024, height: 1024 });
  const resumed = await studio({ ...options, sessionStorage: first.sessionStorage });
  await clickPending(resumed, 'Work on a different image');
  await resumed.fire('image-form', 'submit');
  expect(resumed.post).toHaveLength(0);
  expect(resumed.get('image-profile').value).toBe('creator');
  expect(resumed.get('image-size').value).toBe('1024,1024');
  expect(pendingButtons(resumed).map(el => el.textContent)).toContain('Check again');
});

test('an absent receipt can be set aside, but even after reload the same brief cannot post a replacement', async () => {
  const ui = await studio({ failFirst: true, lookup: missingReceipt });
  await ui.fire('image-form', 'submit');
  await clickPending(ui, 'Work on a different image');
  expect(ui.get('image-create').disabled).toBe(false);
  const resumed = await studio({ sessionStorage: ui.sessionStorage, lookup: missingReceipt });
  await resumed.fire('image-form', 'submit');
  expect(resumed.post).toHaveLength(0);
  expect(resumed.fetch).toHaveBeenCalledWith('/api/images/studio-action', expect.objectContaining({
    headers: { 'X-Image-Action-Key': ui.post[0].actionKey }
  }));
  await clickPending(resumed, 'Work on a different image');
  resumed.get('image-prompt').value = 'A different image';
  await resumed.fire('image-form', 'submit');
  expect(resumed.post).toHaveLength(1);
  expect(resumed.post[0].prompt).toBe('A different image');
  expect(resumed.sessionStorage.data.size).toBe(1);
  const later = await studio({ sessionStorage: resumed.sessionStorage });
  await clickPending(later, 'Check earlier request 1');
  expect(later.post).toHaveLength(0);
  expect(later.sessionStorage.data.size).toBe(0);
});

test('only a Workshop no-receipt response lets the user set the request aside', async () => {
  const lookup = jest.fn().mockResolvedValueOnce({ ok: false, status: 404, json: async () => ({}) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, operationId: 'not-a-uuid' }) })
    .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true, operationId: '33333333-3333-4333-8333-333333333333' }) })
    .mockResolvedValueOnce(missingReceipt());
  const ui = await studio({ failFirst: true, lookup });
  await ui.fire('image-form', 'submit');
  for (let i = 0; i < 3; i++) {
    expect(pendingButtons(ui).map(el => el.textContent)).toEqual(['Check again']);
    expect(ui.get('image-create').disabled).toBe(true);
    await clickPending(ui, 'Check again');
  }
  expect(pendingButtons(ui).map(el => el.textContent)).toContain('Work on a different image');
  expect(ui.post).toHaveLength(1);
});

test('a declared pre-acceptance refusal clears the marker and allows correcting the draft', async () => {
  const ui = await studio({ refused: true });
  await ui.fire('image-form', 'submit');
  expect(ui.sessionStorage.data.size).toBe(0);
  expect(ui.get('image-status').textContent).toContain('Fixture rejected');
  expect(ui.get('image-create').disabled).toBe(false);
  expect(ui.fetch.mock.calls.some(([url]) => url.endsWith('/studio-action'))).toBe(false);
  await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(2);
  expect(ui.post[1].actionKey).not.toBe(ui.post[0].actionKey);
  expect(ui.get('image-status').textContent).toContain('Image ready');
});

test('blocked storage prevents submission and preserves the library', async () => {
  const ui = await studio({ sessionStorage: { getItem() { throw new Error('Denied'); } } });
  await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(0);
  expect(ui.get('image-pending').hidden).toBe(false);
  expect(ui.get('image-create').disabled).toBe(true);
  expect(ui.get('image-gallery').querySelectorAll('button').every(el => !el.disabled)).toBe(true);
});

test('a new brief follows the qualified creation default, size and references', async () => {
  const ui = await studio({ creation: true, requested: '' });
  const profile = ui.get('image-profile'), size = ui.get('image-size'), files = ui.get('image-references');
  expect(profile.value).toBe('creator');
  expect(ui.get('image-host').textContent).toBe('Creator');
  size.value = '2048,2048'; await ui.fire('image-size', 'change');
  expect(profile.value).toBe('quality');
  size.value = '1024,1024'; await ui.fire('image-size', 'change');
  expect(profile.value).toBe('creator');
  files.files = [{ type: 'image/png', name: 'fixture.png' }]; await ui.fire('image-references', 'change');
  expect(profile.value).toBe('quality');
  expect(ui.get('image-host').textContent).toBe('Editor');
  expect(size.value).toBe('1024,1024');
  files.files = []; await ui.fire('image-references', 'change');
  await ui.fire('image-form', 'submit');
  expect(ui.post[0]).toMatchObject({ profile: 'creator', width: 1024, height: 1024 });
});

test('drafts and explicit recipes stay pinned and a text-only recipe rejects an edit before POST', async () => {
  const ui = await studio({ creation: true });
  expect(ui.get('image-profile').value).toBe('quality');
  await ui.fire('image-use-reference');
  ui.get('image-profile').value = 'creator'; await ui.fire('image-profile', 'change');
  expect(ui.get('image-size').options.map(o => o.value)).toEqual(['1024,1024']);
  expect(ui.get('image-create').disabled).toBe(true);
  await ui.fire('image-form', 'submit');
  expect(ui.post).toHaveLength(0);
  await ui.fire('image-new');
  expect(ui.get('image-profile').value).toBe('creator');
  ui.get('image-profile').value = 'quality'; await ui.fire('image-profile', 'change');
  expect(ui.get('image-profile').value).toBe('quality');
  expect(ui.get('image-size').value).toBe('2048,2048');
});
