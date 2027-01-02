'use strict';

// Offline control vs the native transport. No credentials, inputs, live tools,
// persistence or network. An altered receipt must fail in both arms.
const assert = require('node:assert/strict');
const { createHermesTransport } = require('../src/services/conversations/hermesTransport');
const { createReplyChannels } = require('../src/services/voice/replyChannels');
const { localPresentation } = require('../src/services/conversations/localPresentation');
const { captureWritten } = require('../src/services/conversations/writtenPresentation');
const { Conversation } = require('../public/js/voice/browser-conversation');
const { setImmediate: tick } = require('node:timers/promises');

function project(text) {
  const channels = createReplyChannels();
  channels.push(text);
  return channels.end();
}

async function trial({ output, sent, mismatch }) {
  let calls = 0, observed = '';
  const runId = 'run_offline';
  const session = { packId: 'personal_operator', sessionId: 'offline', scopeId: 'personal' };
  const run = createHermesTransport({ env: { HOUSEHOLD_HERMES_URL: 'http://synthetic.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture' },
    persist: async () => {}, fetchImpl: async (url, options) => {
      if (options.method === 'POST') { calls++; return Response.json({ run_id: runId }); }
      if (url.endsWith('/events')) return new Response(Array.from(sent, delta =>
        'data: ' + JSON.stringify({ event: 'message.delta', run_id: runId, delta }) + '\n\n').join(''));
      return Response.json({ status: 'completed', completed: true, output, run_id: runId });
    } });
  const request = { session, channel: 'voice', turnId: 'offline', text: 'Essai fictif.', onDelta: d => { observed += d; } };
  if (mismatch) {
    await assert.rejects(run(request), { code: 'HERMES_OUTPUT_MISMATCH' });
    await assert.rejects(run(request), { code: 'HERMES_OUTPUT_MISMATCH' });
    assert.equal(observed, sent);
  } else {
    await run(request);
    assert.equal(observed, output);
    assert.deepEqual(project(observed), project(output));
  }
  assert.equal(calls, 1);
  return session.hermesRuntime.deliveryComparison;
}

async function split(text) {
  const cuts = new Set([0, 1, text.indexOf('<show'), text.indexOf('<show') + 3, text.indexOf('</show>') + 4,
    text.lastIndexOf('<show') + 1, text.length - 1, text.length]);
  const results = { prefixes: cuts.size, streamOnlyComplete: 0, reconciledComplete: 0, refused: 0, extraSubmissions: 0 };
  for (const n of cuts) {
    const sent = text.slice(0, n);
    if (JSON.stringify(project(sent)) === JSON.stringify(project(text))) results.streamOnlyComplete++;
    await trial({ output: text, sent });
    results.reconciledComplete++;
  }
  for (const [sent, sameSpeech] of [[text.replace(/^./, 'Z'), false], [text.replace('Lampe', 'Livre'), true],
    [text.replace('\n', '\n\n'), true]]) {
    const verdict = await trial({ sent, output: text, mismatch: true });
    assert.equal(verdict.sameSpeech, sameSpeech);
    assert.equal(verdict.sameDisplay, !sameSpeech);
    results.refused++;
  }
  return results;
}

// The browser loop accepts a second utterance while a real local decision
// callback is held. This measures software dispatch after a synthetic signal.
async function interrupt(output) {
  let hear, beginSpeech, release, started, calls = 0, stopped;
  const projected = project(output);
  const audio = { canInterrupt: true, listen(fn, onSpeech) { hear = fn; beginSpeech = onSpeech; },
    quiet() {}, close() {}, async play() {} };
  const visual = localPresentation({ now: Date.now, schedule: fn => { release = fn; } });
  const conversation = new Conversation({
    openAudio: async () => audio, createSession: async () => ({ sessionId: 'demo' }), message() {},
    transcribe: async () => calls ? 'Attends, on change de plan' : 'Montre la liste',
    interrupt: async () => { stopped = performance.now(); visual.stop(); },
    synthesize: async reply => reply.text,
    turn(_session, _text, signal) {
      if (++calls === 2) { started = performance.now(); return { text: 'D’accord.' }; }
      visual.commit({ ...captureWritten({ draft: projected.written, traceId: 'one' }),
        traceId: 'one', display: projected.display, outcome: 'completed' });
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    }
  });
  try {
    await conversation.start({ language: 'fr', interruption: true });
    const first = hear(new Blob(['fixture'])); await tick();
    assert.equal(typeof release, 'function');
    const start = performance.now();
    beginSpeech(); await hear(new Blob(['fixture'])); await first;
    release(); assert.equal(visual.read().layout, null); assert.equal(calls, 2);
    assert.ok(started >= stopped && stopped >= start);
    return { interruptMs: stopped - start, nextTurnMs: started - start };
  } finally { conversation.stop(); }
}

// Closed synthetic controls. No caller-supplied data, generated claims, or
// live speech. A completed receipt alone cannot attest to a correct decision.
async function fidelity() {
  const { stage } = require('../surfaces/household/public/reply-overview');
  const groups = {
    search: { name: 'Cèdre', old: 14, minutes: 7, limit: 9, pack: ['Lampe', 'Tuque', 'Livre'], removed: 1 },
    holdout: { name: 'Rive', old: 6, minutes: 13, limit: 10, pack: ['Jumelles', 'Gants', 'Eau'], removed: 0 }
  };
  const report = { contract: 'agentx.voice-fidelity/v1', synthetic: true };
  for (const [split, item] of Object.entries(groups)) {
    const { name, old, minutes, limit, pack, removed } = item;
    const decision = minutes <= limit ? 'Oui.' : 'Non.';
    const duration = name + ', ' + minutes + ' min';
    const remaining = pack.filter((_, i) => i !== removed);
    const list = items => items.map(word => '- ' + word).join('\n');
    const text = '<show kind="text">' + duration + '</show>';
    const bag = '<show kind="list">' + list(remaining) + '</show>';
    const correct = decision + ' ' + text + bag;
    const results = { completed: 0, accepted: 0, rejected: [], divergentReceipts: 0 };
    for (const [fault, output] of [
      ['none', correct],
      ['decision', correct.replace(decision, decision === 'Oui.' ? 'Non.' : 'Oui.')],
      ['duration', correct.replace(duration, name + ', ' + old + ' min')],
      ['removal', correct.replace(list(remaining), list(pack))],
      ['order', decision + ' ' + bag + text],
      ['omission', correct.replace(bag, '')]
    ]) {
      await trial({ sent: output.slice(0, -3), output });
      results.completed++;
      const { say, written, display } = project(output);
      const cards = [];
      const pending = stage(true, block => cards.push([block.kind, block.body]));
      for (const block of display) assert.equal(pending.hold(block), true);
      assert.equal(cards.length, 0);
      assert.equal(pending.publish({ ...captureWritten({ draft: written, traceId: split }),
        traceId: split, display, outcome: 'completed' }), true);
      const valid = say === decision && cards.length === 2 && cards[0][0] === 'text'
        && cards[0][1] === duration && cards[1][0] === 'list' && cards[1][1] === list(remaining);
      assert.equal(valid, fault === 'none', split + '/' + fault);
      if (valid) results.accepted++;
      else results.rejected.push(fault);
    }
    await trial({ sent: correct.replace(list(remaining), list(pack)), output: correct, mismatch: true });
    results.divergentReceipts++;
    report[split] = results;
  }
  return report;
}

async function evaluate() {
  const search = 'On y va. <show kind="list" title="Sac">- Lampe\n- Tuque</show><show kind="text">Départ à huit heures.</show>';
  const holdout = 'C’est réglé. <show kind="text">Clairière, huit minutes.</show><show kind="list">- Lampe\n- Jumelles</show>';
  const cpu = process.cpuUsage();
  const results = { search: await split(search), holdout: await split(holdout) };
  const samples = [];
  for (let i = 0; i < 20; i++) samples.push(await interrupt(holdout));
  const median = field => {
    const a = samples.map(row => row[field]).sort((x, y) => x - y);
    return (a[9] + a[10]) / 2;
  };
  return { contract: 'agentx.voice-delivery-study/v1', synthetic: true, ...results,
    interruption: { samples: samples.length, interruptMedianMs: median('interruptMs'), nextTurnMedianMs: median('nextTurnMs') },
    cpuMicroseconds: process.cpuUsage(cpu), peakProcessKiB: process.resourceUsage().maxRSS };
}

if (require.main === module) (process.argv.includes('--fidelity') ? fidelity() : evaluate()).then(result => console.log(JSON.stringify(result))).catch(error => {
  console.error(error); process.exitCode = 1;
});
module.exports = { evaluate, fidelity };
