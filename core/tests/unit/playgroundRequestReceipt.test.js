const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../../public/js/chat/playground-turn-receipt.js'), 'utf8');
const track = vm.runInNewContext(source.replace(/export function /g, 'function ') + '\ntrackPlaygroundRequest');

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
