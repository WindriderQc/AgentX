'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { localPresentation } = require('../../../src/services/conversations/localPresentation');
const { createPresentationCompanion } = require('../../../src/services/conversations/presentationCompanion');
const { registerPresentationCompanion } = require('../presentation-companion');

function reply(traceId = 't', body = '- Lampe\n- Jumelles') {
  return { outcome: 'completed', traceId, display: [{ id: 'b1', kind: 'list', body }, { id: 'b2', kind: 'table', body: '| Marche |' }],
    written: { version: 1, revision: 3, sourceTurnId: traceId, status: 'complete',
      segments: ['b2', 'b1'].map(blockId => ({ kind: 'display', blockId })) } };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const start = { enabled: true, localOnly: true, sessionId: 'personal', turnId: 'one' };

test('local composition consumes the committed order once and never runs the ordinary collaborator', async t => {
  let calls = 0;
  const service = createPresentationCompanion({ decide: () => calls++, research: () => calls++ });
  t.after(() => service.close());
  const turn = service.begin(start);
  turn.append('never retained'); turn.explicit(); turn.finish();
  turn.committed(reply()); turn.committed(reply('other'));
  assert.equal(service.read('personal', 'one').state, 'pending');
  await tick();
  const result = service.read('personal', 'one');
  assert.deepEqual(result.layout, { mode: 'overview', reason: 'structure', ids: ['b2', 'b1'], revision: 3, traceId: 't' });
  assert.equal(service.contextFor('personal'), '');
  assert.equal(service.context('personal').status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /Lampe|Marche|retained/);
  assert.equal(calls, 0);
});

test('incomplete, failed, ambiguous and non-native receipts cannot produce local suggestions', async () => {
  for (const change of [r => r.interrupted = true, r => r.outcome = 'failed', r => r.written.status = 'partial',
    r => r.display[1].partial = true, r => r.written.gap = true, r => r.written.revision = 0, r => r.display[0].kind = 'page',
    r => r.written.segments.pop(), r => r.written.segments[0].blockId = 'b1', r => r.written.sourceTurnId = 'other']) {
    const local = localPresentation({ now: Date.now });
    const sample = reply(); change(sample); local.commit(sample); await tick();
    assert.equal(local.read().layout, null);
  }
});

test('old, paused, aborted and expired turns cannot change selection or publish delayed layout', async t => {
  let now = 0;
  const s = createPresentationCompanion({ now: () => now });
  t.after(() => s.close());
  s.begin(start).committed(reply());
  s.begin({ ...start, turnId: 'two' }).committed(reply());
  s.pause('personal', 'two');
  await tick();
  assert.equal(s.read('personal', 'one').layout, undefined);
  assert.equal(s.read('personal', 'two').layout, null);
  assert.equal(s.observe('personal', 'one', 1, {}), false);
  assert.equal(s.read('family', 'two').layout, undefined);
  const controller = new AbortController();
  s.begin({ ...start, signal: controller.signal }).committed(reply());
  controller.abort(); await tick();
  assert.equal(s.read('personal', 'one').layout, undefined);
  s.begin(start).committed(reply()); now += 300001;
  assert.equal(s.read('personal', 'one').layout, undefined);
});

test('numbered reference binds browser observation and source, rejects stale and invented list entries', async t => {
  const s = createPresentationCompanion();
  t.after(() => s.close());
  s.begin(start).committed(reply());
  const screen = { kind: 'list', status: 'visible', id: 'selected', revision: 'v2', text: '- Lampe - Jumelles' };
  const ref = { id: 'selected', revision: 'v2', ordinal: 2 };
  const read = options => s.read('personal', 'one', { ...ref, ...options }).reference;
  assert.equal(read(), null);
  assert.equal(s.observe('personal', 'one', 2, screen), true);
  assert.equal(s.observe('personal', 'one', 1, {}), false);
  assert.equal(read().blockId, 'b1');
  for (const options of [{ id: 'else' }, { revision: 'v1' }, { ordinal: 3 }, { ordinal: 0 }]) assert.equal(read(options), null);
  s.observe('personal', 'one', 3, { ...screen, text: 'Forged' });
  assert.equal(read(), null);
});

test('only one decision on change, three useful updates or the alternate 30s interval', async () => {
  for (const cadence of ['turns', 'time']) {
    let prior, now = 0, calls = 0;
    const series = [];
    for (const [i, key] of ['a', 'b', 'c', 'c', 'd'].entries()) {
      now = i * 10000;
      const local = localPresentation({ prior, cadence, now: () => now, schedule: callback => { calls++; setImmediate(callback); } });
      local.commit(reply(String(i), '- ' + key)); local.commit(reply('duplicate'));
      await tick(); series.push(local.read().layout.reason); prior = local;
    }
    assert.deepEqual(series, ['structure', 'refresh', 'refresh', 'refresh', cadence]);
    assert.equal(calls, 2);
  }
});

test('the personal voice switch cannot enable family, ephemeral, typed or specialist contexts', async t => {
  const routes = {};
  const session = { sessionId: 'session', scopeId: 'personal', status: 'active', packId: 'personal_operator', backend: 'hermes' };
  const service = registerPresentationCompanion({ router: { get: (key, fn) => { routes[key] = fn; }, post() {} },
    conversations: { getSession: async () => session }, envelope: (_, value) => value });
  t.after(() => service.close());
  const args = { session, turnId: 'one', body: { channel: 'voice', presentationCompanion: true }, text: 'Juste en dessous' };
  for (const extra of [{ ephemeral: true }, { scopeId: 'family' }, { agentId: 'specialist' }, { backend: 'openclaw' }])
    assert.equal(service.beginLocal({ ...args, session: { ...session, ...extra } }), null);
  assert.equal(service.beginLocal({ ...args, body: { ...args.body, channel: 'text' } }), null);
  service.beginLocal(args).committed(reply());
  await tick();
  const data = await Object.values(routes)[0]({ params: { sessionId: 'session', turnId: 'one' } }, { set() {} });
  assert.equal(data.layout.mode, 'stack');
});

test('Nerve Center separates configured voice priority, actual prerequisites and optional history', () => {
  const { report } = require('../../../../shared/configReport');
  const window = {};
  require('node:vm').runInNewContext(require('node:fs').readFileSync(
    require.resolve('../../../public/js/nerve-settings-catalog'), 'utf8'), { window });
  const priority = 'HOUSEHOLD_HERMES_VOICE_PRIORITY';
  const rows = (extra = {}, policy = {}, history = true) => {
    const env = { [priority]: 'true', HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'true',
      HOUSEHOLD_SPOKEN_RELAY_HOST: 'hidden-host', ...extra };
    const list = window.NerveSettingsCatalog.build({ policy: { personal: 'hermes', explicit: true, ...policy },
      scopes: [{ name: 'nestor', fields: [{ key: 'historyContext', value: history }] }] }, [report('core', env)]);
    assert.doesNotMatch(JSON.stringify(list), /hidden-host/);
    return Object.fromEntries(list.map(item => [item.key, item]));
  };
  assert.equal(rows()[priority].state, 'Utilisable');
  assert.equal(rows().historyContext.state, 'Partiel');
  assert.equal(rows({}, {}, false).historyContext.state, 'Inactif');
  assert.equal(rows({ [priority]: undefined })[priority].state, 'Inactif');
  assert.equal(rows({ HOUSEHOLD_CONVERSATION_RELAY_ENABLED: 'false' })[priority].state, 'Inactif');
  assert.equal(rows({ HOUSEHOLD_SPOKEN_RELAY_HOST: '' })[priority].state, 'Inactif');
  assert.equal(rows({}, { explicit: false })[priority].state, 'Inactif');
  assert.equal(rows({}, { local: true }).presentationCompanion.state, 'Inactif');
  assert.equal(rows().presentationCompanion.state, 'Partiel');
});
