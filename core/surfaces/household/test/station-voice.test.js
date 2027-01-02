'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { address, create, wanted } = require('../public/station-voice.js');

function page() {
  const events = new EventTarget(), clicks = [];
  const nodes = { conversationStart: { hidden: true, disabled: true, click: () => clicks.push('start') }, conversationStatus: { textContent: ' Getting ready… ' } };
  const voice = create({ documentRef: { getElementById: id => nodes[id] || null }, eventTarget: events });
  const say = (state, sample) => events.dispatchEvent(Object.assign(new Event('persona-presence'), { detail: { state, sample } }));
  return { voice, nodes, clicks, say };
}

test('only the framed personal page with view=station serves the station', () => {
  const at = (pathname, search) => ({ pathname, search });
  assert.equal(wanted(at('/dad', '?view=station'), true), true);
  assert.equal(wanted(at('/dad/', '?view=station'), true), true);
  for (const [location, framed] of [[at('/dad', '?view=station'), false], [at('/dad', ''), true], [at('/dad', '?view=screen'), true],
    [at('/panel', '?view=station'), true], [at('/dad/day', '?view=station'), true]]) assert.equal(wanted(location, framed), false);
});

test('the station presses the page button, and only when it can answer', () => {
  const { voice, nodes, clicks, say } = page();
  assert.deepEqual(voice.read(), { ready: false, state: 'idle', active: false, asleep: false, input: 0, speech: 0, words: 'Getting ready…' });
  assert.equal(voice.start(), false); assert.equal(voice.pause(), false); assert.deepEqual(clicks, []);
  nodes.conversationStart.hidden = false; nodes.conversationStart.disabled = false; say('idle');
  assert.equal(voice.read().ready, true);
  assert.equal(voice.pause(), false, 'nothing to pause');
  assert.equal(voice.start(), true); say('listening');
  assert.equal(voice.start(), false, 'a second press must not pause it');
  assert.equal(voice.pause(), true); say('paused');
  assert.equal(voice.read().active, false);
  assert.deepEqual(clicks, ['start', 'start']);
});

test('the picture on show is read from the board, and a web one goes through Core', () => {
  const origin = 'https://core.example.test', own = '/api/voice-personas/private/visuals/file?source=photos&path=a.jpg';
  assert.equal(address(origin + own, origin), own);
  assert.equal(address('https://images.example.test/a.png?x=1', origin), '/api/voice-personas/private/visuals/web?url=' + encodeURIComponent('https://images.example.test/a.png?x=1'));
  for (const src of ['http://images.example.test/a.png', 'javascript:alert(1)', 'data:image/png;base64,AA']) assert.equal(address(src, origin), '', src);
  const text = value => ({ textContent: value });
  let card = null;
  const voice = create({ eventTarget: new EventTarget(), documentRef: { getElementById: () => null, querySelector: () => card } });
  assert.equal(voice.picture(), null);
  card = { dataset: { presentationId: 'k1' }, querySelector: selector => ({ '.display-block-title': text(' Un castor '), 'p.display-block-note': text('Ton dessin prend forme…') })[selector] || null };
  assert.deepEqual(voice.picture(), { key: 'k1', title: 'Un castor', url: '', words: 'Ton dessin prend forme…' });
});

test('levels and sleep come from the conversation and survive a missing sampler', () => {
  const { voice, say } = page();
  say('speaking', { speech: () => ({ amplitude: 0.4 }), input: () => NaN, asleep: () => false });
  assert.equal(voice.read().speech, 0.4); assert.equal(voice.read().input, 0);
  say('listening', { speech: () => null, input: () => 0.2, asleep: () => true });
  assert.deepEqual([voice.read().speech, voice.read().input, voice.read().asleep], [0, 0.2, true]);
  say('listening'); assert.equal(voice.read().input, 0);
});

test('the bridge loads after what it turns off and before the page mounts', () => {
  const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8'), at = name => html.indexOf('/assets/household/' + name + '.js');
  for (const name of ['avatar-dock', 'nestor-ambient', 'nestor-frames', 'idle-photos', 'conversation-settings', 'conversation-page'])
    assert.ok(at(name) > 0 && at(name) < at('station-voice'), name);
  assert.ok(at('station-voice') < at('app'));
});
