'use strict';
const assert = require('node:assert/strict');

// Keep the Famille page, voice loop and session requests real. Only Core's
// catalogue, retained history and stream are replaced in this tab.
module.exports = async function familyHermes({ context, origin, sessions, personas, ask }) {
  const page = await context.newPage(), errors = [], turns = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.removeItem('household.space.family.microphoneWanted');
    localStorage.setItem('household.space.family.listening', 'wake');
    localStorage.setItem('household.space.personal.backend', 'agentx');
  });
  const runtime = { defaultBackend: 'agentx', familyDefaultBackend: 'hermes', localSpokenDialogue: true,
    inputCapabilities: { personal: { agentx: {} }, family: { agentx: {}, hermes: { attachments: false, ephemeral: false } } } };
  const saved = { sessionId: 'earlier', backend: 'agentx', agentId: 'family', scopeId: 'family', status: 'active', label: 'Earlier' };
  const family = '**/api/voice-personas/family';
  const data = value => route => route.fulfill({ json: { data: value } });
  await page.route('**/api/voice-personas/catalog', data({ personas, runtime }));
  await page.route(family + '/sessions/recent?*', data({ sessions: [saved] }));
  await page.route(family + '/sessions/earlier/history', data({ session: saved, turns: [] }));
  await page.route(family + '/screen-pages', data({ destinations: [{ id: 'iss', label: 'ISS', href: '/scene/iss', mode: 'frame' }] }));
  await page.route('**/scene/iss*', route => route.fulfill({ contentType: 'text/html', body: '<h1>Fixture ISS</h1>' }));
  await page.route(family + '/sessions/*/turns/text', route => {
    turns.push(route.request().postDataJSON());
    const frames = [
      { type: 'timer', timer: { state: 'running', serverNow: 1000, endsAt: 121000, durationSeconds: 120 } },
      { type: 'show', block: { kind: 'page', body: 'iss', title: 'ISS' } },
      { type: 'done', data: { reply: { text: 'Voici la station spatiale.' }, routing: { backend: 'hermes' } } }
    ];
    return route.fulfill({ contentType: 'application/x-ndjson', body: frames.map(frame => JSON.stringify(frame) + '\n').join('') });
  });

  await page.goto(origin + '/fixture');
  const listening = page.locator('#conversationPresence[data-state=listening]'), picker = page.locator('#conversationBackend');
  await listening.waitFor();
  const session = [...sessions.values()].at(-1);
  assert.equal(session.backend, 'hermes');
  assert.deepEqual([session.agentId, session.scopeId, session.modeId, session.packId], ['family', 'family', 'family', 'kidx_nestor']);
  assert.equal(session.wakeWord, true);
  assert.equal(session.inference.open, false);
  await page.locator('#conversationSettingsToggle').click();
  assert.equal(await picker.isVisible(), false);
  assert.equal(await page.locator('a[href="/api/hermes/control-launch"], #conversationFiles, #conversationTeam').count(), 0);
  await page.locator('#conversationSettingsToggle').click();
  const plays = await page.evaluate(() => playbackCount);
  await ask(page, 'Hey Nestor, montre la station spatiale et démarre une minuterie.');
  await listening.waitFor();
  assert.deepEqual(turns.map(turn => turn.channel), ['voice']);
  assert.ok(await page.evaluate(() => playbackCount) > plays);
  await page.locator('.family-kitchen-timer[data-state=running]').waitFor();
  await page.locator('#conversationVisual iframe').contentFrame().getByRole('heading', { name: 'Fixture ISS' }).waitFor();
  await page.locator('#conversationHistoryToggle').click();
  await page.locator('.conversation-history-item').click();
  await page.waitForFunction(() => document.getElementById('conversationBackend').value === 'agentx');
  await listening.waitFor();
  await page.locator('#conversationNew').click();
  assert.equal(await picker.inputValue(), 'hermes');
  await page.locator('#conversationMessage').fill('Bonjour');
  await page.locator('#conversationMessage').press('Enter');
  await page.waitForFunction(() => !document.querySelector('#conversationText button[type=submit]').disabled);
  assert.deepEqual(turns.map(turn => turn.channel), ['voice', 'text']);
  const fresh = [...sessions.values()].at(-1);
  assert.notEqual(fresh.sessionId, session.sessionId);
  assert.equal(fresh.backend, 'hermes');
  assert.deepEqual(errors, []);
  await page.close();
};
