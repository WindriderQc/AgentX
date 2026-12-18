'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { harness } = require('./fixtures/persona-journey.cjs');
const { Conversation } = require('../public/browser-conversation');

// Exercise the actual tool loop, NDJSON reply projection and browser speech
// queue. The model, display, microphone, TTS and audio sink are synthetic.
test('one repeated ArtX announcement reaches synthesis and playback once, then Family listens again', async t => {
  const line = 'Je prépare une illustration de deux ballons dans le ciel.';
  const call = { function: { name: 'artx_present', arguments: { mode: 'sky' } } };
  let selections = 0;
  const h = harness({
    packId: 'kidx_nestor', backend: 'agentx', validClientTurnId: id => id?.length === 36,
    artx: {
      activity() {}, observe: () => ({ status: 'unavailable' }),
      read: () => ({ status: 'available', current: { snapshotId: 'synthetic-snapshot' } }),
      present: async () => { selections++; return { state: 'selected' }; }
    },
    response: body => ({
      ok: true, metadata: {}, completion: Promise.resolve({ completed: true, terminalComplete: true }),
      stream: (async function* () {
        for (const content of line.match(/.{1,3}/gu)) yield JSON.stringify({ message: { content } }) + '\n';
        if (body.messages.at(-1).role === 'user') yield JSON.stringify({ message: { tool_calls: [call] } }) + '\n';
        yield '{"done":true}\n';
      })()
    })
  });
  const frames = [], synthesis = [], playback = [], states = [], messages = [];
  let capture, result;
  const audio = {
    listen(onUtterance) { capture = onUtterance; },
    quiet() {}, close() {},
    async play(packet, _signal, _interrupt, _gain, callbacks) {
      playback.push(packet.text);
      callbacks.onScheduled();
    }
  };
  const conversation = new Conversation({
    naturalFamilySpeech: true, holdingDelayMs: null,
    openAudio: async () => audio, createSession: async () => h.session,
    transcribe: async () => 'Un dessin de deux ballons, ce serait possible ?',
    async turn(session, text, _signal, onDelta, { turnId, inputChannel, onSayEnd }) {
      const res = {
        on() {}, removeListener() {}, status() { return this; }, set() { return this; },
        write(value) {
          this.headersSent = true;
          const frame = JSON.parse(value);
          frames.push(frame);
          if (frame.type === 'delta') onDelta(frame.delta, frame.language);
          if (['say_boundary', 'say_end'].includes(frame.type)) onSayEnd();
          if (frame.type === 'done') result = frame.data;
        },
        end() { this.writableEnded = true; }
      };
      await h.handle({ params: { sessionId: session.sessionId }, body: {
        text, turnId, channel: inputChannel, language: 'fr', stream: true, artx: { displayId: 'synthetic-canvas' }
      } }, res, 'child', { browser: true, packId: session.packId, modeId: session.modeId, scopeId: session.scopeId });
      assert.equal(res.failure, undefined);
      return result.reply;
    },
    async synthesize({ text }) { synthesis.push(text); return { text }; },
    message(role, text) { if (role === 'assistant') messages.push(text); }
  }, state => states.push(state));
  t.after(() => conversation.stop());
  await conversation.start({ language: 'fr' });
  const firstCapture = capture;
  await firstCapture(new Blob(['synthetic utterance']));
  assert.equal(selections, 1);
  assert.equal(h.sent.length, 2);
  assert.deepEqual(result.tools.receipts.map(row => [row.tool, row.status]), [['artx_present', 'completed']]);
  assert.equal(frames.filter(row => row.type === 'delta').map(row => row.delta).join(''), line);
  assert.equal(frames.filter(row => row.type === 'say_end').length, 1);
  assert.equal(h.turns[0].replyText, line);
  assert.equal(result.written.segments.map(row => row.text).join(''), line);
  assert.deepEqual(messages, [line]);
  assert.deepEqual(synthesis, [line]);
  assert.deepEqual(playback, [line]);
  assert.equal(states.filter(state => state === 'speaking').length, 1);
  assert.equal(conversation.state, 'listening');
  assert.notEqual(capture, firstCapture);
});
