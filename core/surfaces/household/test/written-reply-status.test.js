'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const WrittenReply = require('../public/written-reply');
require('../public/journal-display');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.ownerDocument = document;
    this.dataset = {};
    this.children = [];
  }
  append(...nodes) { this.children.push(...nodes); }
  prepend(node) { this.children.unshift(node); }
  replaceChildren() { this.children = []; }
  setAttribute(name, value) { this[name] = value; }
  removeAttribute(name) { delete this[name]; }
  querySelector(selector) { return this.children.find(child => child.tag === selector || '.' + child.className === selector); }
  querySelectorAll() { return this.children.filter(child => child.className === 'conversation-message assistant' && child.dataset.turn); }
}
const document = { createElement: tag => new Element(tag) };
const answer = (status = 'complete') => ({ written: { version: 1, status, segments: [{ kind: 'text', text: 'Sample.' }] } });
const journal = (turn, language) => globalThis.JournalDisplay.row(turn, { esc: String, language });
const window = {};
vm.runInNewContext(fs.readFileSync(require.resolve('../public/member-reply'), 'utf8'), { window, WrittenReply, document });

for (const [language, complete, partial, failure, interruption] of [
  ['fr', 'Réponse complète', 'Réponse partielle', 'Échec de la réponse', 'Lecture interrompue'],
  ['en', 'Complete answer', 'Partial answer', 'Response failed', 'Playback interrupted']
]) {
  test(`transcript and journal distinguish incomplete content from stopped playback (${language})`, () => {
    const missing = answer();
    missing.written.segments.push({ kind: 'display', blockId: 'block' });
    for (const turn of [answer('partial'), missing, { ...missing, display: [{ id: 'block', kind: 'text', partial: true }] }]) {
      const row = new Element('div');
      WrittenReply.render(row, turn, { language });
      WrittenReply.interrupt(row, language);
      assert.equal(row.dataset.interrupted, undefined);
      const view = row.querySelector('.written-reply');
      assert.equal(view.querySelector('summary').textContent, partial);
      assert.equal(view.querySelector('.written-reply-status').textContent, '');
      assert.ok(journal(turn, language).includes('<summary>' + partial + '</summary>'));
      const saved = { ...answer(), interrupted: true };
      WrittenReply.render(row, saved, { language });
      assert.equal(view.querySelector('summary').textContent, complete);
      assert.ok(view.querySelector('.written-reply-status').textContent.startsWith(interruption));
      assert.ok(journal({ ...answer(), voiceTimings: { playbackOutcome: 'user_paused' } }, language).includes(interruption));
      assert.equal(WrittenReply.render(row, answer('partial'), { language }), false);
      assert.equal(view.querySelector('summary').textContent, complete);
    }
  });

  test(`failed answers have one status even without a written source (${language})`, () => {
    for (const turn of [answer(), answer('partial'), {}]) {
      const row = new Element('div');
      const failed = { ...turn, outcome: 'failed', interrupted: true, speechLanguage: language };
      row.dataset.interrupted = 'true';
      for (let i = 0; i < 2; i++) WrittenReply.render(row, failed, { language });
      assert.equal(row.dataset.outcome, 'failed');
      assert.equal(row.dataset.interrupted, undefined);
      assert.equal(row.children.length, 1);
      if (turn.written) {
        const view = row.querySelector('.written-reply');
        assert.equal(view.querySelector('summary').textContent, failure);
        assert.equal(view.querySelector('.written-reply-status').textContent, '');
        assert.equal(view.querySelector('.written-reply-body').textContent, 'Sample.');
      } else assert.equal(row.querySelector('.written-reply-status').textContent, failure);
      const html = journal(failed);
      assert.equal(html.split(failure).length, 2);
      assert.ok(!html.includes(complete) && !html.includes(partial));
    }
  });

  test(`a failed background answer updates its own fragment or shows one localized notice (${language})`, async () => {
    const transcript = new Element('div'), status = new Element('span');
    const session = { sessionId: 'test', persona: { name: 'Alex' } };
    const follow = window.followConversationMember({
      transcript, status, sessionBase: '/sessions', language: { value: language }, getConversation: () => ({ session }),
      api: async url => ({ work: { turnId: url.split('turn=')[1], status: 'failed', error: 'internal detail' } })
    });
    const fragment = new Element('div');
    fragment.className = 'conversation-message assistant';
    fragment.dataset.turn = 'first';
    WrittenReply.render(fragment, answer('partial'), { language });
    transcript.append(fragment);
    await follow(session, 'first');
    assert.equal(transcript.children.length, 1);
    const view = fragment.querySelector('.written-reply');
    assert.equal(view.querySelector('summary').textContent, failure);
    assert.equal(view.querySelector('.written-reply-body').textContent, 'Sample.');
    await follow(session, 'second');
    assert.equal(transcript.children.length, 2);
    assert.equal(transcript.children[1].textContent, language === 'fr'
      ? 'Alex n’a pas pu terminer sa réponse.' : 'Alex could not finish the answer.');
    assert.equal(status.textContent, '');
  });
}

test('a background answer completes its original fragment once and preserves newer voice status', async () => {
  const transcript = new Element('div'), status = new Element('span'), session = { sessionId: 'test' };
  const fragment = new Element('div');
  fragment.className = 'conversation-message assistant';
  fragment.dataset.turn = 'original';
  WrittenReply.render(fragment, answer('partial'));
  transcript.append(fragment);
  const spoken = [];
  const conversation = { session, interject: async (reply, options) => {
    spoken.push(reply.text); options.onScheduled(); return true;
  } };
  const follow = window.followConversationMember({
    transcript, status, sessionBase: '/sessions', language: { value: 'fr' }, getConversation: () => conversation,
    api: async () => {
      status.textContent = 'Écoute ouverte';
      return { work: { turnId: 'original', status: 'answered', reply: { text: 'Sample.', ...answer() } } };
    }
  });
  await follow(session, 'original');
  await follow(session, 'original');
  assert.equal(transcript.children.length, 1);
  assert.equal(fragment.querySelector('.written-reply').querySelector('summary').textContent, 'Réponse complète');
  assert.equal(status.textContent, 'Écoute ouverte');
  assert.deepEqual(spoken, ['Sample.']);
});

test('a foreign or stale background reply never reaches display or playback', async () => {
  const transcript = new Element('div'), status = new Element('span'), session = { sessionId: 'test' };
  const fragment = new Element('div');
  fragment.className = 'conversation-message assistant';
  fragment.dataset.turn = 'expected';
  WrittenReply.render(fragment, { written: { ...answer().written, revision: 2 } });
  transcript.append(fragment);
  for (const turnId of ['other', 'expected']) {
    const follow = window.followConversationMember({
      transcript, status, sessionBase: '/sessions', language: { value: 'fr' }, show: () => assert.fail('display'),
      getConversation: () => ({ session, interject: () => assert.fail('playback') }),
      api: async () => ({ work: { turnId, status: 'answered', reply: { text: 'Stale.', display: [{}],
        written: { ...answer().written, revision: turnId === 'other' ? 3 : 1 } } } })
    });
    await follow(session, 'expected');
    assert.equal(fragment.dataset.spoken, undefined);
    assert.equal(fragment._writtenTurn.written.revision, 2);
    assert.equal(status.textContent, '');
  }
});
