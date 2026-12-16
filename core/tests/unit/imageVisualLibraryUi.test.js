'use strict';

const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash, randomUUID } = require('node:crypto');
const { File } = require('node:buffer');
const { PNG } = require('pngjs');
const engine = require('../../public/js/image-text-project');
const code = fs.readFileSync(path.resolve(__dirname, '../../public/js/image-visual-library.js'), 'utf8');
const template = fs.readFileSync(path.resolve(__dirname, '../../views/pages/image-visual-library.ejs'), 'utf8');
const familyCode = fs.readFileSync(path.resolve(__dirname, '../../public/js/image-visual-sharing.js'), 'utf8');
const familyTemplate = fs.readFileSync(path.resolve(__dirname, '../../views/pages/image-visual-sharing.ejs'), 'utf8');
const png = PNG.sync.write({ width: 2, height: 1, data: Buffer.from([10, 20, 30, 80, 0, 0, 0, 0]) });
const sha256 = createHash('sha256').update(png).digest('hex');
const visual = { id: randomUUID(), version: 1, sha256, mime: 'image/png', name: 'East', aliases: ['Club'], category: 'logo',
  width: 2, height: 1, archived: false };
const op = { id: randomUUID(), state: 'completed', runtimeRestored: true, artifact: { sha256, width: 2, height: 1,
  url: 'https://untrusted.invalid/' } };
const base = '/api/images/visuals', imagePath = base + '/' + visual.id + '/versions/1/image';
const dataUrl = 'data:image/png;base64,' + png.toString('base64');
const json = (data, status = 200) => ({ ok: status < 400, status, json: async () => ({ ok: status < 400, ...data }) });
const listing = (...items) => json({ items, total: items.length });
const imageReply = (bytes = png) => ({ ok: true, headers: { get: () => null }, blob: async () => new Blob([bytes], { type: visual.mime }) });
const idle = () => new Promise(resolve => setImmediate(resolve));

function element() {
  const events = {}, children = [];
  return {
    value: '', files: [], textContent: '', children, dataset: {}, checked: false, open: false,
    addEventListener: (name, fn) => { events[name] = fn; },
    removeEventListener: name => { delete events[name]; },
    trigger: (name, event) => events[name]?.(event),
    append: (...nodes) => children.push(...nodes),
    replaceChildren: (...nodes) => children.splice(0, children.length, ...nodes),
    setAttribute: (k, v) => { events[k] = v; }, removeAttribute: jest.fn(), focus: jest.fn(), scrollIntoView: jest.fn()
  };
}

function browser(withFamily = false) {
  let operation = null;
  const elements = new Map([...template.matchAll(/id="image-visual-([a-z-]+)"/g)].map(match => [match[1], element()]));
  const field = name => elements.get(name);
  if (withFamily) {
    for (const [, key] of familyTemplate.matchAll(/id="image-family-([a-z-]+)"/g)) {
      elements.set('family-' + key, element());
    }
    for (const id of ['family-old', 'family-new']) {
      Object.assign(field(id), { decode: jest.fn(async () => {}), naturalWidth: visual.width, naturalHeight: visual.height });
    }
  }
  const document = { getElementById: id => field(id.replace(/^image-(?:visual-)?/, '')), createElement: element };
  const window = Object.assign(element(), { confirm: jest.fn(() => true), ImageTextProject: engine, setTimeout, clearTimeout, crypto: { randomUUID } });
  const editor = { hasProject: jest.fn(() => true), projectKey: jest.fn(() => 1), useVisual: jest.fn(async () => true) };
  const fetch = jest.fn(async () => listing(visual));
  vm.runInNewContext((withFamily ? familyCode : '') + code, { window, document, AbortController, URLSearchParams, File, Uint8Array });
  const controller = window.ImageVisualLibrary.init({ editor, fetchImpl: fetch, getContext: () => ({ operation }) });
  const click = name => field(name).trigger('click');
  return { window, field, fetch, editor, controller, click, select: () => field('list').children[0].trigger('click'),
    setOperation: value => { operation = value; controller.refresh(); },
    async open() { controller.open(); field('library').trigger('toggle'); await idle(); },
    async file(file = new File([png], 'Flag.png', { type: visual.mime })) {
      field('file').files = [file];
      await field('file').trigger('change');
    } };
}

test('the private list stays dormant until opened and only requests thumbnails when browsing', async () => {
  const b = browser();
  b.setOperation(op);
  expect(b.fetch).not.toHaveBeenCalled();
  await b.open();
  expect(b.fetch).toHaveBeenCalledTimes(1);
  expect(b.fetch.mock.calls[0][0]).toBe(base + '?q=&archived=0&offset=0&limit=8');
  const card = b.field('list').children[0];
  expect(card.children[0].src).toBe(imagePath.replace(/image$/, 'thumbnail'));
  expect(card.children[0].loading).toBe('lazy');
  b.select();
  expect(b.field('preview').src).toMatch(/\/thumbnail$/);
  expect(b.fetch).toHaveBeenCalledTimes(1);
  b.controller.destroy();
  expect(b.field('list').children).toHaveLength(0);
});

test('import preserves the original PNG and retries an uncertain write with the same UUID and body', async () => {
  const b = browser(); await b.open(); await b.file();
  expect(b.field('name').value).toBe('Flag');
  b.field('category').value = 'logo';
  b.field('aliases').value = ' club , East ';
  b.fetch.mockRejectedValueOnce(new Error('lost reply'));
  await b.click('save');
  const original = b.fetch.mock.calls[1];
  expect(original[0]).toBe(base);
  expect(JSON.parse(original[1].body)).toEqual({ requestId: expect.any(String), name: 'Flag', aliases: ['club', 'East'], category: 'logo', dataUrl });
  expect(b.field('draft').disabled).toBe(true);
  expect(b.field('retry').hidden).toBe(false);
  const preventDefault = jest.fn();
  b.window.trigger('beforeunload', { preventDefault });
  expect(preventDefault).toHaveBeenCalled();
  b.fetch.mockResolvedValueOnce(json({ item: { ...visual, name: 'Flag' } }, 201));
  await b.click('retry');
  expect(b.fetch.mock.calls[2]).toEqual(original);
  expect(b.field('draft').hidden).toBe(true);
  expect(b.field('status').textContent).toContain('Saved Flag');
});

test('invalid imports and concurrent edits preserve the name and pending replacement', async () => {
  const b = browser(); await b.open(); b.select(); b.click('replace');
  b.field('name').value = 'New name';
  await b.file(new File(['invalid'], 'not.png', { type: visual.mime }));
  expect(b.field('error').hidden).toBe(false);
  expect(b.field('name').value).toBe('New name');
  await b.file();
  b.fetch.mockResolvedValueOnce(json({ code: 'VISUAL_CONFLICT', message: 'Changed by another session.' }, 409));
  await b.click('save');
  expect(b.fetch.mock.calls[1][0]).toBe(base + '/' + visual.id + '/versions');
  expect(JSON.parse(b.fetch.mock.calls[1][1].body)).toMatchObject({ expectedVersion: 1, name: 'New name', dataUrl });
  expect(b.field('error').textContent).toContain('another session');
  expect(b.field('draft').disabled).toBe(false);
  expect(b.field('draft').hidden).toBe(false);
  expect(b.field('preview').src).toBe(dataUrl);
});

test('an exact duplicate offers its archived record and only drops the draft after confirmation', async () => {
  const b = browser(); await b.open(); await b.file();
  const existing = { ...visual, archived: true, version: 3 };
  b.fetch.mockResolvedValueOnce(json({ code: 'VISUAL_DUPLICATE', existing }, 409));
  await b.click('save');
  expect(b.field('error').textContent).toMatch(/archived.*East/);
  expect(b.field('existing').hidden).toBe(false);
  b.window.confirm.mockReturnValueOnce(false);
  await b.click('existing');
  expect(b.field('draft').hidden).toBe(false);
  expect(b.field('name').value).toBe('Flag');
  b.fetch.mockResolvedValueOnce(listing(existing));
  await b.click('existing');
  expect(b.field('archived').checked).toBe(true);
  expect(b.field('search').value).toBe(existing.name);
  expect(b.field('draft').hidden).toBe(true);
  expect(b.field('archive').textContent).toBe('Restore');
  expect(b.field('existing').hidden).toBe(true);
  expect(b.fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
});

test('a duplicate of a previous version does not imply the current file is identical', async () => {
  const b = browser(); await b.open(); await b.file();
  const existing = { ...visual, sha256: 'a'.repeat(64), version: 3 };
  b.fetch.mockResolvedValueOnce(json({ code: 'VISUAL_DUPLICATE', existing }, 409));
  await b.click('save');
  expect(b.field('error').textContent).toMatch(/previous version.*different image/);
  expect(b.field('existing').hidden).toBe(false);
  expect(b.editor.useVisual).not.toHaveBeenCalled();
});

test('archive and restore bind to one selected revision and require confirmation', async () => {
  const b = browser(); await b.open(); b.select();
  b.window.confirm.mockReturnValueOnce(false);
  await b.click('archive');
  expect(b.fetch).toHaveBeenCalledTimes(1);
  const archived = { ...visual, archived: true, version: 2 };
  b.fetch.mockResolvedValueOnce(json({ item: archived })).mockResolvedValueOnce(listing());
  await b.click('archive'); await idle();
  expect(JSON.parse(b.fetch.mock.calls[1][1].body)).toMatchObject({ archived: true, expectedVersion: 1 });
  b.fetch.mockResolvedValueOnce(listing(archived));
  b.field('archived').checked = true;
  await b.field('archived').trigger('change'); b.select();
  expect(b.field('layer').hidden).toBe(true);
  b.fetch.mockResolvedValueOnce(json({ item: { ...visual, version: 3 } }));
  await b.click('archive');
  expect(JSON.parse(b.fetch.mock.calls[4][1].body)).toMatchObject({ archived: false, expectedVersion: 2 });
});

test('keeping a finished render verifies the canonical selection and never imports a changed or forged image', async () => {
  const b = browser(); await b.open();
  b.setOperation({ ...op, runtimeRestored: false }); await b.click('result');
  expect(b.fetch).toHaveBeenCalledTimes(1);
  b.setOperation(op);
  b.fetch.mockResolvedValueOnce(imageReply());
  const pending = b.click('result');
  b.setOperation({ ...op, id: randomUUID() }); await pending;
  expect(b.field('draft').hidden).toBe(true);
  expect(b.fetch.mock.calls[1][0]).toBe('/api/images/operations/' + op.id + '/image');
  b.setOperation({ ...op, artifact: { ...op.artifact, sha256: 'b'.repeat(64) } });
  b.fetch.mockResolvedValueOnce(imageReply()); await b.click('result');
  expect(b.field('draft').hidden).toBe(true);
  b.setOperation(op); b.fetch.mockResolvedValueOnce(imageReply()); await b.click('result');
  expect(b.field('draft').hidden).toBe(false);
  expect(b.field('preview').src).toBe(dataUrl);
});

test('only verified original bytes reach the editor, and an in-flight request cannot cross projects', async () => {
  const b = browser(); await b.open(); b.select();
  b.fetch.mockResolvedValueOnce(imageReply(Buffer.from('other'))); await b.click('background');
  expect(b.editor.useVisual).not.toHaveBeenCalled();
  b.fetch.mockResolvedValueOnce(imageReply());
  const pending = b.click('layer'); b.editor.projectKey.mockReturnValue(2); await pending;
  expect(b.editor.useVisual).not.toHaveBeenCalled();
  b.fetch.mockResolvedValueOnce(imageReply()); await b.click('layer');
  expect(b.fetch.mock.calls[3][0]).toBe(imagePath);
  const [file, options] = b.editor.useVisual.mock.calls[0];
  expect(Buffer.from(await file.arrayBuffer())).toEqual(png);
  expect(options).toEqual({ name: 'East', as: 'layer' });
  b.editor.hasProject.mockReturnValue(false);
  await b.click('layer');
  expect(b.field('error').textContent).toMatch(/background first/);
  b.fetch.mockResolvedValueOnce(imageReply()); await b.click('background');
  expect(b.editor.useVisual.mock.calls[1][1]).toMatchObject({ as: 'background' });
});

const familyPath = base + '/' + visual.id + '/family';
const shared = { id: randomUUID(), version: 1, sourceVersion: 1, active: true,
  name: 'Badge', aliases: ['Home team'], uses: ['sticker'], width: 2, height: 1 };

async function inspectCopy(share = null, item = visual) {
  const b = browser(true);
  b.fetch.mockResolvedValueOnce(listing(item)).mockResolvedValueOnce(json({ share }));
  await b.open();
  expect(b.field('family-panel').hidden).toBe(true);
  expect(b.fetch).toHaveBeenCalledTimes(1);
  b.select(); await idle();
  expect(b.fetch.mock.calls[1][0]).toBe(familyPath);
  return b;
}

test('Family sharing starts blank and requires a named use, the exact preview and explicit confirmation', async () => {
  const b = await inspectCopy();
  expect(b.field('family-status').textContent).toBe('Private');
  b.click('family-edit');
  expect(b.field('family-name').value).toBe('');
  expect(b.field('family-aliases').value).toBe('');
  expect(b.field('family-sticker').checked).toBe(false);
  expect(b.field('family-background').checked).toBe(false);
  await b.click('family-preview');
  expect(b.field('family-error').textContent).toMatch(/name/);
  b.field('family-name').value = 'Badge';
  b.field('family-aliases').value = ' Home team ';
  await b.click('family-preview');
  expect(b.field('family-error').textContent).toMatch(/use/);
  b.field('family-sticker').checked = true;
  let decoded;
  b.field('family-new').decode.mockImplementationOnce(() => new Promise(done => { decoded = done; }));
  const preview = b.click('family-preview');
  expect(b.field('family-new').src).toBe(familyPath + '/preview/1');
  expect(b.field('family-confirm').disabled).toBe(true);
  b.click('family-confirm');
  expect(b.fetch).toHaveBeenCalledTimes(2);
  decoded(); await preview;
  expect(b.field('family-example').textContent).toContain('Add Badge as a sticker');
  expect(b.field('family-confirm').disabled).toBe(false);
  b.click('family-light');
  expect(b.field('family-comparison').dataset.mat).toBe('light');
  b.click('family-cancel');
  expect(b.fetch).toHaveBeenCalledTimes(2);
  expect(b.field('family-confirm').hidden).toBe(true);
});

test('lost Family response locks the selection, retries exactly and reads the current status after replay', async () => {
  const b = await inspectCopy();
  b.click('family-edit');
  b.field('family-name').value = shared.name;
  b.field('family-aliases').value = ' Home team ';
  b.field('family-sticker').checked = true;
  await b.click('family-preview');
  b.fetch.mockRejectedValueOnce(new Error('Lost reply'));
  await b.click('family-confirm');
  const request = b.fetch.mock.calls[2];
  expect(request[0]).toBe(familyPath);
  expect(JSON.parse(request[1].body)).toEqual({ requestId: expect.any(String), expectedVersion: 0, name: shared.name,
    sourceVersion: 1, aliases: shared.aliases, uses: ['sticker'] });
  expect(b.field('archive').disabled).toBe(true);
  expect(b.field('family-cancel').hidden).toBe(true);
  expect(b.field('family-retry').hidden).toBe(false);
  const preventDefault = jest.fn();
  b.window.trigger('beforeunload', { preventDefault });
  expect(preventDefault).toHaveBeenCalled();
  b.select(); b.click('family-cancel');
  b.field('family-name').value = 'Changed';
  b.fetch.mockResolvedValueOnce(json({ share: shared }))
    .mockResolvedValueOnce(json({ share: { ...shared, active: false, version: 2 } }));
  await b.click('family-retry');
  expect(b.fetch.mock.calls[3]).toEqual(request);
  expect(b.fetch.mock.calls[4][0]).toBe(familyPath);
  expect(b.field('family-status').textContent).toMatch(/withdrawn/);
  expect(b.field('archive').disabled).toBe(false);
  b.click('family-edit');
  expect(b.field('family-name').value).toBe('');
});

test('updates compare the exact copies, keep public labels separate and reject stale changes', async () => {
  const b = await inspectCopy(shared, { ...visual, version: 3 });
  expect(b.field('family-status').textContent).toContain('Shared · v1');
  expect(b.field('family-details').textContent).toMatch(/earlier/);
  b.click('family-edit');
  expect(b.field('family-name').value).toBe('Badge');
  expect(b.field('family-aliases').value).toBe('Home team');
  b.field('family-background').checked = true;
  b.field('family-old').decode.mockRejectedValueOnce(new Error());
  await b.click('family-preview');
  expect(b.field('family-confirm').disabled).toBe(true);
  expect(b.field('family-error').textContent).toMatch(/Preview/);
  b.click('family-back');
  await b.click('family-preview');
  expect(b.field('family-old').src).toBe(familyPath + '/current/1');
  expect(b.field('family-new').src).toBe(familyPath + '/preview/3');
  expect(b.field('family-new-info').textContent).toContain('Sticker + Background');
  b.fetch.mockResolvedValueOnce(json({ code: 'VISUAL_CONFLICT' }, 409));
  await b.click('family-confirm');
  expect(JSON.parse(b.fetch.mock.calls[2][1].body)).toMatchObject({ expectedVersion: 1, sourceVersion: 3,
    name: shared.name, aliases: shared.aliases, uses: ['sticker', 'background'] });
  expect(b.field('family-panel').hidden).toBe(true);
  expect(b.field('error').textContent).toContain('Select it again');
  expect(b.fetch.mock.calls.filter(([, init]) => init.method === 'POST')).toHaveLength(1);
});

test('an archived private visual can still withdraw the independent copy after confirmation', async () => {
  const b = await inspectCopy(shared, { ...visual, version: 2, archived: true });
  expect(b.field('family-edit').hidden).toBe(true);
  expect(b.field('family-withdraw').hidden).toBe(false);
  b.click('family-withdraw');
  expect(b.field('family-warning').hidden).toBe(false);
  b.click('family-cancel');
  expect(b.fetch).toHaveBeenCalledTimes(2);
  b.click('family-withdraw');
  const share = { ...shared, active: false, version: 2 };
  b.fetch.mockResolvedValueOnce(json({ share })).mockResolvedValueOnce(json({ share }));
  await b.click('family-confirm');
  expect(JSON.parse(b.fetch.mock.calls[2][1].body)).toEqual({ requestId: expect.any(String), expectedVersion: 1, withdraw: true });
  expect(b.field('family-status').textContent).toContain('withdrawn');
  expect(b.field('family-withdraw').hidden).toBe(true);
});

test('a late Family check cannot expose controls on a different selection or imply private access on failure', async () => {
  const b = browser(true);
  let stale;
  b.fetch.mockResolvedValueOnce(listing(visual, { ...visual, id: randomUUID(), name: 'West' }))
    .mockImplementationOnce(() => new Promise(done => { stale = done; }))
    .mockRejectedValueOnce(new Error('offline'));
  await b.open(); b.select();
  b.field('list').children[1].trigger('click');
  stale(json({ share: shared })); await idle();
  expect(b.field('family-status').textContent).toBe('Unavailable');
  expect(b.field('family-actions').hidden).toBe(true);
  b.fetch.mockResolvedValueOnce(json({ share: null }));
  await b.click('family-retry');
  expect(b.field('family-status').textContent).toBe('Private');
  expect(b.field('heading').textContent).toBe('West');
});
