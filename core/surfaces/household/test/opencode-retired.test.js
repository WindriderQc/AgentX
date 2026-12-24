'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createBrowserSessionControls } = require('../browser-session-controls');

function history(openCodeAvailable) {
  const routes = {}, calls = [];
  const session = { sessionId: 'local', packId: 'personal_operator', scopeId: 'personal',
    modeId: require('../packs').packById('personal_operator').defaultMode, turnCount: 1,
    backend: 'opencode', openCodeRuntime: { sessionId: 'ses_local', state: 'completed', turnId: 'pending' } };
  const turns = [{ sessionId: 'local', inputText: 'Question', replyText: '<script>old code</script>', outcome: 'completed' }];
  const register = createBrowserSessionControls({
    personas: { get(path, handler) { routes[path] = handler; }, post() {} },
    openCodeAvailable, cleanText: String, validClientTurnId: id => id === 'pending',
    conversations: { getSession: async () => session, listSessions: async () => [session],
      listTurns: async () => turns, getTurn: async () => ({ outcome: 'pending' }) },
    desktopHistory: async () => { calls.push('desktop'); return { sessionId: 'ses_local' }; },
    reconcileConversation: async () => { calls.push('reconcile'); return { state: 'completed' }; },
    envelope: (_res, data, status = 200) => ({ status, ...data }),
    fail: (_res, status, message) => ({ status, message })
  });
  register('/private', 'personal_operator');
  const get = (path, query = {}) => routes['/private/sessions/' + path]({ params: { sessionId: 'local' }, query }, {});
  return { calls, recent: () => get('recent'), read: query => get(':sessionId/history', query) };
}

test('retired OpenCode histories expose local text without Desktop or pending journal writes', async () => {
  const h = history(false);
  const [summary] = (await h.recent()).sessions;
  const data = await h.read();
  assert.equal(data.status, 200);
  assert.equal(summary.readOnly, true);
  assert.equal(data.session.readOnly, true);
  assert.equal(data.session.backend, 'opencode');
  assert.equal(summary.openCodeSessionId, null);
  assert.equal(data.turns[0].inputText, 'Question');
  assert.equal(data.turns[0].replyText, '<script>old code</script>');
  assert.equal((await h.read({ desktop: '1' })).status, 404);
  assert.equal((await h.read({ turnId: 'pending' })).status, 202);
  assert.deepEqual(h.calls, []);
});

test('configured OpenCode keeps Desktop links, reconciliation and exact-turn recovery', async () => {
  const h = history(true);
  const data = await h.read();
  assert.equal(data.session.openCodeSessionId, 'ses_local');
  assert.equal(data.session.readOnly, undefined);
  assert.equal((await h.read({ desktop: '1' })).sessionId, 'ses_local');
  await h.read({ turnId: 'pending' });
  assert.deepEqual(h.calls, ['reconcile', 'desktop', 'reconcile']);
});

const script = name => fs.readFileSync(require.resolve('../public/' + name + '.js'), 'utf8');
function element(tag) {
  return { tag, children: [], setAttribute() {}, replaceChildren() { this.children = []; },
    querySelector: () => ({}), append(...items) { this.children.push(...items); },
    showModal() { this.open = true; }, close() { this.onclose(); }, remove() { this.removed = true; } };
}

test('opening a local transcript cannot switch engines, start voice, send or poll', async () => {
  const page = script('conversation-page');
  const h = history(false), reads = [], document = { body: element('body'), createElement: element };
  const recent = element('div'), conversation = { session: { backend: 'hermes' }, stop(keep) { assert.ok(keep); }, show() {} };
  const context = { document, window: {}, conversation, family: false, runtime: { opencodeConfigured: false,
    inputCapabilities: { personal: { hermes: {}, agentx: {}, opencode: {} } } },
    ConversationWritten: require('../../../public/js/conversation-written'),
    returnGuide: null, framed: false, captureRequests: null, recap: null, stopPreview() {}, releaseOpen() {},
    el: id => id === 'conversationRecent' ? recent : {}, historyRequest: 1, sessionBase: '/private/sessions',
    api: async url => {
      reads.push(url);
      // An old response can still carry a Desktop ID, without the new readOnly flag.
      if (url.includes('/recent?')) return { sessions: [{ sessionId: 'local', backend: 'opencode', openCodeSessionId: 'ses_local' }] };
      return h.read();
    } };
  for (const name of ['opencode-desktop', 'conversation-settings', 'conversation-page']) vm.runInNewContext(script(name), context);
  Object.assign(context, { ConversationSettings: context.window.ConversationSettings, engines: context.window.ConversationEngines });
  const setup = page.slice(page.indexOf('const openCode ='), page.indexOf('if (screenCatalog)'));
  const resume = page.slice(page.indexOf('async function resumeSession('), page.indexOf('const maySwitch ='));
  vm.runInNewContext(setup + resume, context);
  assert.equal(vm.runInNewContext('openCode', context), false);
  await context.loadRecent(1);
  const [open, actions] = recent.children[0].children;
  assert.deepEqual(actions.children.map(node => node.textContent), ['Export', 'Delete']);
  await open.onclick();
  assert.equal(conversation.session.backend, 'hermes');
  assert.deepEqual(reads, ['/private/sessions/recent?limit=5&preview=true', '/private/sessions/local/history']);
  const [dialog] = document.body.children;
  assert.equal(dialog.open, true);
  const [header, body] = dialog.children;
  assert.equal(header.children[0].href, '/private/sessions/local/export');
  assert.deepEqual(body.children.map(node => node.textContent), ['Question', '<script>old code</script>']);
  header.children[1].onclick();
  assert.equal(dialog.removed, true);
  assert.deepEqual(h.calls, []);
});
