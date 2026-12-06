'use strict';
// Chromium uses the product Playground and Prompts editor; API reads and writes
// stay on the disposable fixture. No live model or service is contacted.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { screenPolicy } = require('../../surfaces/household/screen-services');
const { screenDestinations } = require('../../../shared/screenDestinations');
const core = path.resolve(__dirname, '../..');
const source = fs.readFileSync(path.join(core, 'src/app.js'), 'utf8');

async function main() {
  const app = express(), writes = [], familyWrites = [];
  const family = { surface: 'family', revision: 0, overrides: {}, defaults: { fixtureTool: true },
    catalog: [{ key: 'fixtureTool', group: 'tools', groupTitle: 'Family tools', title: 'Fixture tool', description: 'Synthetic family tool', cost: '' }] };
  app.set('views', path.join(core, 'views')).set('view engine', 'ejs');
  Object.assign(app.locals, require('../../../shared/productNavigation'), require('../../src/ui/playgroundConfiguration'), {
    agentxProfile: 'full', trustedRuntimeNavItems: [{ id: 'fixture-runtime', label: 'Native runtime', icon: 'fa-cubes', href: '/api/fixture/launch' }]
  });
  app.use((_req, res, next) => { res.set('X-Frame-Options', 'DENY'); next(); });
  app.use(screenPolicy({ entries: screenDestinations(app.locals) }));
  app.use(express.static(path.join(core, 'public')));
  app.use(express.json());
  vm.runInNewContext(source.match(/app.get\('\/playground',[\s\S]*?\n\}\);/)[0], {
    app, isDemoProfile: () => false, agentxProfile: 'full', PLAYGROUND_VOICE_SCRIPTS: ''
  });
  vm.runInNewContext(source.match(/app.get\('\/prompts',[\s\S]*?\n\}\);/)[0], { app });
  vm.runInNewContext(source.match(/app.get\('\/nerve-center',[\s\S]*?\n\}\);/)[0], { app });
  app.get('/api/nerve-center/config-status', (_req, res) => res.json({ data: { services: [{ service: 'core', variables: [
    { name: 'HOUSEHOLD_FAMILY_TOOLS', category: 'Household', state: 'custom', value: 'fixture_read', forwarded: true },
    { name: 'ANOTHER_SETTING', category: 'Household', state: 'off', forwarded: true }
  ] }] } }));
  const host = { id: 'fixture', name: 'Fixture', url: 'http://127.0.0.1:11434', available: true, models: ['fixture'] };
  app.get('/api/ollama-hosts', (_req, res) => res.json({ data: { hosts: [host] } }));
  app.get('/api/models/all', (_req, res) => res.json([{ name: 'fixture', available: true }]));
  app.get('/api/prompts', (_req, res) => res.json({ status: 'success', data: {} }));
  app.post('/api/prompts', (req, res) => { writes.push(req.body); res.json({ status: 'success', data: { version: 1 } }); });
  app.get('/api/voice-personas/preferences', (req, res) => { assert.equal(req.query.space, 'family'); res.json({ ok: true, data: family }); });
  app.put('/api/voice-personas/preferences', (req, res) => {
    assert.equal(req.query.space, 'family');
    assert.equal(req.body.revision, family.revision);
    family.overrides = req.body.values; family.revision++;
    familyWrites.push(req.body.values);
    res.json({ ok: true, data: family });
  });
  app.get('/api/fixture/launch', (_req, res) => res.send('Native runtime fixture'));
  app.use('/api', (_req, res) => res.json({ data: [] }));
  const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.AGENTX_CHROMIUM_PATH || undefined, args: ['--no-sandbox'] });
    for (const width of [390, 1240]) {
      const context = await browser.newContext({ viewport: { width, height: 800 } });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.goto(origin + '/playground');
      const draft = 'Draft ' + width;
      await page.locator('#messageInput').fill(draft);
      await page.getByRole('button', { name: 'Configuration AgentX' }).click();
      await page.locator('[aria-controls="playgroundServiceSettings"]').click();
      const search = page.locator('#playgroundSettingsSearch');
      await search.fill('unmatched-fixture');
      assert.equal(await page.locator('#playgroundSettingsEmpty').isVisible(), true);
      await search.fill('outils famille');
      await page.locator('#playgroundFamilyTools').click();
      const toolsDialog = page.getByRole('dialog', { name: 'Outils de la conversation Famille' });
      const enabled = toolsDialog.locator('details[open] input[name="fixtureTool"]');
      await enabled.waitFor();
      const wasEnabled = await enabled.isChecked();
      await enabled.setChecked(!wasEnabled);
      const updated = page.waitForResponse(response => response.request().method() === 'PUT' && response.url().endsWith('/preferences?space=family'));
      await toolsDialog.getByRole('button', { name: 'Save settings' }).click();
      await updated;
      assert.deepEqual(familyWrites.at(-1), { fixtureTool: !wasEnabled });
      await toolsDialog.getByRole('button', { name: 'Close', exact: true }).click();
      await page.locator('a[href*="?setting=HOUSEHOLD_FAMILY_TOOLS"]').click();
      const inventory = page.frameLocator('#playgroundServiceFrame iframe');
      await inventory.locator('#nc-config-rows').getByText('fixture_read').waitFor();
      assert.equal(await inventory.locator('#nc-config-rows').getByText('ANOTHER_SETTING').count(), 0);
      await page.locator('#playgroundServiceBack').click();
      await search.fill('prompts');
      assert.equal(await page.locator('iframe').count(), 0);
      await page.locator('[data-settings-destination="prompts"]').click();
      const editor = page.frameLocator('#playgroundServiceFrame iframe');
      await editor.locator('#createPromptBtn').click();
      await editor.locator('#promptNameInput').fill('fixture_' + width);
      await editor.locator('#systemPromptInput').fill('Answer briefly.');
      const write = page.waitForResponse(response => response.url() === origin + '/api/prompts' && response.request().method() === 'POST');
      await editor.locator('#promptEditorSaveBtn').click();
      assert.equal((await write).ok(), true);
      assert.deepEqual(writes.at(-1), { name: 'fixture_' + width, description: '', systemPrompt: 'Answer briefly.', isActive: false, trafficWeight: 100 });
      await page.locator('#playgroundServiceBack').click();
      assert.equal(await page.locator('iframe').count(), 0);
      await search.fill('native runtime');
      const openTab = context.waitForEvent('page');
      await page.locator('[data-settings-destination="fixture-runtime"]').click();
      const native = await openTab;
      await native.waitForURL(origin + '/api/fixture/launch');
      assert.equal(await native.evaluate(() => window.opener === null), true);
      await native.close();
      await page.locator('#configDrawerClose').click();
      assert.equal(await page.locator('#messageInput').inputValue(), draft);
      await context.close();
    }
    assert.equal(writes.length, 2);
    console.log('Passed: two widths, directory search, scoped Family tools save, embedded native save, runtime tab and preserved chat draft.');
  } finally {
    await browser?.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
