'use strict';
const assert = require('node:assert/strict');

module.exports = async function checkDeviceVisibility({ context, origin, sessions, submissions, ask }) {
  const outcomes = [];
  for (const scenario of ['delay', 'opening', 'outstanding', 'repeat', 'pause', 'permission', 'selection', 'clear-selection', 'revoked-during-open']) {
    const page = await context.newPage();
    await page.addInitScript(() => localStorage.removeItem('household.space.family.microphoneWanted'));
    try {
      await page.goto(origin + '/fixture');
      await page.waitForFunction(() => document.querySelector('#conversationPresence')?.dataset.state === 'listening');
      await page.clock.install();
      if (['delay', 'opening'].includes(scenario)) await ask(page, 'Hey Nestor, explique la grêle');
      const sessionCount = sessions.size, turnCount = submissions.length;
      const retained = [...sessions.values()].at(-1), plays = await page.evaluate(() => playbackCount);
      const state = () => page.locator('#conversationPresence').getAttribute('data-state');
      const hide = value => page.evaluate(hidden => {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }, value);
      const opening = ['opening', 'outstanding', 'repeat', 'revoked-during-open'].includes(scenario);
      await page.evaluate(({ opening, scenario }) => {
        window.delayDeviceOpen = opening;
        if (scenario === 'clear-selection') AgentXVoiceSettings.inputDevice = () => 'synthetic-headset';
        deviceFault('VOICE_DEVICE_DISCONNECTED');
      }, { opening, scenario });
      if (opening) {
        await page.clock.runFor(2100);
        assert.equal(await state(), 'resuming');
      }
      await hide(true); await hide(true);
      if (opening && scenario !== 'outstanding') {
        await page.evaluate(() => { window.delayDeviceOpen = false; releaseDevice(); });
        assert.equal(await page.evaluate(() => lateAudio.closed), true, 'stale capture closed on resolution');
      }
      await page.clock.runFor(5500);
      assert.equal(await page.evaluate(() => opens), opening ? 2 : 1, 'never start hidden');
      if (scenario === 'permission') await page.evaluate(() => { navigator.permissions.query = async () => ({ state: 'denied' }); });
      if (scenario === 'selection' || scenario === 'clear-selection') await page.evaluate(value => { AgentXVoiceSettings.inputDevice = () => value; }, scenario === 'selection' ? 'other' : '');
      if (scenario === 'repeat' || scenario === 'revoked-during-open') await page.evaluate(() => { window.delayDeviceOpen = true; window.releaseDevice = null; });
      await hide(false); await hide(false);
      if (scenario === 'pause' && await state() === 'recovering') await page.locator('#conversationStart').click();
      await page.clock.runFor(2500);
      if (scenario === 'outstanding') {
        assert.equal(await page.evaluate(() => opens), 2, 'no overlapping microphone requests');
        await page.clock.runFor(3100);
        await page.evaluate(() => { window.delayDeviceOpen = false; releaseDevice(); });
        assert.equal(await page.evaluate(() => lateAudio.closed), true);
      }
      if ((scenario === 'repeat' || scenario === 'revoked-during-open') && await state() === 'resuming') {
        if (scenario === 'repeat') await hide(true);
        else await page.evaluate(() => { navigator.permissions.query = async () => ({ state: 'denied' }); });
        await page.evaluate(() => { window.delayDeviceOpen = false; releaseDevice(); });
        if (scenario === 'repeat') await hide(false);
        await page.clock.runFor(5500);
      }
      outcomes.push({ scenario, state: await state(), opens: await page.evaluate(() => opens) });
      assert.equal(sessions.size, sessionCount); assert.equal(submissions.length, turnCount);
      assert.equal(await page.evaluate(() => playbackCount), plays);
      const row = outcomes.at(-1);
      if (row.state === 'listening') {
        assert.equal(await page.evaluate(() => lastInput), 'synthetic-headset');
        const turnsBefore = retained.turnCount;
        await ask(page, 'Hey Nestor, explique le vent');
        assert.equal(submissions.length, turnCount + 1);
        assert.equal(retained.turnCount, turnsBefore + 1, 'follow-up goes to the original session exactly once');
      }
      if (row.state === 'error') {
        assert.match(await page.locator('#conversationStatus').textContent(), /Reprendre|Resume/i);
        assert.match(await page.locator('#conversationStart').textContent(), /Reprendre|Resume/i);
        assert.equal(await page.evaluate(() => captureActive()), false);
        await hide(true); await hide(false);
        assert.equal(await state(), 'error', 'the recovery action stays visible on later returns');
      }
    } finally { await page.close(); }
  }
  assert.deepEqual(outcomes.map(r => [r.scenario, r.state, r.opens]), [
    ['delay', 'listening', 2], ['opening', 'listening', 3], ['outstanding', 'error', 2], ['repeat', 'error', 3],
    ['pause', 'paused', 1], ['permission', 'error', 1], ['selection', 'error', 1],
    ['clear-selection', 'error', 1], ['revoked-during-open', 'error', 3]
  ]);
  console.log(JSON.stringify({ deviceVisibility: outcomes }));
};
