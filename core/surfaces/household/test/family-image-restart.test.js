'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const request = require('supertest');
const { createConversationImages, scopeFor } = require('../conversation-images');
const { harness } = require('./fixtures/persona-journey.cjs');

test('Family keeps talking through an image outage and resumes only the original drawing', { timeout: 5000 }, async () => {
  const id = '12345678-1234-4123-8123-123456789abc';
  const admissions = [], reads = [];
  let operation, unavailable = false;
  const service = {
    status: () => ({ configured: true, conversationProfile: { id: 'quick', width: 768, height: 768 } }),
    async accept(body, options) {
      admissions.push({ key: body.actionKey, scope: options.conversation });
      operation = { id, state: 'queued', runtimeRestored: false };
      return operation;
    },
    async listForConversation(scope) {
      reads.push(scope);
      if (unavailable) throw new Error('Image receipts unavailable');
      return operation ? [operation] : [];
    },
    async getForConversation(operationId, scope) {
      return (await this.listForConversation(scope)).find(row => row.id === operationId);
    }
  };
  const images = {};
  const family = { packId: 'kidx_nestor', backend: 'agentx' };
  const first = harness({ ...family, conversationImages: images,
    response: 'Je prépare ton dessin. <show kind="image" source="draw" title="Voilier">Un voilier sur un lac.</show>' });
  const conversations = first.conversations;
  Object.assign(images, createConversationImages({ conversations, service }));
  const drawing = await first.turn('Dessine un voilier.', 'text');
  const card = drawing.display[0];
  assert.equal(card.operation.id, id);
  assert.equal(card.operation.state, 'queued');
  assert.deepEqual(admissions[0].scope, scopeFor(first.session));
  assert.match(admissions[0].key, /^household:[a-f0-9]{64}$/);

  // Rebuild both handlers without their in-memory state. Only the conversation
  // store and the image receipt survive the simulated restart.
  unavailable = true;
  const resumed = createConversationImages({ conversations, service });
  const answer = 'Les nuages contiennent de minuscules gouttes.';
  const next = harness({ ...family, conversationStore: conversations, conversationImages: resumed, response: answer });
  const app = express(), router = express.Router();
  resumed.register(router);
  app.use('/api/voice-personas', router);
  const path = card.operation.statusUrl;
  await request(app).get(path).expect(503);
  const followup = await next.turn('Explique-moi les nuages.', 'text');
  assert.equal(followup.reply.text, answer);
  assert.match(next.sent[0].request, /Current image state could not be verified/);
  const history = next.sent[0].messages.filter(message => message.role === 'assistant');
  assert.equal(history.length, 1);
  assert.ok(history[0].content.includes(id));
  assert.doesNotMatch(history[0].content, /source="draw"/);

  unavailable = false;
  operation = { ...operation, state: 'unknown' };
  const question = 'Mon dessin est-il prêt ?';
  assert.match((await next.turn(question, 'text')).reply.text, /pas confirmée/);
  await request(app).get(path + '/image').expect(409);
  operation = { ...operation, state: 'completed', runtimeRestored: true, artifact: { sha256: 'a'.repeat(64) } };
  assert.match((await next.turn(question, 'text')).reply.text, /est prêt/);
  const { body } = await request(app).get(path).expect(200);
  assert.equal(body.operation.id, id);
  assert.equal(body.operation.artifact.url, card.operation.statusUrl + '/image');
  assert.equal(next.sent.length, 1);
  assert.equal(first.turns.length, 4);
  for (const turn of first.turns) assert.equal(turn.sessionId, first.session.sessionId);
  assert.deepEqual(first.turns.flatMap(turn => turn.display || []).map(block => block.operation.id), [id]);
  for (const scope of reads) assert.deepEqual(scope, scopeFor(first.session));
  assert.equal(admissions.length, 1);
});
