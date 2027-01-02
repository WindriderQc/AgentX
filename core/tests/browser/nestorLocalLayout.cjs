'use strict';

// Model-free regression for the opt-in, explicit-input layout. The browser
// mounts the production controllers and receives only synthetic Core frames.
const { chromium } = require(process.env.AGENTX_PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const dir = path.resolve(__dirname, '../../surfaces/household/public');
(async () => {
  const browser = await chromium.launch({ headless: true,
    ...(process.env.AGENTX_BROWSER_EXECUTABLE && { executablePath: process.env.AGENTX_BROWSER_EXECUTABLE }) });
  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setContent('<main id="app" class="household-product"><div class="conversation-stage" style="container-type:inline-size"><div class="conversation-layout"><div id="visual"></div></div></div></main>');
    for (const file of ['../../../public/js/conversation-written.js', 'reply-overview.js', 'page-presentation.js', 'presentation-companion.js'])
      await page.addScriptTag({ path: path.resolve(dir, file) });
    await page.addStyleTag({ path: path.resolve(dir, 'page-presentation.css') });
    await page.addStyleTag({ path: path.resolve(dir, 'content-layouts.css') });
    await page.addStyleTag({ content: '.display-board-list {display:grid}' });
    const report = await page.evaluate(async () => {
      const host = document.getElementById('app');
      const surface = NestorPagePresentation.mount({ visual: document.getElementById('visual') });
      const region = host.querySelector('.page-presentation');
      const list = document.createElement('div');
      list.className = 'display-board-list'; surface.board.append(list);
      const add = (block, view) => {
        const card = document.createElement('div');
        card.className = 'display-block'; card._displayBlock = block;
        card.dataset.openui = block.kind === 'table' ? 'comparison' : 'columns';
        card.dataset.kind = block.kind; card.textContent = block.body;
        list.prepend(card); surface.update([...list.children]); view.include(block);
      };
      const session = { sessionId: 'personal', backend: 'hermes' };
      let resolve;
      const companion = NestorPresentationCompanion.create({ host, board: surface, base: '/fixture', localOnly: true,
        api: (_, options) => options.method ? Promise.resolve() : new Promise(r => { resolve = r; }), getSession: () => session });
      companion.configure('hermes', { nativeExplicitInputOnly: true });
      host.querySelector('input').click();
      const hint = () => host.querySelector('.presentation-companion-status').textContent;
      const explained = hint().includes('vocal') && hint().includes('Illustrations désactivées');
      const limited = [{ ephemeral: true }, { agentId: 'other' }, { scopeId: 'family' }, { llmx: true }]
        .every(flags => !companion.begin({ ...session, ...flags }, 'ineligible') && hint().includes('fil personnel'));
      const run = id => {
        companion.begin(session, id);
        const view = surface.beginReply();
        const display = [{ id: 'first', kind: 'table', body: 'Trajet' }, { id: 'second', kind: 'list', body: 'Sac' }];
        const written = { version: 1, sourceTurnId: id, revision: 1, status: 'complete',
          segments: display.map(block => ({ kind: 'display', blockId: block.id })) };
        const stage = NestorReplyOverview.stage(true, block => add(block, view));
        display.forEach(block => stage.hold(block));
        const result = { display, written, traceId: id };
        if (id === 'error') { view.failed(); return; }
        stage.publish(result); companion.complete(view, result);
        const settle = resolve;
        return () => settle({ localOnly: true, sessionId: 'personal', turnId: id,
          layout: { traceId: id, revision: 1, mode: 'stack', ids: ['first', 'second'] } });
      };
      const flush = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const first = run('one'); first(); await flush();
      region.dataset.pair = 'reference';
      const top = list.querySelector('[data-kind=table]').getBoundingClientRect();
      const bottom = list.querySelector('[data-kind=list]').getBoundingClientRect();
      const stacked = top.width > 1500 && bottom.top >= top.bottom;
      const vertical = region.matches('.is-overview.is-vertical') && surface.selected().textContent === 'Trajet';
      const stale = run('obsolete'), current = run('two');
      stale(); await flush();
      const obsoleteRejected = !region.classList.contains('is-overview');
      region.querySelector('[data-action="pin"]').click();
      const before = surface.selected();
      current(); await flush();
      const pinned = surface.selected() === before && !region.classList.contains('is-overview');
      run('three');
      const retained = surface.selected() === before;
      const n = list.children.length;
      run('error');
      const failed = list.children.length === n && region.dataset.stale === 'true'
        && region.querySelector('[role="status"]').textContent.includes('non actualisé');
      region.querySelector('[data-action="pin"]').click();
      const late = run('late'); session.sessionId = 'other'; late(); await flush();
      const sessionRejected = !region.classList.contains('is-overview');
      session.sessionId = 'personal';
      const delayed = run('delayed');
      await new Promise(r => setTimeout(r, 3650));
      delayed(); await flush();
      const expired = !region.classList.contains('is-overview') && host.querySelector('.presentation-companion-status').textContent.includes('expirée');
      const typedDisabled = !companion.begin(session, 'typed', 'text') && hint().includes('vocal');
      companion.configure('hermes', { nativeExplicitInputOnly: true, protectedSourcesLocalOnly: true });
      const protectedDisabled = !companion.begin(session, 'protected', 'voice');
      companion.destroy();
      return { explained, limited, vertical, stacked, obsoleteRejected, pinned, retained, failed, sessionRejected, expired, typedDisabled, protectedDisabled };
    });
    console.log(JSON.stringify(report));
    assert.deepEqual(errors, []);
    assert.ok(Object.values(report).every(Boolean));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
