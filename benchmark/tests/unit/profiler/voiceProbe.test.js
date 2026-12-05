'use strict';

jest.mock('../../../src/clients/ollamaClient', () => ({ generate: jest.fn(), listRunning: jest.fn() }));

const { generate, listRunning } = require('../../../src/clients/ollamaClient');
const { runVoiceProbe, summarizeVoice, _internal } = require('../../../src/services/profiler/voiceProbe');

// Like the real Ollama: the shared prefix with the previous request comes from
// the prompt cache, so only the new tail costs evaluation time.
function cachingOllama({ prefillTokPerSec = 2000, decodeTokPerSec = 50, cache = true, charsPerToken = 4.5 } = {}) {
  let previous = '';
  let numCtx = null;
  generate.mockImplementation(async (_host, body) => {
    numCtx = body.options.num_ctx;
    let shared = 0;
    if (cache) {
      while (shared < previous.length && shared < body.prompt.length && previous[shared] === body.prompt[shared]) shared += 1;
    }
    previous = body.prompt;
    const promptTokens = Math.round(body.prompt.length / charsPerToken);
    const evaluated = Math.max(1, promptTokens - Math.round(shared / charsPerToken));
    const evalCount = body.options.num_predict;
    return {
      done: true, response: '1 2 3', prompt_eval_count: promptTokens,
      prompt_eval_duration: (evaluated / prefillTokPerSec) * 1e9,
      eval_count: evalCount, eval_duration: (evalCount / decodeTokPerSec) * 1e9,
    };
  });
  listRunning.mockImplementation(async () => ({ models: [{ name: 'model-a', context_length: numCtx }] }));
}

beforeEach(() => {
  generate.mockReset();
  listRunning.mockReset();
});

describe('voice probe', () => {
  test('a cached standing prompt answers fast while the cold turn pays the full prefill', async () => {
    cachingOllama();
    const probe = await runVoiceProbe('http://gpu:11434', 'model-a', {
      safeNumCtx: 32768, sizes: [4096, 16384], repeats: 1,
    });
    const [small, large] = probe.sizes;
    expect(small.status).toBe('pass');
    expect(large.cacheHit).toBe(true);
    expect(large.coldTtftMs).toBeGreaterThan(5000);
    expect(large.warmTtftMs).toBeLessThan(1000);
    expect(probe.summary).toMatchObject({ status: 'fluent', fluentPromptTokens: 16384 });
    // One window for every size: no reload between turns.
    expect(new Set(generate.mock.calls.map(call => call[1].options.num_ctx)).size).toBe(1);
  });

  test('without a prompt cache every turn pays the full prefill and the limit drops', async () => {
    cachingOllama({ cache: false, prefillTokPerSec: 6000 });
    const probe = await runVoiceProbe('http://gpu:11434', 'model-a', {
      safeNumCtx: 32768, sizes: [4096, 16384], repeats: 1,
    });
    expect(probe.sizes.every(size => size.cacheHit === false)).toBe(true);
    expect(probe.summary).toMatchObject({ status: 'fluent', fluentPromptTokens: 4096 });
  });

  test('slow generation is too slow for voice even with a fast first word', async () => {
    cachingOllama({ decodeTokPerSec: 8 });
    const probe = await runVoiceProbe('http://gpu:11434', 'model-a', { safeNumCtx: 16384, sizes: [4096], repeats: 1 });
    expect(probe.summary.status).toBe('too_slow');
    expect(probe.summary.fluentPromptTokens).toBeNull();
  });

  test('sizes above the verified safe context are skipped, not dropped', async () => {
    cachingOllama();
    const probe = await runVoiceProbe('http://gpu:11434', 'model-a', { safeNumCtx: 8192, sizes: [4096, 24576], repeats: 1 });
    expect(probe.sizes.map(size => size.status)).toEqual(['pass', 'skipped']);
    expect(probe.numCtx).toBeLessThanOrEqual(8192);
  });

  test('the pinned window is used when it holds the largest size', () => {
    expect(_internal.planWindow([4096, 16384], { safeNumCtx: 262144, pinnedNumCtx: 131072 }).numCtx).toBe(131072);
    expect(_internal.planWindow([4096, 16384], { safeNumCtx: 262144, pinnedNumCtx: 8192 }).numCtx).toBe(17408);
    expect(_internal.planWindow([4096], { safeNumCtx: null }).numCtx).toBeNull();
  });

  test('the fluent limit stops at the first size that fails', () => {
    const size = (targetPromptTokens, warmTtftMs) => ({ status: 'pass', targetPromptTokens, promptTokens: targetPromptTokens, warmTtftMs, coldTtftMs: warmTtftMs * 5, decodeTokensPerSec: 40 });
    const summary = summarizeVoice([size(4096, 300), size(8192, 1500), size(16384, 800)]);
    expect(summary).toMatchObject({ status: 'fluent', fluentPromptTokens: 4096, largestMeasuredPromptTokens: 16384 });
    expect(summarizeVoice([]).status).toBe('not_measured');
  });
});
