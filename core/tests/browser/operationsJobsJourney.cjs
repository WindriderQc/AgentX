'use strict';
// Synthetic native supervisor behind the actual Core bridge/router and rendered UI.
// Never reads personal sessions or launches a workstation process.
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const {createRequire} = require('node:module');
const tree = path.resolve(__dirname, '../../..'), core = path.join(tree, 'core');
const report = process.env.OPERATIONS_REPORT_DIR;
if (!report || path.resolve(report).startsWith(tree + path.sep)) throw Error('Set OPERATIONS_REPORT_DIR outside Git');
fs.mkdirSync(report, {recursive: true});
const req = createRequire(core + '/package.json');
const express = req('express'), {chromium} = require('playwright');
const {createOperationsService} = req('./src/services/operationsJobsService');
const {mount} = req('./routes/operations-jobs');
const {createAutomationsService} = req('./src/services/automationsService');
const {buildOpenClawCronEvidence} = req('./integrations/runtime-bridges/openclaw/runtimeEvidence');
const {buildProductNavigation} = require(tree + '/shared/productNavigation');
const kinds = ['codex-usage', 'memory-review-submit', 'offhost-backup', 'archive-mirror', 'bundle-delivery'];
const names = ['Activité Codex', 'Collecte mémoire', 'Copies de secours', 'Archives', 'Paquets publiés'];
const ids = ['usage', 'memory', 'backups', 'archive', 'delivery'];
const startedAt = new Date(Date.now() - 60000).toISOString(), finishedAt = new Date(Date.now() - 45000).toISOString();
let nativeRevision = 1, offline = false, loseReply = false;
const effects = [], edits = [], runs = [];
const jobs = kinds.map((kind, index) => ({id: ids[index], name: names[index], description: ['Les compteurs de vos sessions, disponibles dans AgentX.', 'Les échanges locaux alimentent la revue quotidienne, avec leurs filtres conservés.', 'Une copie des sauvegardes terminées sur le disque de secours.', 'Un miroir vérifié des nouveaux snapshots d’archives.', 'Le nouveau paquet est livré dans le workspace local.'][index], kind, enabled: true,
  state: 'completed', hostLabel: 'Workstation', supervisorLabel: 'Operations server', schedule: index === 1 ? {type: 'daily', at: '03:15', timezone: 'America/Toronto'} : {type: 'interval', minutes: 15, timezone: 'America/Toronto'},
  gateType: index === 2 ? 'core-backup' : index === 3 ? 'snapshot' : index === 4 ? 'file' : null,
  source: {ready: true, sourceAt: finishedAt}, nextRunAt: new Date(Date.now() + 600000).toISOString(), lastSuccessAt: finishedAt,
  lastRun: {requestId: `12345678-1234-4234-8234-12345678900${index}`, jobId: ids[index], state: 'completed', trigger: 'scheduled', createdAt: startedAt, startedAt, finishedAt, exitCode: 0, metrics: {files: index + 2, verified: index > 1}}}));
runs.push(...jobs.map(job => job.lastRun));
function snapshot() {return {contract: 'agentx.operations/v1', available: true, revision: nativeRevision, observedAt: new Date().toISOString(),
  supervisor: {label: 'Operations server', lastTickAt: new Date().toISOString()}, jobs, history: [...runs].reverse(), historyTotal: runs.length,
  patchHosts: [{id: 'test-host', label: 'Hôte synthétique', maxAgeHours: 24, observation: {requestId: 'f2a71a1c-45b3-4150-8f93-8ced09efb819',
    state: 'completed', finishedAt, metrics: {indexUpdatedAtSeconds: Math.floor(Date.parse(finishedAt) / 1000), confirmedUpgrades: 2, pendingPackages: 3, heldPackages: 0, rebootMarker: true}}},
    {id: 'unobserved', label: 'Hôte sans relevé', maxAgeHours: 24}],
  inventory: {observedAt: new Date().toISOString(), unavailable: [], rows: [
    {name: 'Previous usage task', enabled: false, state: 'Disabled', category: 'migrated', assessment: 'server-managed', jobId: 'usage', hostLabel: 'Workstation', lastResult: 0, triggers: [{type: 'MSFT_TaskTimeTrigger', interval: 'PT15M'}]},
    {name: '<img src=x onerror=alert(1)>', enabled: true, state: 'Ready', category: 'provider', assessment: 'missing-executable', hostLabel: 'Workstation', lastResult: 2, triggers: [{type: 'MSFT_TaskLogonTrigger'}]}
  ]}, legacy: []};}
function parameter(command, name) {const match = command.match(new RegExp(`'--${name}' '([^']*)'`)); return match?.[1];}
async function runner(_host, command) {
  if (offline) throw Error('Synthetic native server unavailable');
  if (command.includes(' status')) return {stdout: JSON.stringify({status: 'success', data: snapshot()})};
  const id = parameter(command, 'job'), job = jobs.find(row => row.id === id);
  let data;
  if (command.includes(' patch')) {
    if (Number(parameter(command, 'revision')) !== nativeRevision) return {stdout: JSON.stringify({status: 'error', error: {code: 'REVISION_CONFLICT', message: 'Refresh', status: 409}})};
    const changes = JSON.parse(Buffer.from(parameter(command, 'changes'), 'base64').toString());
    Object.assign(job, changes); nativeRevision++; edits.push(changes); data = {jobId: id, revision: nativeRevision};
  } else if (command.includes(' run')) {
    const requestId = parameter(command, 'request');
    data = runs.find(row => row.requestId === requestId);
    if (!data) {
      data = {requestId, jobId: id, state: loseReply ? 'unknown' : 'completed', trigger: 'manual', createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), finishedAt: loseReply ? null : new Date().toISOString(), exitCode: loseReply ? null : 0, metrics: {files: 1, verified: true}};
      effects.push(requestId); runs.push(data); job.lastRun = data; job.state = data.state;
    }
    if (loseReply) {loseReply = false; throw Error('Synthetic answer lost after acceptance');}
  } else if (command.includes(' reconcile')) {
    const requestId = parameter(command, 'request'); data = runs.find(row => row.requestId === requestId);
    Object.assign(data, {state: 'completed', finishedAt: new Date().toISOString(), exitCode: 0});
    jobs.find(row => row.id === data.jobId).state = 'completed';
  } else throw Error('Unexpected native command');
  return {stdout: JSON.stringify({status: 'success', data})};
}
let server, browser;
(async () => {
  const app = express();
  app.set('view engine', 'ejs'); app.set('views', core + '/views'); app.locals.buildProductNavigation = buildProductNavigation;
  app.use('/vendor/fontawesome/6.4.0', express.static(core + '/node_modules/@fortawesome/fontawesome-free'));
  app.use(express.static(core + '/public'));
  const service = createOperationsService({env: {AGENTX_OPERATIONS_SSH_TARGET: 'operator@synthetic'}, runner, mirror: async () => {}});
  let cronOffline = false;
  const cronJobs = Array.from({length: 32}, (_, index) => ({id: `native-${index}`, name: index === 0 ? 'Native promotion' : `Automation ${String(index + 1).padStart(2, '0')}`, enabled: index < 15,
    agentId: index === 0 ? null : 'assistant', schedule: {kind: 'cron', expr: `${index % 60} ${index % 24} * * *`, tz: 'America/Toronto'},
    payload: {kind: index === 0 ? 'agentTurn' : 'command', message: index === 0 ? '__openclaw_memory_core_short_term_promotion_dream__' : '', argv: ['private-command']},
    state: {lastRunAtMs: Date.parse(startedAt), nextRunAtMs: Date.now() + 3600000, lastRunStatus: index === 2 ? 'error' : 'ok'}}));
  const automations = createAutomationsService({operations: service,
    readCron: async () => {if (cronOffline) throw Error('Native owner offline'); return buildOpenClawCronEvidence({jobs: cronJobs});},
    readBackup: () => ({enabled: true, anchor: 'cron', cron: '0 3 * * *', timezone: 'America/Toronto', lastStatus: 'success', lastStartedAt: startedAt}),
    readMirrors: async () => [...Array.from({length: 13}, (_, index) => ({sourceId: `oc-Retired job ${index}`, name: `Retired job ${index}`, metadata: {scheduler: 'openclaw', originalJobId: `retired-${index}`, mirrorState: 'absent-from-openclaw'}})),
      {sourceId: 'oc-Native promotion', name: 'Duplicate projection', metadata: {scheduler: 'openclaw', originalJobId: 'native-0', mirrorState: 'absent-from-openclaw'}}]});
  mount(app, {service, automations});
  app.get('/api/health', (_r, res) => res.json({status: 'ok'}));
  server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  app.locals.publicUrls = {core: base, benchmark: base + '/benchmark', rag: base + '/rag'};
  browser = await chromium.launch({headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined});
  const context = await browser.newContext({viewport: {width: 1440, height: 1000}, timezoneId: 'America/Toronto'});
  const page = await context.newPage(); const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base + '/operations-jobs');
  await page.waitForFunction(() => document.querySelector('#metricActive').textContent === '21');
  assert.equal(await page.locator('.oj-job').count(), 21);
  await page.screenshot({path: report + '/desktop.png', fullPage: true});
  assert.equal(new URL(page.url()).pathname, '/automations');
  assert.equal(await page.locator('.oj-job').count(), 21);
  await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({path: report + '/desktop.png', fullPage: true});
  assert.equal(await page.locator('.oj-job-expanded:visible').count(), 0);
  await page.locator('[data-job-expand=usage]').click(); assert.equal(await page.locator('.oj-job-expanded:visible').count(), 1);
  await page.locator('#densityDetailed').click(); assert.equal(await page.locator('.oj-job-expanded:visible').count(), 21);
  await page.locator('#densityCompact').click();
  await page.locator('#jobsFilter').selectOption('all');
  assert.equal(await page.locator('.oj-job').count(), 38);
  assert.equal(await page.locator('.oj-native-job a').count(), 33);
  assert.equal(await page.locator('#operationsJobs').innerText().then(text => text.includes('Duplicate projection')), false);
  await page.locator('#jobsFilter').selectOption('archived'); assert.equal(await page.locator('.oj-job').count(), 13);
  assert.equal(await page.locator('#operationsJobs [data-action]').count(), 0);
  await page.locator('#jobsFilter').selectOption('all');
  await page.locator('#jobsOwner').selectOption('openclaw'); assert.equal(await page.locator('.oj-job').count(), 32);
  await page.locator('#operationsSearch').fill('Native promotion'); assert.equal(await page.locator('.oj-job').count(), 1);
  assert((await page.locator('.oj-job').innerText()).toLocaleLowerCase().includes('fonction native'));
  await page.locator('#operationsSearch').fill(''); await page.locator('#jobsOwner').selectOption('all');
  assert.equal(await page.locator('#calendarTab').getAttribute('href'), '/automations?view=calendar');
  await page.locator('[data-action=toggle][data-job=usage]').click();
  await page.waitForFunction(() => document.querySelector('#metricActive').textContent === '20');
  assert.equal(effects.length, 0);
  await page.locator('[data-action=toggle][data-job=usage]').click();
  await page.waitForFunction(() => document.querySelector('#metricActive').textContent === '21');
  await page.locator('[data-action=settings][data-job=usage]').click();
  await page.locator('#operationsSettings [name=minutes]').selectOption('60');
  await page.locator('#operationsSettings button[type=submit]').click();
  await page.waitForFunction(() => !document.querySelector('#operationsSettings').open);
  assert.equal(jobs[0].schedule.minutes, 60); assert.equal(effects.length, 0);
  await page.locator('[data-action=settings][data-job=usage]').click();
  await page.locator('#operationsSettings [name=type]').selectOption('weekly');
  assert.equal(await page.locator('#settingsWeekday').isVisible(), true);
  await page.locator('#operationsSettings [name=weekday]').selectOption('6');
  await page.locator('#operationsSettings [name=at]').fill('04:00');
  await page.locator('#operationsSettings button[type=submit]').click();
  await page.waitForFunction(() => !document.querySelector('#operationsSettings').open);
  assert.deepEqual(jobs[0].schedule, {type: 'weekly', weekday: 6, at: '04:00', timezone: 'America/Toronto'});
  assert.equal(effects.length, 0);
  await page.locator('#patchCoveragePanel summary').click();
  assert.match(await page.locator('#patchCoverageCount').innerText(), /1 \/ 2/);
  assert.match(await page.locator('#patchCoverageRows').innerText(), /3 disponible/);
  await page.locator('#patchCoverageFilter').selectOption('unknown');
  assert.equal(await page.locator('#patchCoverageRows tr').count(), 1);
  assert.match(await page.locator('#patchCoverageRows').innerText(), /sans relevé/);
  await page.locator('#patchCoveragePanel summary').click();
  jobs[0].kind = 'apt-maintenance-plan';
  jobs[0].lastRun.metrics = {simulationOnly: true, pendingPackages: 13, selectedPackages: 0, excludedPackages: 13, indexesFresh: false};
  await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => document.querySelector('[data-job-id=usage]').textContent.toLocaleLowerCase().includes('aucun paquet installé'));
  assert((await page.locator('[data-job-id=usage]').innerText()).includes('hors périmètre'));
  await page.locator('[data-action=settings][data-job=usage]').click(); nativeRevision++;
  await page.locator('#operationsSettings button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#settingsError').textContent.includes('changé'));
  assert.equal(await page.locator('#operationsSettings').evaluate(el => el.open), true);
  await page.locator('#settingsCancel').click(); await page.locator('#operationsRefresh').click();
  await page.locator('[data-action=run][data-job=usage]').dblclick();
  await page.waitForFunction(() => document.querySelector('#operationsNotice').textContent.includes('Demande reçue'));
  assert.equal(effects.length, 1);
  loseReply = true;
  await page.locator('[data-action=run][data-job=memory]').click();
  await page.waitForFunction(() => document.querySelector('[data-action=run][data-job=memory]').disabled);
  assert.equal(effects.length, 2);
  await page.reload(); await page.locator('[data-action=reconcile][data-job=memory]').waitFor();
  assert.equal(await page.locator('[data-action=run][data-job=memory]').isDisabled(), true);
  assert.equal(effects.length, 2);
  await page.locator('[data-action=reconcile][data-job=memory]').click();
  await page.waitForFunction(() => !document.querySelector('[data-action=reconcile][data-job=memory]'));
  assert.equal(effects.length, 2);
  await page.locator('#historyTab').click(); assert.ok(await page.locator('#operationsHistory tr').count() >= 7);
  await page.locator('#inventoryTab').click(); assert.equal(await page.locator('#operationsInventory img').count(), 0);
  await page.locator('#inventoryFilter').selectOption('review'); assert.equal(await page.locator('#operationsInventory tr').count(), 1);
  await page.locator('#jobsTab').click();
  offline = true; await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => document.querySelector('#operationsConnection').textContent.includes('partielle'));
  assert.equal(await page.locator('[data-action=run]:enabled').count(), 0);
  offline = false; await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => document.querySelector('#operationsConnection').textContent.includes('À jour'));
  assert((await page.locator('#operationsNotice').innerText()).includes('reçu natif'));
  cronOffline = true; await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => document.querySelector('#automationSources').textContent.includes('Ancien relevé'));
  assert.equal(await page.locator('.oj-native-job a[target=_blank]').count(), 0);
  assert.equal(await page.locator('.oj-native-job').count(), 16);
  cronOffline = false; await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => !document.querySelector('#automationSources').textContent.includes('Ancien relevé'));
  await page.locator('#jobsFilter').selectOption('active');
  for (const [index, kind] of [[2, 'gmail-triage'], [3, 'memory-review-synthesis']]) {
    const job = jobs[index];
    job.kind = kind;
    job.gateType = null;
    job.lastRun.metrics = {verified: true};
    job.schedule = index === 2 ? {type: 'interval', minutes: 5, timezone: 'UTC'} : {type: 'daily', at: '03:30', timezone: 'UTC'};
  }
  await page.locator('#operationsRefresh').click();
  for (const id of ['backups', 'archive']) {
    const card = page.locator(`[data-job-id=${id}]`);
    await card.getByText('Exécution planifiée confirmée.', {exact: true}).waitFor({state: 'attached'});
    assert.equal(await card.locator('[data-action=run], [data-action=settings]').count(), 0);
    assert.equal(await card.locator('[data-action=toggle]').isEnabled(), true);
  }
  const triage = page.locator('[data-job-id=backups]');
  assert.match(await triage.textContent(), /Toutes les 5 minutes/);
  jobs[2].lastRun.metrics.verified = false;
  await page.locator('#operationsRefresh').click();
  await triage.getByText('Intervention requise').waitFor();
  jobs[2].lastRun.metrics.verified = true;
  jobs[3].kind = 'local-wrapper';
  jobs[3].schedule = {type: 'interval', minutes: 1, timezone: 'UTC'};
  await page.locator('#operationsRefresh').click();
  const local = page.locator('[data-job-id=archive]');
  await local.getByText('Chaque minute', {exact: true}).waitFor({state: 'attached'});
  assert.equal(await local.locator('[data-action=run], [data-action=settings]').count(), 0);
  const reportJob = jobs[4];
  Object.assign(reportJob, {kind: 'scheduled-report', gateType: null, legacyTask: 'native-31', schedule: {type: 'weekdays', at: '08:00', timezone: 'UTC'},
    lastScheduledRun: {...reportJob.lastRun, metrics: {verified: true, delivered: true}},
    lastRun: {...reportJob.lastRun, requestId: '72345678-1234-4234-8234-123456789012', trigger: 'manual',
      metrics: {verified: true, manualPreview: true}}});
  await page.locator('#operationsRefresh').click();
  const delivery = page.locator('[data-job-id=delivery]');
  await delivery.getByText('Aperçu', {exact: true}).waitFor();
  assert.equal(await delivery.locator('[data-action=settings]').count(), 0);
  assert.match(await delivery.textContent(), /Du lundi au vendredi à 08:00/);
  assert.match(await delivery.textContent(), /Envoi Telegram confirmé/);
  assert.match(await delivery.textContent(), /sans envoi Telegram/);
  const sentRun = reportJob.lastScheduledRun;
  reportJob.deliveryMuted = true;
  reportJob.lastScheduledRun = null;
  await page.locator('#operationsRefresh').click();
  await delivery.getByText('À valider', {exact: true}).waitFor();
  await delivery.getByText('Telegram en sourdine', {exact: true}).waitFor();
  assert.doesNotMatch(await delivery.textContent(), /Envoi Telegram confirmé/);
  reportJob.lastScheduledRun = {...sentRun, metrics: {verified: true, deliveryMuted: true, delivered: false}};
  await page.locator('#operationsRefresh').click();
  await delivery.getByText('Réussie', {exact: true}).waitFor();
  await delivery.locator('[data-job-expand]').click();
  await delivery.getByText('Rapport produit sans envoi Telegram.', {exact: true}).waitFor();
  assert.doesNotMatch(await delivery.textContent(), /Envoi Telegram confirmé/);
  cronJobs[31].enabled = true;
  await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => document.querySelector('[data-job-id=delivery]').textContent.includes('encore actif'));
  assert.equal(await delivery.locator('[data-action=toggle]').isEnabled(), true);
  await delivery.locator('[data-action=toggle]').click();
  await page.locator('#jobsFilter').selectOption('all');
  await page.waitForFunction(() => document.querySelector('[data-action=toggle][data-job=delivery]').textContent.includes('Reprendre'));
  assert.equal(await delivery.locator('[data-action=toggle]').isDisabled(), true);
  cronJobs[31].enabled = false;
  await page.locator('#operationsRefresh').click();
  await page.waitForFunction(() => !document.querySelector('[data-action=toggle][data-job=delivery]').disabled);
  await delivery.locator('[data-action=toggle]').click();
  await page.waitForFunction(() => document.querySelector('[data-action=toggle][data-job=delivery]').textContent.includes('Pause'));
  await page.locator('#jobsFilter').selectOption('active');
  await page.setViewportSize({width: 390, height: 844});
  await page.evaluate(() => scrollTo(0, 0)); await page.screenshot({path: report + '/mobile.png', fullPage: true});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.equal(await triage.locator('[data-action=run], [data-action=settings]').count(), 0);
  await page.locator('[data-action=settings][data-job=usage]').click();
  await page.screenshot({path: report + '/mobile-settings.png'});
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  assert.deepEqual(pageErrors, []);
  service.stopObserver();
  fs.writeFileSync(report + '/journey.json', JSON.stringify({passed: true, effects: effects.length, edits: edits.length,
    checks: ['native inventory deduplication', '32 native jobs and 13 archived mirrors', 'core builtin is not labelled an agent call', 'partial owner outage retains evidence', 'pause/resume does not execute', 'cadence is revision-fenced', 'double-click executes once', 'lost reply retains identity', 'refresh does not redispatch', 'native reconciliation resolves original request', 'inventory escapes names', 'offline disables controls', 'desktop/mobile without overflow'], pageErrors}, null, 2));
  console.log('Operations browser journey passed: desktop/mobile, native controls and lost-response recovery.');
})().catch(error => {console.error(error); process.exitCode = 1;}).finally(async () => {if (browser) await browser.close(); if (server) await new Promise(resolve => server.close(resolve));});
