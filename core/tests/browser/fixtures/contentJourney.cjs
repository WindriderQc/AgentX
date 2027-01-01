'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

// Serve a controlled conversation to the two shipped shells. No real session,
// microphone, credentials, or model. The host supplies only the shell and assets.
async function journey({ context, origin, family, sample, capture, measure, compare, voice }) {
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const errors = [], calls = [];
  let frames = 0, pictures = 0;
  const utterances = ['liste', 'comparaison'];
  page.on('pageerror', error => errors.push(error.message));
  const app = `document.addEventListener('DOMContentLoaded', async () => {
    if (!${family || !!voice}) window.AvatarDock=undefined;
    window.NestorConversation.openAudio = async () => (window.fixtureAudio = {canInterrupt:false,listen(cb){this.hear=cb;},quiet(){},close(){},holdPlayback(){},resumePlayback(){},async play(){},async settle(){}});
    const api=async(url,options={})=>{const r=await fetch(url,{...options,headers:{'Content-Type':'application/json'}});return (await r.json()).data};
    try { await mountConversation({app:document.getElementById('app'),api,esc:s=>String(s??''),space:${family ? "'family'" : "'personal'"},autoStart:false});window.fixtureReady=true; }
    catch(e){ window.fixtureError=e.message; }
  });`;
  await page.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), p = url.pathname;
    if (voice && family && url.origin === 'https://example.invalid' && p === '/iss')
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <div style="height:150vh"></div><h1 id="passages">Passages de la station</h1><div style="height:150vh"></div>` });
    if (url.origin !== origin) return route.abort();
    const data = value => route.fulfill({ json: { data: value } });
    if (p === '/assets/household/app.js' || p === '/api/voix/player.js')
      return route.fulfill({ contentType: 'text/javascript', body: p.endsWith('app.js') ? app : '' });
    if (p === '/dad/day' || p === '/scene/iss') {
      frames++;
      return route.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Programme</title>
        <style>body{font:18px system-ui;background:#102329;color:#f3f6ef;margin:2em}b{color:#84e2b6}
        input{background:#1c383d;color:inherit;font:inherit;border:1px solid #558181;border-radius:8px;padding:8px;max-width:75%}
        p{padding:16px 0;border-top:1px solid #325058}</style><b>VENDREDI · OBSERVATION</b>
        <h1>Une soirée sous les étoiles</h1><p>18 h 45 · Départ du sentier</p><p>19 h 30 · Observation de Saturne</p>
        <label>Note de sortie <input></label>` });
    }
    if (p.endsWith('/visuals/file')) {
      pictures++;
      const stars = Array.from({ length: 115 }, (_, i) => `<circle cx="${i*71%640}" cy="${i*i*17%320}" r="${i%3*.45+.4}" fill="#e2e4f5"/>`).join('');
      return route.fulfill({ contentType: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 320">
        <radialGradient id="sky"><stop stop-color="#304868"/><stop offset="1" stop-color="#101a31"/></radialGradient>
        <radialGradient id="sphere" cx=".32" cy=".2" r=".83"><stop stop-color="#fff4ca"/><stop offset=".7" stop-color="#d9a36e"/><stop offset="1" stop-color="#5e4149"/></radialGradient>
        <rect width="640" height="320" fill="url(#sky)"/>${stars}<g transform="rotate(-19 320 160)">
        <ellipse cx="320" cy="160" rx="227" ry="43" stroke="#b19979" stroke-width="22" fill="none"/>
        <circle cx="320" cy="160" r="104" fill="url(#sphere)"/>
        <path d="M93 160a227 43 0 0 0 454 0" fill="none" stroke="#e2ccb1" stroke-width="22"/>
        <path d="M84 160a236 47 0 0 0 472 0" fill="none" stroke="#54404d" stroke-width="3"/></g></svg>` });
    }
    if (voice && p === '/api/voix/transcribe') return data({ text: utterances.shift() });
    if (voice && p.startsWith('/api/voix/synthesize')) return route.fulfill({ contentType: 'audio/wav', body: 'fixture' });
    if (p.endsWith('/turns/text')) {
      const { text, screen, channel } = req.postDataJSON();
      if (voice) assert.equal(channel, 'voice');
      calls.push({ text, screen });
      const answer = sample.replies[text];
      if (!answer) return route.abort();
      const session = { sessionId: p.split('/').at(-3), status: 'active', backend: 'agentx', turnCount: calls.length };
      const events = answer.display.map(block => ({ type: 'show', block }));
      events.push({ type: 'done', data: { ...answer, session } });
      return route.fulfill({ contentType: 'application/x-ndjson', body: events.map(event => JSON.stringify(event)).join('\n') + '\n' });
    }
    if (p === '/api/voice-personas/catalog') return data({ personas: sample.personas, runtime: { defaultBackend: 'agentx' } });
    if (p.endsWith('/screen-pages')) return data({ destinations: sample.destinations });
    if (p.endsWith('/sessions') && req.method() === 'POST') return data({ session: { ...req.postDataJSON(), sessionId: randomUUID(), status: 'active', turnCount: 0 } });
    if (p.startsWith('/api/')) return data({ enabled: false, agents: [], sessions: [], notes: [], works: [], review: null });
    if (req.method() !== 'GET') return route.abort();
    return route.fallback();
  });
  await page.goto(origin + (family ? '/panel?avatar=1' : '/dad'));
  await page.waitForFunction(() => window.fixtureReady || window.fixtureError);
  assert.equal(await page.evaluate(() => window.fixtureError), undefined);
  const send = async text => {
    await page.locator('#conversationMessage').fill(text);
    await page.locator('#conversationText button[type=submit]').click();
    await page.waitForFunction(() => !document.querySelector('#conversationText button[type=submit]').disabled);
  };
  const board = page.locator(family ? '#conversationBoard' : '.page-presentation');
  const visual = page.locator(family ? '#conversationVisual' : '.page-presentation');
  const list = board.locator('[data-openui=columns]').first();
  const picture = visual.locator('[data-openui=gallery]').first();
  const table = board.locator('[data-openui=comparison]').first();
  const reader = visual.locator('[data-openui=reader]').first();
  const report = { family, viewport: page.viewportSize() };
  if (voice) {
    await page.evaluate(() => {
      const wake = document.getElementById('conversationWake');
      if (wake.checked) wake.click();
    });
    await page.locator('.avatar-dock-stage').click();
    await page.waitForFunction(() => !!window.fixtureAudio?.hear);
    for (const [kind, card] of [['list', list], ['table', table]]) {
      await page.evaluate(async () => { await window.fixtureAudio.hear(new Blob(['fixture']), {}); });
      await card.waitFor();
      await page.waitForFunction(() => document.body.dataset.avatarView === 'montre');
      if (kind === 'table') await card.locator('.comparison-toggle').first().click();
      report[kind] = await voice(page, card);
      await capture((family ? 'family' : 'personal') + '-voice-' + kind, page);
    }
    if (family) {
      utterances.push('passages');
      await page.evaluate(async () => { await window.fixtureAudio.hear(new Blob(['fixture']), {}); });
      await picture.locator('img').evaluate(img => img.decode());
      const anchor = reader.frameLocator('iframe').locator('#passages:target');
      await anchor.waitFor();
      assert.ok(await anchor.evaluate(el => scrollY > 0 && Math.abs(el.getBoundingClientRect().top) < 1));
      report.reader = await reader.evaluate(el => {
        const stage = el.closest('.conversation-stage');
        const frame = el.querySelector('iframe');
        const initial = stage.scrollTop;
        // Some browsers propagate fragment alignment to the parent. Exercise
        // that alignment explicitly even when the frame scrolls independently.
        frame.scrollIntoView({ block: 'start' });
        return {
          initial, aligned: stage.scrollTop, top: el.getBoundingClientRect().top,
          frame: frame.getBoundingClientRect().top,
          image: stage.querySelector('[data-openui=gallery]').getBoundingClientRect().top
        };
      });
      assert.ok(report.reader.initial === 0 && report.reader.aligned === 0 && report.reader.top >= 0
        && report.reader.image > report.reader.frame, JSON.stringify(report.reader));
      await picture.scrollIntoViewIfNeeded();
      assert.ok(await picture.evaluate(el => el.closest('.conversation-stage').scrollTop > 0));
    }
    assert.equal(calls.length, family ? 3 : 2);
    assert.equal(utterances.length, 0);
    assert.deepEqual(errors, []);
    await page.close();
    return report;
  }
  if (family) {
    await page.waitForFunction(() => window.AvatarDock.current?.mode === 'scene');
    const avatar = page.locator('.avatar-dock-stage');
    await avatar.click();
    await page.waitForFunction(() => !!window.fixtureAudio);
    await avatar.click();
    await page.waitForFunction(() => document.body.dataset.avatarView === 'menu');
    await send('liste');
    await list.waitFor();
    assert.equal(await list.getByRole('checkbox').count(), 0);
    await list.scrollIntoViewIfNeeded();
    report.written = [];
    for (const [width, height] of [[1920, 1080], [3840, 2160]]) {
      await page.setViewportSize({ width, height });
      await page.locator('.avatar-dock').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      const dock = await page.locator('.avatar-dock').boundingBox();
      const card = await list.boundingBox();
      const log = await page.locator('#conversationTranscript').boundingBox();
      const columns = await list.locator('.flow-list').evaluate(el => new Set([...el.children].map(li => li.offsetLeft)).size);
      report.written.push({ width, card, log, dock, columns });
      assert.ok(columns >= 2 && card.height <= height * .56 && card.y + card.height <= height && card.x >= log.x + log.width && card.x + card.width <= dock.x && card.width > width / 3,
        JSON.stringify(report.written));
    }
    await capture('family-list', page);
    await send('comparaison');
    await table.scrollIntoViewIfNeeded();
    await table.locator('.comparison-toggle').first().click();
    await capture('family-table', page);
    await table.locator('.comparison-toggle').first().click();
    await send('image');
    await picture.locator('img').evaluate(img => img.decode());
    report.image = [];
    for (const [width, height] of [[1920, 1080], [3840, 2160]]) {
      await page.setViewportSize({ width, height });
      await page.locator('.avatar-dock').evaluate(el => Promise.all(el.getAnimations().map(a => a.finished)));
      await picture.scrollIntoViewIfNeeded();
      const card = await picture.boundingBox();
      const dock = await page.locator('.avatar-dock').boundingBox();
      const overflow = await picture.evaluate(el => {
        const holder = el.closest('.display-board-list');
        return holder.scrollHeight - holder.clientHeight;
      });
      report.image.push({ width, card, overflow });
      assert.ok(overflow <= 1 && card.y >= 0 && card.y + card.height <= height && card.x + card.width < dock.x,
        JSON.stringify(report.image));
    }
    await capture('family-image', page);
    await send('page');
  } else {
    await send('ensemble');
    await page.locator('[data-openui=overview][data-pair=reference]').waitFor();
    await list.locator('.checklist-toggle').click();
    await list.getByRole('checkbox').first().check();
  }
  await table.locator('.comparison-toggle').first().press('Enter');
  assert.equal(await table.locator('[data-highlighted=true]').count(), 5);
  await picture.locator('img').evaluate(img => img.decode());
  const zoom = picture.locator('.layout-toggle');
  await zoom.click();
  assert.ok(await picture.locator('.image-viewport').evaluate(el => el.scrollWidth > el.clientWidth * 1.9));
  await picture.locator('.image-viewport').press('Escape');
  assert.equal(await zoom.getAttribute('aria-pressed'), 'false');
  assert.ok(await zoom.evaluate(el => document.activeElement === el));
  const field = reader.frameLocator('iframe').getByRole('textbox');
  await field.fill('Conserver');
  if (!family) {
    await board.scrollIntoViewIfNeeded();
    await board.evaluate(node => {
      node.scrollIntoView({ block: 'start' });
      node.querySelector('.display-board-list').scrollTop = 0;
    });
    const group = board.locator('.reply-member');
    assert.equal(await group.count(), 4);
    report.cards = await group.evaluateAll(cards => cards.map(card => {
      const { x, y, width, height } = card.getBoundingClientRect();
      return { kind: card.dataset.kind, x, y, width, height };
    }));
    const a = await table.boundingBox(), b = await reader.boundingBox();
    if (report.viewport.width >= 2400) {
      assert.ok(Math.abs(a.y - b.y) < 1 && a.x + a.width <= b.x);
      assert.ok(b.width >= 740);
    }
    await capture('overview', page);
    if (compare) report.overview = await compare(page, board);
    await board.locator('[data-action=overview]').click();
    await board.locator('[data-action=overview]').click();
    await page.setViewportSize({ width: 390, height: 844 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok((await reader.boundingBox()).y > (await table.boundingBox()).y);
    await page.setViewportSize(report.viewport);
    assert.equal(await list.getByRole('checkbox').first().isChecked(), true);
  }
  assert.equal(await field.inputValue(), 'Conserver');
  assert.equal(await table.locator('[data-highlighted=true]').count(), 5);
  assert.equal(pictures, 1);
  assert.equal(frames, 1);
  assert.equal(calls.length, family ? 4 : 1);
  if (family) {
    await reader.getByRole('button', { name: 'Agrandir', exact: true }).click();
    await reader.getByRole('button', { name: 'Réduire', exact: true }).click();
    await page.locator('.avatar-dock').evaluate(node => Promise.all(node.getAnimations().map(a => a.finished)));
    const dock = await page.locator('.avatar-dock').boundingBox();
    const frame = await reader.locator('iframe').boundingBox();
    assert.ok(frame.x + frame.width < dock.x && frame.width > report.viewport.width * .7);
    report.reader = { frame, dock };
    await capture('family', page);
  } else {
    if (compare) {
      const group = board.locator('.reply-member');
      const order = () => group.evaluateAll(cards => cards.sort((a, b) => {
        const x = a.getBoundingClientRect(), y = b.getBoundingClientRect();
        return x.top - y.top || x.left - y.left;
      }).map(card => card.dataset.kind));
      await send('priorite');
      await group.locator('img').evaluate(img => img.decode());
      assert.deepEqual(await order(), ['table', 'page', 'image', 'list']);
      assert.equal(await board.locator('.reply-member[data-selected=true]').getAttribute('data-kind'), 'table');
      await group.locator('.comparison-toggle').first().click();
      await group.locator('.checklist-toggle').click();
      await group.getByRole('checkbox').first().check();
      await group.frameLocator('iframe').getByRole('textbox').fill('Conserver');
      report.priority = await compare(page, board, [2160, 1200]);
      assert.equal(report.priority.decision, 'review');
      await board.evaluate(node => {
        node.scrollIntoView({ block: 'start' });
        node.querySelector('.display-board-list').scrollTop = 0;
      });
      await capture('priority', page);
      await send('inverse');
      assert.deepEqual(await order(), ['list', 'page', 'table']);
      const first = await reader.boundingBox(), second = await table.boundingBox();
      assert.ok(Math.abs(first.y - second.y) < 1 && first.x + first.width <= second.x);
      await page.setViewportSize({ width: 390, height: 844 });
      assert.deepEqual(await order(), ['list', 'page', 'table']);
      assert.ok((await reader.boundingBox()).y < (await table.boundingBox()).y);
      const frame = reader.locator('iframe');
      assert.ok(Math.abs((await frame.boundingBox()).height - 844 * .65) < 1, 'keep native phone height');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.setViewportSize(report.viewport);
      await send('preparer');
      assert.deepEqual(await order(), ['list', 'table']);
      await group.locator('.comparison-toggle').first().click();
      await group.locator('.checklist-toggle').click();
      await group.getByRole('checkbox').first().check();
      report.checklist = await compare(page, board, [1920, 1080]);
      assert.equal(report.checklist.decision, 'review');
      assert.equal(calls.length, 4);
    }
    await send('liste');
    assert.equal(await board.locator('.reply-member, .reference-lead').count(), 0);
    assert.equal(await board.getAttribute('data-pair'), null);
    assert.equal(calls.length, compare ? 5 : 2);
    const items = list.locator('ul.flow-list');
    await items.waitFor();
    await list.locator('.checklist-toggle').click();
    await list.getByRole('checkbox').first().check();
    await list.locator('.layout-toggle').click();
    assert.equal(await items.evaluate(el => new Set([...el.children].map(li => li.offsetLeft)).size), 1);
    await list.locator('.layout-toggle').click();
    if (measure) report.study = await measure(page, items);
    await list.evaluate(node => node.scrollIntoView({ block: 'center' }));
    await capture('list', page);
  }
  assert.deepEqual(errors, []);
  assert.ok(!JSON.stringify(calls).includes('Conserver'));
  await page.close();
  return { ...report, pictures, frames, simulatedTurns: calls.length };
}

module.exports = { journey };
