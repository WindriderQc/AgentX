'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { consultationTarget, readerPersonas } = require('../private-reader');
const { create } = require('../public/reader-presence');
const { speechFor } = require('../public/persona-presentation');

const env = { AGENTX_NETWORK_READER: 'observer',
  HOUSEHOLD_PERSONA_VOICES: JSON.stringify({ observer: 'voxcpm|reader', '*': 'voxcpm|principal' }),
  AGENTX_TEAM_HERMES_JSON: JSON.stringify({
    observer: { names: ['Observer', 'Test Reader'], expertise: 'inventory', profile: 'observer',
      access: 'read', token: 'fixture-only', url: 'http://reader.fixture' }
  }) };
const options = { env, session: { scopeId: 'personal', packId: 'personal_operator' }, ownerScreen: true, backend: 'hermes' };

test('only a registered reader in an explicit personal delegation is announced', () => {
  const text = 'Nestor, demande à Test Reader de vérifier.';
  for (const request of [text, 'Consulte Observer.', 'Nestor peux-tu demander à Observer de vérifier ?', 'Ask Observer for details.'])
    assert.equal(consultationTarget({ ...options, text: request }), 'Observer');
  for (const request of ['Observer, vérifie.', 'Qui est Observer ?', 'Demande à ObserverX', 'Ne consulte pas Observer.', 'Demande à un inconnu'])
    assert.equal(consultationTarget({ ...options, text: request }), null);
  for (const extra of [{ backend: 'agentx' }, { childSafe: true }, { ownerScreen: false }, { session: { ...options.session, ephemeral: true } }])
    assert.equal(consultationTarget({ ...options, text, ...extra }), null);
});

test('a direct reader has a scoped badge, avatar and voice, then returns to the session on clear', () => {
  const nodes = [], visuals = [];
  const host = { ownerDocument: { createElement() {
    const fields = { svg: { style: {} }, strong: {}, small: {} };
    return { dataset: {}, setAttribute() {}, querySelector: key => fields[key] };
  } }, after: n => nodes.push(n), prepend: n => nodes.push(n) };
  const view = create({ status: host, avatar: { sceneBar: host, setVisual: value => visuals.push(value) },
    baseVisual: () => ({ color: '#555555' }) });
  const [presentation] = readerPersonas(env);
  view.handle({ type: 'speaker', speaker: { agentId: 'observer' }, presentation }, 'fr', assert.fail);
  assert.equal(nodes.length, 2);
  for (const node of nodes) {
    assert.equal(node.hidden, false);
    assert.equal(node.querySelector('strong').textContent, 'Observer');
    assert.equal(node.querySelector('small').textContent, 'Test Reader');
  }
  assert.equal(speechFor(view.profile('observer'), 'fr').voice, 'reader');
  assert.equal(view.profile('main'), undefined);
  assert.equal(visuals[0].color, '#60b5ff');
  view.clear();
  assert.deepEqual(visuals.at(-1), { color: '#555555' });
  assert.ok(nodes.every(n => n.hidden));
  view.handle({ type: 'status', phase: 'consultation_requested', name: 'Observer' }, 'fr');
  assert.equal(nodes[0].querySelector('strong').textContent, 'Nestor');
  view.handle({ type: 'delta' }, 'fr');
  assert.ok(nodes.every(n => n.hidden));
});
