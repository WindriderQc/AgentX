const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { comparisonRows } = require('../../public/js/chat/playground-comparison');
const read = file => fs.readFileSync(path.join(__dirname, '../../public/js/chat', file), 'utf8')
  .replace(/^import [^\n]+\n/gm, '').replace(/export function /g, 'function ');
const { track, buildRoutingInfo } = vm.runInNewContext(
  [read('chat-routing-info.js'), read('playground-turn-receipt.js'), '({ track: trackPlaygroundRequest, buildRoutingInfo })'].join('\n'), { URL });

test('keeps first visible text, native output and prompt evaluation on their own clocks', () => {
  let t = 100;
  const publish = jest.fn();
  const receipt = track({ payload: { clientTurnId:'chat', model:'auto', options:{temperature:0}, useRag:true },
    voice: { id:'speech' }, streaming:true }, () => t, publish);
  receipt.text(' ');
  t=800; receipt.text('Hello');
  t=900; receipt.text(' there');
  receipt.route({ model:'model-a', host:'host-a' });
  receipt.end('completed', { numCtx:4096, stats:{usage:{promptTokens:50,completionTokens:2},
    performance:{firstTokenMs:200,promptEvalDuration:50000000}} });
  receipt.end('failed');
  expect(publish).toHaveBeenCalledTimes(1);
  expect(publish.mock.calls[0][0]).toMatchObject({turnId:'speech',channel:'voice',model:'model-a',host:'host-a',
    effectiveContext:4096, settings:{temperature:0,useRag:true}, metrics:{firstTextMs:700,totalMs:800,firstNativeMs:200,
    promptEvalMs:50,tokensIn:50,tokensOut:2}});
});

test('a non-streamed or interrupted turn never invents a first token or an audio clock', () => {
  const publish=jest.fn();
  const receipt=track({payload:{clientTurnId:'abc', useRag:false},streaming:false},()=>10,publish);
  receipt.end('interrupted');
  expect(publish.mock.calls[0][0]).toMatchObject({turnId:'abc',status:'interrupted',channel:'text', metrics:{totalMs:0}});
  expect(Object.keys(publish.mock.calls[0][0].metrics)).toEqual(['totalMs']);
});

const target = 'openclaw:agent:fixture';

test.each([
  ['text', false, null],
  ['voice', true, null],
  ['text', true, { model: 'served-fixture', provider: 'provider-fixture' }],
  ['voice', false, { host: 'host-fixture' }],
  ['text', false, { model: 'served-fixture', host: 'host-fixture' }]
])('%s receipt and comparison use native observations (streaming %s, %j)', (channel, streaming, observed) => {
  const data = { model: target, target: 'openclaw', execution: { source: 'openclaw', mode: 'agent', agentId: 'fixture' },
    routing: { routedModel: 'route-label', routedHostUrl: 'gateway', routedHost: 'gateway' },
    executionReceipt: { source: 'openclaw', mode: 'agent', observed } };
  const expected = { model: observed?.model ?? null, host: observed?.host ?? null };
  expect(buildRoutingInfo(data)).toMatchObject({ ...expected, routedHost: null });
  const publish = jest.fn();
  const receipt = track({ payload: { clientTurnId: 'typed', model: target },
    voice: channel === 'voice' ? { id: 'spoken' } : undefined, streaming }, () => 1, publish);
  receipt.route({ model: 'preliminary-choice', host: 'gateway' });
  receipt.end('completed', data);
  const [published] = publish.mock.calls[0];
  expect(published).toMatchObject({ ...expected, channel, settings: { requestedTarget: target } });
  expect(published.settings).not.toHaveProperty('requestedModel');
  const rows = comparisonRows(published);
  for (const [title, value] of [['Requested target', target], ['Served model', expected.model ?? 'Inconnu'], ['Served host', expected.host ?? 'Inconnu']]) {
    expect(rows.find(row => row.title === title)).toMatchObject({ a: value, b: '—' });
  }
});

test('a lost native completion leaves both served fields unknown', () => {
  const publish = jest.fn();
  const receipt = track({ payload: { clientTurnId: 'lost', model: target }, streaming: true }, () => 1, publish);
  receipt.route({ model: target, host: 'openclaw' });
  receipt.end('interrupted');
  expect(publish.mock.calls[0][0]).toMatchObject({ status: 'interrupted', model: null, host: null });
});
