'use strict';
jest.mock('../../src/services/images/imageService', () => ({}));
jest.mock('../../src/services/images/workshopPresentation', () => ({}));
const fs = require('node:fs');
const path = require('node:path');
const { mount } = require('../../routes/local-images');
const root = path.join(__dirname, '..', '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');

test('the guide is a page of the workshop and loads its own assets', () => {
  const pages = {}; mount({ use: jest.fn(), get: (route, handler) => { pages[route] = handler; } });
  const render = jest.fn(); pages['/images/guide']({}, { render });
  expect(render).toHaveBeenCalledWith('layouts/main', expect.objectContaining({ pageView: '../pages/images-guide', activePage: 'images' }));
  const options = render.mock.calls[0][1];
  expect(options.headCss).toContain('/css/local-images-guide.css'); expect(options.footerJs).toContain('/js/local-images-guide.js');
  expect(fs.existsSync(path.join(root, 'views/pages/images-guide.ejs'))).toBe(true);
});
test('the workshop links to the guide and the guide links back', () => {
  expect(read('views/pages/images.ejs')).toContain('href="/images/guide"');
  expect(read('views/pages/images-guide.ejs')).toContain('href="/images"');
});
test('host, card and recipes come from the live configuration, never from the page source', () => {
  const view = read('views/pages/images-guide.ejs'), script = read('public/js/local-images-guide.js');
  expect(script).toContain('display.eligible(view, recipe.id)');
  expect(view).not.toMatch(/<svg|on a single PC/);
  for (const id of ['guide-map-title', 'guide-recipes', 'guide-recipes-status']) expect(view).toContain(`id="${id}"`);
  expect(script).toContain("fetch('/api/images/workshop')");
  expect(view).not.toMatch(/host-a|host-b|Brutal|RTX|\d+\.\d+\.\d+\.\d+|safetensors|qwen|klein/i);
});
test('the guide quotes the messages the service and the workshop really show', () => {
  const view = read('views/pages/images-guide.ejs'), client = read('public/js/local-images.js');
  expect(read('src/services/images/gpuReservation.js')).toContain('GPU busy');
  expect(read('src/services/images/imageService.js')).toContain('The image PC is unavailable or the required model is missing');
  for (const text of ['Uncertain state', 'archiving must be resumed']) { expect(client).toContain(text); expect(view).toContain(text); }
  for (const stage of ['Queue', 'Preparation', 'Computation', 'Archiving', 'Restoration']) { expect(read('views/pages/images.ejs')).toContain(`<li>${stage}</li>`); expect(view).toContain(stage); }
});

test.each([
  ['fr', 'en', true], ['en', 'fr', false], [undefined, 'fr', true], ['invalid', 'en', false]
])('the guide prefers the explicit language %s over browser language %s', (lang, preferred, french) => {
  const pages = {};
  mount({ use: jest.fn(), get: (route, handler) => { pages[route] = handler; } });
  const render = jest.fn();
  pages['/images/guide']({ query: { lang }, acceptsLanguages: () => preferred }, { render });
  const options = render.mock.calls[0][1];
  expect(options.guideFrench).toBe(french);
  const html = require('ejs').render(read('views/pages/images-guide.ejs'), options);
  expect(html).toContain(french ? 'File d’attente' : 'Queue');
  expect(html).toContain(french ? '/images/guide?lang=en' : '/images/guide?lang=fr');
});
