'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { harness } = require('./fixtures/persona-journey.cjs');
const { createScreenServices } = require('../screen-services');

const tool = 'family_read_screen';
const topic = 'Pourquoi les saisons changent-elles ?';
const selectionQuestion = 'Et celui-là, à quoi sert-il ?';
const changesQuestion = 'Qu’est-ce qui a changé depuis le tour précédent ?';
const narration = 'Un détail synthétique de la narration affichée. '.repeat(35) + 'Fin de la lecture de contrôle.';

function renderSeries() {
  const id = 'test-' + randomUUID(), instance = randomUUID();
  const mountedAt = new Date(Date.now() - 1000).toISOString();
  let sequence = 0;
  return (node, description) => {
    sequence++;
    const selected = { id: node, label: node.toUpperCase(), description };
    return [{ contract: 'agentx.presentation/v1', id, revision: String(sequence), kind: 'page',
      page: 'ecosystem', status: 'visible', title: 'Écosystème',
      observation: { application: 'ecosystem', presentationId: id, instance, sequence,
        version: 'a'.repeat(64), documentRevision: 1, snapshot: '2030-01-02', mountedAt,
        observedAt: new Date().toISOString(), tour: { script: 'memory', index: 0, count: 1, kind: 'node',
          label: 'Composant', title: selected.label, adhoc: 'node-' + node, playing: false },
        focus: [{ id: node, label: selected.label }], selection: selected, narration, narrationComplete: true } }];
  };
}

function family(sessionId, options = {}) {
  const replies = [];
  const h = harness({ packId: 'kidx_nestor', backend: 'agentx', kitchenTimer: {},
    screenPages: createScreenServices({ env: {}, services: [] }), ...options,
    response: body => {
      const last = body.messages.at(-1);
      if (last.role === 'tool') {
        replies.push(JSON.parse(last.content));
        return 'Réponse synthétique.';
      }
      const section = last.content.endsWith(selectionQuestion) ? 'selection'
        : last.content.endsWith(changesQuestion) ? 'changes' : null;
      if (!section) return 'Réponse synthétique.';
      return { message: { tool_calls: [{ function: { name: tool, arguments: { section } } }] } };
    } });
  h.session.sessionId = sessionId;
  return { ...h, replies };
}

test('Family voice with a rendered page sends a summary and resolves a deictic request through a scoped tool call', async () => {
  const h = family('family-screen-flow');
  const render = renderSeries();
  const description = 'Le relais transmet les messages au collecteur.';
  const screen = render('relai', description);
  await h.turn(topic, 'voice', { screen });
  assert.equal(h.sent.length, 1);
  assert.ok(h.sent[0].tools.some(t => t.function.name === tool));
  const prompt = JSON.stringify(h.sent[0].messages);
  assert.ok(!prompt.includes(description));
  assert.doesNotMatch(prompt, /Fin de la lecture de contrôle/);
  assert.equal(h.turns[0].presentationContext.read.narration, narration);
  assert.equal(h.replies.length, 0);

  const response = await h.turn(selectionQuestion, 'voice', { screen });
  assert.equal(h.sent.length, 3);
  assert.deepEqual(response.tools.receipts.map(r => [r.tool, r.status]), [[tool, 'completed']]);
  assert.equal(h.replies.length, 1);
  assert.equal(h.replies[0].source, 'graphysx.ecosystem');
  assert.equal(h.replies[0].selection.id, 'relai');
  assert.equal(h.replies[0].selection.description, description);
  assert.doesNotMatch(JSON.stringify(h.sent[1].messages), /Fin de la lecture de contrôle/);
});

test('the voice comparison uses the prior selection of this Family conversation only', async () => {
  const h = family('family-screen-first');
  const render = renderSeries();
  await h.turn(topic, 'voice', { screen: render('collecteur', 'Le collecteur range les échantillons.') });
  const response = await h.turn(changesQuestion, 'voice', { screen: render('archive', 'L’archive conserve les copies.') });
  assert.deepEqual(response.tools.receipts.map(r => [r.tool, r.status]), [[tool, 'completed']]);
  const selectionDelta = h.replies[0].changed.find(change => change.path.join('.') === 'selection.id');
  assert.deepEqual(selectionDelta, { path: ['selection', 'id'], before: 'collecteur', after: 'archive' });

  await h.turn(topic, 'voice', { screen: [] });
  const clear = await h.turn(changesQuestion, 'voice', { screen: render('archive', 'L’archive conserve les copies.') });
  assert.deepEqual(clear.tools.receipts.map(r => [r.tool, r.status]), [[tool, 'unavailable']]);
  assert.deepEqual(h.replies.at(-1), { status: 'unavailable', reason: 'no_previous_visible_observation' });

  const other = family('family-screen-second');
  const queries = [];
  other.conversations.listTurns = async query => {
    queries.push(query);
    return h.turns.filter(row => row.sessionId === query.sessionId && row.packId === query.packId && row.scopeId === query.scopeId);
  };
  const isolated = await other.turn(changesQuestion, 'voice', { screen: renderSeries()('ondulation', 'Ce capteur relève les vagues.') });
  assert.ok(queries.some(query => query.sessionId === other.session.sessionId && query.packId === 'kidx_nestor' && query.scopeId === 'family'));
  assert.equal(other.replies.length, 1);
  assert.deepEqual(isolated.tools.receipts.map(r => [r.tool, r.status]), [[tool, 'unavailable']]);
  assert.deepEqual(other.replies[0], { status: 'unavailable', reason: 'no_previous_visible_observation' });
});

test('disabling Family history makes an earlier observation unavailable to the screen comparison', async () => {
  const h = family('family-screen-history-off', {
    preferencesFor: () => ({ read: async () => ({ values: { historyContext: false } }) })
  });
  const render = renderSeries();
  await h.turn(topic, 'voice', { screen: render('collecteur', 'Le collecteur range les échantillons.') });
  assert.equal(h.turns[0].presentationContext.selection.id, 'collecteur');
  const response = await h.turn(changesQuestion, 'voice', { screen: render('archive', 'L’archive conserve les copies.') });
  assert.deepEqual(response.tools.receipts.map(r => [r.tool, r.status]), [[tool, 'unavailable']]);
  assert.deepEqual(h.replies[0], { status: 'unavailable', reason: 'no_previous_visible_observation' });
});

test('typed Family turns retain their full current screen observation', async () => {
  const h = family('family-screen-text');
  const render = renderSeries();
  await h.turn(topic, 'text', { screen: render('relai', 'Le relais transmet les messages.') });
  assert.ok(h.sent[0].request.includes(narration));
});
