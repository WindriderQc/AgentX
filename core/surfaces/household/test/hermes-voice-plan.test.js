'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHermesTransport } = require('../../../src/services/conversations/hermesTransport');
const { HERMES_VOICE_STYLE } = require('../../../src/services/conversations/protectedSources');
const { Conversation } = require('../../../public/js/voice/browser-conversation');
const { createAnnouncements } = require('../public/agent-activity');
const { harness } = require('./fixtures/persona-journey.cjs');

const env = { HOUSEHOLD_HERMES_URL: 'http://hermes.invalid', HOUSEHOLD_HERMES_TOKEN: 'fixture', HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY: 'true' };
const plan = 'Je vais comparer les deux trajets pour trouver le plus court.';
const final = 'Le premier trajet est plus court.';
const details = '- Parc, vingt minutes\n- Centre, trente minutes';
const screen = '<show kind="list" title="Trajets">' + details + '</show>';
const question = 'Compare ces deux trajets.';

for (const streamed of [true, false]) {
  test('a ' + (streamed ? 'streamed' : 'standalone') + ' public plan reaches speech before tool completion and is heard once', async t => {
    const played = [], statuses = [], events = [], posts = [];
    const run_id = 'run_synthetic';
    let input, reader, receive, ready, showStart;
    const toolStarted = new Promise(resolve => { ready = resolve; });
    const summaryReady = new Promise(resolve => { showStart = resolve; });
    const send = event => reader.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ run_id, ...event }) + '\n\n'));
    const hermesClient = createHermesTransport({ env, persist: async () => {}, fetchImpl: async (url, init) => {
      if (url.endsWith('/v1/runs')) { posts.push(JSON.parse(init.body)); return Response.json({ run_id }); }
      if (!url.endsWith('/events')) return Response.json({ run_id, status: 'completed', output: final + screen });
      return new Response(new ReadableStream({ start(controller) {
        reader = controller;
        if (streamed) {
          send({ event: 'message.delta', delta: plan.slice(0, -4) });
          send({ event: 'message.delta', delta: plan.slice(-4) });
        }
        send({ event: 'message.interim', already_streamed: streamed, text: plan });
        send({ event: 'tool.started', tool: 'web_search' });
      } }));
    } });
    const j = harness({ packId: 'personal_operator', backend: 'hermes', conversationEnv: env, hermesClient });
    const audio = { listen(fn) { input = fn; }, quiet() {}, close() {}, async play(bytes) { played.push(bytes); } };
    const conversation = new Conversation({
      async createSession() { return j.session; }, async openAudio() { return audio; },
      async transcribe() { return question; }, message() {}, async synthesize(reply) { return reply.text; },
      async turn(session, text, signal, delta, { onSayEnd, onNotice }) {
        const announcements = createAnnouncements().begin(line => {
          statuses.push(line);
          if (line.spoken) onNotice(line.text);
        }, { signal, onInterim: onSayEnd });
        const res = { on() {}, removeListener() {}, status() { return this; }, set() { this.headersSent = true; },
          write(line) {
            const event = JSON.parse(line);
            events.push(event);
            announcements.update(event);
            if (event.type === 'delta') delta(event.delta, event.language);
            if (event.type === 'say_boundary') { onSayEnd(); showStart(); }
            if (event.type === 'say_end') onSayEnd();
            if (event.activity?.kind === 'tool') ready();
            if (event.type === 'done') receive = event.data.reply;
          }, end() { this.writableEnded = true; } };
        await j.handle({ params: { sessionId: session.sessionId }, body: { text, channel: 'voice', stream: true } }, res, 'private');
        announcements.end();
        return receive;
      }
    }, () => {});
    t.after(() => conversation.stop());
    await conversation.start({ language: 'fr' });
    const exchange = input(new Blob(['sample']));
    await Promise.race([toolStarted, exchange.then(() => assert.fail('Turn ended before tool start'))]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(posts, [{ input: [{ role: 'user', content: question }], instructions: HERMES_VOICE_STYLE }]);
    assert.match(HERMES_VOICE_STYLE, /before the first tool call/);
    assert.match(HERMES_VOICE_STYLE, /<show kind="text"/);
    assert.deepEqual(played, [plan]);
    assert.equal(statuses[0].spoken, false);
    const boundary = events.findIndex(e => e.activity?.kind === 'interim');
    assert.ok(boundary > 0 && boundary < events.findIndex(e => e.activity?.kind === 'tool'));
    assert.equal(events.slice(0, boundary).filter(e => e.type === 'delta').map(e => e.delta).join('').trim(), plan);
    assert.equal(events.some(e => ['say_end', 'done'].includes(e.type)), false);
    send({ event: 'tool.completed', tool: 'web_search' });
    send({ event: 'message.delta', delta: '\n\n' + final + '<sh' });
    send({ event: 'message.delta', delta: 'ow kind="list" title="Trajets">' });
    await Promise.race([summaryReady, exchange.then(() => assert.fail('Summary held until completion'))]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(played, [plan, final]);
    assert.equal(events.some(e => e.type === 'show'), false);
    send({ event: 'message.delta', delta: details + '</show>' });
    send({ event: 'run.completed' });
    reader.close();
    await exchange;
    assert.deepEqual(played, [plan, final]);
    assert.equal(j.turns.length, 1);
    assert.equal(j.turns[0].written.segments.map(s => s.text).join('').replace(/\s+/g, ' ').trim(), plan + ' ' + final);
    assert.equal(j.turns[0].display[0].body, details);
  });
}


test('actual Hermes voice endpoint sends old-style report details to display rather than synthesis', async () => {
  const report = '**Santé globale : dégradée.**\n**File :** une demande.\n**RAG :** détail à conserver.';
  const native = 'Core répond. <state>' + report + '</state>';
  const run_id = 'run_status_fixture';
  const hermesClient = createHermesTransport({env,persist:async()=>{},fetchImpl:async(url)=>{
    if (url.endsWith('/v1/runs')) return Response.json({run_id});
    if (!url.endsWith('/events')) return Response.json({run_id,status:'completed',output:native});
    const frames = [...native].map(delta=>({run_id,event:'message.delta',delta}));
    frames.push({run_id,event:'run.completed'});
    return new Response(frames.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
  }});
  const j = harness({packId:'personal_operator',backend:'hermes',conversationEnv:env,hermesClient});
  const events = [];
  const res = {on(){},removeListener(){},status(){return this;},set(){this.headersSent=true;},
    write(line){events.push(JSON.parse(line));},end(){this.writableEnded=true;}};
  await j.handle({params:{sessionId:j.session.sessionId},body:{text:'Fais un bilan complet.',channel:'voice',stream:true}},res,'private');
  const spoken = events.filter(e=>e.type==='delta').map(e=>e.delta).join('');
  assert.match(spoken,/Core répond/);
  assert.doesNotMatch(spoken,/étail à conserver|<state/);
  assert.equal(events.find(e=>e.type==='show')?.block.body,report);
  assert.equal(j.turns[0].display[0].body,report);
});
