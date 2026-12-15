const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, template, turnTimingRows } = require('../../../public/js/voice/voice-workshop-view');

test('STT-only diagnostics never present the adapter bookkeeping as brain execution', () => {
  const view = describe({ phase:'thinking',hasAudio:true,recognition:{text:'Bonjour'} });
  assert.equal(view.response,'Hors de cet essai');
  assert.equal(view.tones.response,'off');
  assert.equal(view.title,'Transcription reçue.');
});
test('voice metadata and scheduling do not attest completed or audible playback', () => {
  const idle = describe({ receipt:{provider:'voxcpm',voice:'test'} });
  assert.equal(idle.voice,'À essayer');
  const scheduled = describe({ speech:'scheduled' });
  assert.equal(scheduled.voice,'Lecture programmée');
  assert.equal(scheduled.tones.voice,'active');
  assert.equal(scheduled.active,true);
  assert.equal(describe({speech:'done'}).tones.voice,'complete');
});
test('Stop and an unavailable player remain distinct from successful completion', () => {
  for (const speech of ['stopped','error']) {
    const view = describe({ speech });
    assert.equal(view.tones.voice,'caution');
    assert.equal(view.active,false);
    assert.notEqual(view.title,'Lecture terminée');
  }
});
test('an attached conversation displays only its observed phase and keeps other work unclaimed', () => {
  const thinking = describe({ phase:'thinking',embedded:true,hasAudio:true });
  assert.equal(thinking.response,'En cours');
  const paused = describe({ phase:'paused',embedded:true });
  assert.equal(paused.response,'Suivi de l’échange');
  assert.equal(paused.tones.response,'idle');
  assert.equal(paused.active,false);
  assert.equal(paused.capture,'Au repos');
});
test('a failed recognition stays distinct from successful words and leaves capture at rest for review', () => {
  const failed = describe({ phase:'reviewing',hasAudio:true,recognitionFailed:true });
  assert.equal(failed.title,'Transcription indisponible.');
  assert.equal(failed.recognition,'Indisponible');
  assert.equal(failed.tones.recognition,'caution');
  assert.equal(failed.capture,'Au repos');
  assert.equal(failed.active,false);
  const recovered = describe({phase:'listening',hasAudio:true,recognition:{text:'Bonjour'}});
  assert.equal(recovered.recognition,'Reçue');
  assert.equal(recovered.tones.recognition,'complete');
});


test('the conversation tab links to the model bench without carrying conversation content', () => {
  for (const scope of ['personal','family','reading','playground']) {
    for (const embedded of [false,true]) {
      const panel = template(scope, embedded).split('data-panel="conversation"')[1].split('data-panel="settings"')[0];
      assert.match(panel, /href="\/playground#chatBench">Comparer les modèles, les consignes et les outils/);
      assert.equal(panel.includes('data-role="turnTimingRows"'), embedded);
    }
  }
});

test('attached turns show available canonical durations and label the reply signal as estimated', () => {
  const { summarizeTimings } = require('../../../public/js/voice/voice-timeline');
  const partial = summarizeTimings({ silenceMs: 920, sttDone: 0, requestSent: 3, firstDelta: 403 });
  const rows = turnTimingRows(partial);
  assert.ok(rows.some(([label, value]) => label === 'Demande → premier texte de réponse' && value === '400 ms'));
  assert.ok(rows.some(([,value]) => value === '0 ms'));
  assert.ok(!rows.some(([label]) => label.includes('premier signal de réponse')));
  const full = turnTimingRows(summarizeTimings({silenceMs: 420, firstSignalOutput: 380}));
  assert.deepEqual(full[0], ['Dernière parole détectée → premier signal de réponse (estimé)', '800 ms']);
  assert.deepEqual(turnTimingRows({}), []);
});
