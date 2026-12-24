'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { inputCapabilities } = require('../conversation-executor');
const { registerAttachmentRoutes } = require('../attachment-routes');

const env = { HOUSEHOLD_OPENCODE_URL: 'http://test.invalid', HOUSEHOLD_OPENCODE_PASSWORD: 'fixture',
  HOUSEHOLD_HERMES_URL: 'http://test.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture',
  OPENCLAW_GATEWAY_URL: 'http://test.invalid', OPENCLAW_GATEWAY_TOKEN: 'fixture' };

test('catalog, browser and both upload endpoints agree on the current input policy and reject before storage', async () => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/conversation-page.js'), 'utf8'), context);
  const engines = context.window.ConversationEngines;
  for (const explicit of [false, true]) for (const local of [false, true]) {
    const conversationEnv = { ...env, HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: String(explicit),
      HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY: String(local) };
    const runtime = { inputCapabilities: inputCapabilities(conversationEnv) };
    assert.deepEqual([...engines.available(runtime, true)], local ? ['agentx'] : ['openclaw', 'agentx']);
    assert.deepEqual([...engines.available(runtime, false)], local ? ['agentx'] : ['openclaw', 'agentx', 'hermes', 'opencode']);
    for (const backend of ['agentx', 'hermes', 'openclaw', 'opencode']) for (const ephemeral of [true, false]) {
      const session = { backend, ephemeral };
      const allowed = backend === 'agentx' || !local && !explicit && !ephemeral && backend !== 'opencode';
      assert.equal(engines.attachments(runtime, session), allowed);
      const routes = [], writes = [];
      registerAttachmentRoutes({ post: (...args) => routes.push(args.at(-1)), get() {} }, {
        express: { raw() {} }, conversationEnv, conversations: { getSession: async () => session },
        personalAttachments: () => ({ upload: async () => writes.push('copy'), attachOriginal: async () => writes.push('archive') }),
        envelope: (_res, _value, status) => status, fail: (_res, status) => status
      });
      for (const route of routes) assert.equal(await route({ params: { sessionId: 'session' }, get: () => '' }, {}), allowed ? 201 : 409);
      assert.deepEqual(writes, allowed ? ['copy', 'archive'] : []);
    }
  }
});

test('incompatible drafts stay local, and a retained draft reuses uploaded references only in the same session', async () => {
  const uploads = [], input = { closest: () => ({ querySelector: () => ({ textContent: 'Help' }) }) };
  const node = () => ({ append() {}, replaceChildren() {}, setAttribute() {} });
  const context = { window: {}, document: { createElement: node },
    NestorAttachmentImages: { accepts: () => true, isImage: () => false },
    FileReader: class { readAsDataURL() { this.result = 'data:text/plain;base64,YQ=='; this.onload(); } }
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/conversation-attachments.js'), 'utf8'), context);
  const drafts = context.window.NestorConversationAttachments.mount({ base: '/sessions',
    el: id => id === 'conversationFiles' ? input : node(), allowed: session => session.backend === 'agentx',
    busy: () => false, api: async path => { uploads.push(path); return { attachment: { id: String(uploads.length) } }; } });
  input.onchange({ target: { files: [{ name: 'synthetic.txt' }] } });
  await assert.rejects(drafts.upload({ backend: 'opencode', sessionId: 'incompatible' }), /brouillon/);
  assert.equal(drafts.hasFiles(), true);
  assert.equal(uploads.length, 0);
  const session = { backend: 'agentx', sessionId: 'test' };
  const first = await drafts.upload(session);
  assert.deepEqual(await drafts.upload(session), first);
  assert.equal(uploads.length, 1);
  await drafts.upload({ ...session, sessionId: 'next' });
  assert.equal(uploads.length, 2);
  drafts.clear();
  assert.equal(drafts.hasFiles(), false);
});

test('transcript attachments keep session-scoped links and lazy image previews', () => {
  const context = { window: {}, document: { createElement: tag => ({ tag, prepend(child) { this.preview = child; } }) } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/conversation-attachments.js'), 'utf8'), context);
  const links = [];
  context.window.NestorConversationAttachments.appendLinks({ append: link => links.push(link) },
    [{ id: 'a/b', kind: 'image', name: 'sample.png' }, { id: 'text', name: 'sample.txt' }], '/sessions', 'one two');
  assert.equal(links[0].href, '/sessions/one%20two/attachments/a%2Fb');
  assert.equal(links[0].preview.src, links[0].href);
  assert.equal(links[0].preview.loading, 'lazy');
  assert.equal(links[1].textContent, 'sample.txt');
  assert.equal(links[1].preview, undefined);
});
