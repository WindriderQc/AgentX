'use strict';

// Real personal conversation page, with loopback-only Core and no device access.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const { generatedPersonas, snapshot } = require('../../surfaces/household/persona-catalog');

const core = path.resolve(__dirname, '../..');
const publicDir = path.join(core, 'surfaces/household/public');
const personas = generatedPersonas().map(row => snapshot({ ...row, _id: 'fixture', version: 1 }));
const sessionsPath = '/api/voice-personas/private/sessions';
const html = fs.readFileSync(path.join(publicDir, 'index.html'), 'utf8')
  .replace('<!-- product-navigation -->', '<span id="runtimePill"></span>')
  .replace(/  <script src="\/assets\/household\/app.js[^\n]+/, '')
  .replace('</body>', `<script>document.addEventListener('DOMContentLoaded', async () => {
    window.AvatarDock = undefined;
    window.audioAttempts = 0;
    navigator.permissions.query = async () => ({ state: 'granted' });
    navigator.mediaDevices.getUserMedia = NestorConversation.openAudio = async () => {
      window.audioAttempts++;
      throw Error('Microphone unexpectedly requested');
    };
    const visit = performance.getEntriesByType('navigation')[0].type;
    const api = async (url, options = {}) => {
      const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', 'X-Fixture-Visit': visit, ...options.headers } });
      const body = await response.json();
      if (!response.ok) throw Error(body.message || 'Fixture request failed');
      return body.data;
    };
    await mountConversation({ app: document.getElementById('app'), api, esc: value => String(value ?? ''), autoStart: visit === 'reload' });
    window.fixtureReady = true;
  });</script></body>`);

async function fixture(t, { holdFirstTurn = false } = {}) {
  const app = express();
  const sessions = new Map(), posts = [], lookups = [], histories = [], errors = [];
  app.use(express.json());
  app.use('/assets/household', express.static(publicDir));
  app.use('/js', express.static(path.join(core, 'public/js')));
  app.use('/css', express.static(path.join(core, 'public/css')));
  app.get('/api/voix/player.js', (_req, res) => res.type('js').send(''));
  app.get('/dad', (_req, res) => res.type('html').send(html));
  app.get('/api/voice-personas/catalog', (_req, res) => res.json({ data: { personas,
    runtime: { defaultBackend: 'hermes', hermesConfigured: true, openclawConfigured: false } } }));
  app.get('/api/voice-personas/private/agents', (_req, res) => res.json({ data: { agents: [] } }));
  app.get('/api/photos/frame/status', (_req, res) => res.json({ data: { enabled: false } }));
  app.get(sessionsPath + '/recent', (_req, res) => res.json({ data: { sessions: [] } }));
  app.post(sessionsPath, (req, res) => {
    const session = { ...req.body, sessionId: randomUUID(), persona: personas.find(row => row.id === req.body.personaId),
      status: 'active', turnCount: 0 };
    sessions.set(session.sessionId, session);
    res.status(201).json({ data: { session } });
  });
  app.get(sessionsPath + '/:id/work', (_req, res) => res.json({ data: { items: [], cursor: 0, hasMore: false } }));
  app.post(sessionsPath + '/:id/turns/text', (req, res) => {
    const session = sessions.get(req.params.id);
    const turn = { sessionId: session.sessionId, clientTurnId: req.body.turnId, traceId: randomUUID(),
      inputText: req.body.text, replyText: 'Réponse numéro ' + (posts.length + 1), outcome: 'completed',
      interrupted: false, textRetention: 'full', createdAt: new Date().toISOString() };
    posts.push(turn);
    if (holdFirstTurn && posts.length === 1) {
      app.emit('turn-received'); // Keep the response pending until Chromium navigates away.
      return;
    }
    session.turnCount++;
    res.type('application/x-ndjson').end(JSON.stringify({ type: 'done', data: { session, traceId: turn.traceId,
      reply: { text: turn.replyText }, routing: { backend: session.backend } } }) + '\n');
  });
  app.get(sessionsPath + '/:id/history', (req, res) => {
    const session = sessions.get(req.params.id);
    const turns = posts.filter(turn => turn.sessionId === req.params.id);
    if (req.query.turnId !== undefined) {
      const turn = turns.find(row => row.clientTurnId === req.query.turnId);
      if (!turn) return res.status(404).json({ message: 'Unknown turn' });
      // Chromium may abort the stream before pagehide. The old document can
      // still ask for the receipt, independently of the new document's clicks.
      if (holdFirstTurn && req.get('X-Fixture-Visit') === 'navigate') return res.status(202).json({ data: { turn: null } });
      lookups.push([req.params.id, req.query.turnId]);
      if (lookups.length === 1) return res.status(202).json({ data: { turn: null } });
      session.turnCount = turns.length;
      return res.json({ data: { turn } });
    }
    histories.push(req.params.id);
    if (!session) return res.status(404).json({ message: 'Unknown session' });
    res.json({ data: { session, turns: turns.slice(0, session.turnCount), policy: { maximumDisplayedTurns: 500 } } });
  });
  app.use('/api', (req, res) => {
    if (req.path.endsWith('/recap/latest')) return res.json({ data: null });
    res.json({ data: { destinations: [], sessions: [], works: [], notes: [], blocks: [], active: 'primary', phrases: [], revision: 0 } });
  });

  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.AGENTX_BROWSER_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
  page.setDefaultTimeout(6000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  page.on('pageerror', error => errors.push(error.message));
  const ready = () => page.waitForFunction(() => window.fixtureReady);
  const send = async text => {
    await page.locator('#conversationMessage').fill(text);
    await page.locator('#conversationText button[type="submit"]').click();
  };
  await page.goto(origin + '/dad');
  await ready();
  return { app, page, ready, send, sessions, posts, lookups, histories, errors };
}

test('persisted page return resumes work polling and continues the same Hermes conversation', async t => {
  const { page, send, sessions, posts, errors } = await fixture(t);
  await send('Quelle est la première étape ?');
  await page.locator('.conversation-message.assistant').filter({ hasText: 'Réponse numéro 1' }).waitFor();
  const id = posts[0].sessionId;
  assert.equal(sessions.get(id).backend, 'hermes');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  const [poll] = await Promise.all([
    page.waitForRequest(request => new URL(request.url()).pathname === sessionsPath + '/' + id + '/work'),
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  ]);
  assert.ok((await poll.response())?.ok());
  await send('Quelle est la deuxième étape ?');
  await page.locator('.conversation-message.assistant').filter({ hasText: 'Réponse numéro 2' }).waitFor();
  assert.deepEqual(posts.map(turn => turn.sessionId), [id, id]);
  assert.equal(sessions.size, 1);
  assert.equal(await page.locator('.conversation-message.assistant').count(), 2);
  assert.equal(await page.evaluate(() => window.audioAttempts), 0);
  assert.deepEqual(errors, []);
});

for (const outcome of ['completed', 'failed', 'cancelled']) {
  test('reload checks the original ' + outcome + ' receipt without resending or activating voice', async t => {
    const { app, page, ready, send, sessions, posts, lookups, histories, errors } = await fixture(t, { holdFirstTurn: true });
    const question = 'Quelle est la prochaine étape ?';
    await Promise.all([once(app, 'turn-received', { signal: AbortSignal.timeout(6000) }), send(question)]);
    posts[0].outcome = outcome;
    posts[0].routingSource = 'hermes/test';
    const { sessionId, clientTurnId, replyText } = posts[0];
    assert.match(clientTurnId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    await page.reload();
    await ready();
    const recover = page.locator('#conversationResume [data-recover-turn]');
    await recover.waitFor();
    assert.deepEqual(lookups, []);
    await Promise.all([
      page.waitForResponse(response => response.status() === 202 && response.url().includes('/history?turnId=')),
      recover.click()
    ]);
    assert.deepEqual(lookups, [[sessionId, clientTurnId]]);
    assert.deepEqual(histories, []);
    assert.equal(await page.locator('.conversation-message.assistant').count(), 0);
    await recover.click();
    const answer = page.locator('.conversation-message.assistant[data-turn="' + clientTurnId + '"]');
    await answer.waitFor();
    if (outcome === 'cancelled') {
      assert.match(await answer.innerText(), /Demande annulée|Request cancelled/);
      assert.ok(!(await answer.innerText()).includes(replyText));
    } else {
      assert.ok((await answer.innerText()).includes(replyText));
      if (outcome === 'failed') assert.equal(await answer.getAttribute('data-outcome'), 'failed');
    }
    assert.equal(await page.evaluate(() => sessionStorage.getItem('household.personal.unconfirmed.v1')), null);
    assert.equal(await page.locator('.conversation-message.user[data-turn="' + clientTurnId + '"]').filter({ hasText: question }).count(), 1);
    assert.deepEqual(lookups, [[sessionId, clientTurnId], [sessionId, clientTurnId]]);
    assert.deepEqual(histories, [sessionId]);
    assert.equal(await recover.isVisible(), false);
    assert.equal(posts.length, 1);
    assert.equal(sessions.size, 1);
    assert.equal(await page.evaluate(() => window.audioAttempts), 0);
    assert.deepEqual(errors, []);
  });
}
