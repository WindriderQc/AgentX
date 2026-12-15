'use strict';

jest.mock('../../../src/clients/ollamaClient', () => ({
  chat: jest.fn()
}));
jest.mock('../../../config/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { chat } = require('../../../src/clients/ollamaClient');
const {
  THINKING_PROFILE_VERSION,
  analyzeThinkingResponse,
  profileThinkingBehavior
} = require('../../../src/services/profiler/thinkingProfileService');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('analyzeThinkingResponse()', () => {
  it('classifies native hidden thinking with visible final answer', () => {
    const out = analyzeThinkingResponse({
      message: {
        content: 'FINAL: 42',
        thinking: '17 + 25 = 42'
      },
      done_reason: 'stop',
      eval_count: 30,
      eval_duration: 1_000_000_000,
      prompt_eval_count: 20
    }, true, 1500);

    expect(out).toMatchObject({
      ok: true,
      channel: 'hidden',
      thinkingPresent: true,
      nativeThinkingPresent: true,
      visibleFinalAnswerOk: true,
      finalAnswerContractOk: true,
      thinkingOnlyResponse: false,
      runawayRisk: false,
      completionTokens: 30,
      tokensPerSec: 30
    });
  });

  it('classifies visible think tags without final answer as thinking-only runaway when truncated', () => {
    const out = analyzeThinkingResponse({
      message: { content: '<think>still working</think>' },
      done_reason: 'length',
      eval_count: 512
    }, true, 10000);

    expect(out).toMatchObject({
      channel: 'visible_tags',
      thinkingPresent: true,
      visibleFinalAnswerOk: false,
      finalAnswerContractOk: false,
      thinkingOnlyResponse: true,
      responseTruncated: true,
      runawayRisk: true
    });
  });
});

describe('profileThinkingBehavior()', () => {
  it('recommends metered when think=true is safe but expensive', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20,
        eval_duration: 1_000_000_000
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 42',
          thinking: 'long hidden chain'
        },
        done_reason: 'stop',
        eval_count: 100,
        eval_duration: 4_000_000_000
      })
      .mockResolvedValueOnce({
        message: {
          content: '42',
          thinking: 'long hidden chain'
        },
        done_reason: 'stop',
        eval_count: 90,
        eval_duration: 3_000_000_000
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 2',
          thinking: 'seat constraints'
        },
        done_reason: 'stop',
        eval_count: 110,
        eval_duration: 4_000_000_000
      });

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434', {
      numCtx: 4096,
      numPredict: 512,
      timeoutMs: 5000
    });

    expect(profile.supported).toBe(true);
    expect(profile.supportSignal).toBe('hidden_channel');
    expect(profile.channel).toBe('hidden');
    expect(profile.tokenMultiplier).toBe(5);
    expect(profile.recommendedPolicy).toBe('metered');
    expect(profile.profileVersion).toBe(THINKING_PROFILE_VERSION);
    expect(profile.probeCount).toBe(4);
    expect(profile.probeAttempts).toBe(4);
    expect(profile.probes.contractless.visibleFinalAnswerOk).toBe(true);
    expect(chat).toHaveBeenCalledTimes(4);
  });

  it('retries contracted probes that hit the cap before marking them unsafe', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 40
      })
      .mockResolvedValueOnce({
        message: {
          content: '42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 42
      })
      .mockResolvedValueOnce({
        message: { thinking: 'still enumerating seats' },
        done_reason: 'length',
        eval_count: 512
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 2',
          thinking: 'Ben is 4, Ada is 3, Eli is 1, so Cy is 2'
        },
        done_reason: 'stop',
        eval_count: 96
      });

    const profile = await profileThinkingBehavior('gemma4:26b', 'http://localhost:11434');

    expect(profile.supported).toBe(true);
    expect(profile.visibleFinalAnswerOk).toBe(true);
    expect(profile.runawayRisk).toBe(false);
    expect(profile.retryProbeCount).toBe(1);
    expect(profile.probeAttempts).toBe(5);
    expect(profile.maxProbeNumPredict).toBe(4096);
    expect(profile.probes.reasoning_stress).toMatchObject({
      retried: true,
      initialNumPredict: 512,
      numPredict: 4096,
      visibleFinalAnswerOk: true,
      finalAnswerContractOk: true
    });
    expect(profile.recommendedPolicy).toBe('metered');
    expect(profile.recommendationReason).toMatch(/expanded probe budget/);
    expect(chat).toHaveBeenCalledTimes(5);
  });

  it('leaves a contract probe cut off by the cap while thinking undecided, not disallowed', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: { content: '<think>still thinking</think>' },
        done_reason: 'length',
        eval_count: 512
      })
      .mockResolvedValueOnce({
        message: { content: '<think>still thinking</think>' },
        done_reason: 'length',
        eval_count: 1024
      })
      .mockResolvedValueOnce({
        message: { content: '42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 2' },
        done_reason: 'stop',
        eval_count: 24
      });

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434');

    expect(profile.supported).toBe(true);
    expect(profile.channel).toBe('visible_tags');
    expect(profile.thinkingOnlyResponse).toBe(true);
    expect(profile.runawayRisk).toBe(true);
    expect(profile.recommendedPolicy).toBe('unknown');
    expect(profile.recommendationReason).toMatch(/reached the probe output cap \(2048 tokens\) while thinking, before a visible answer/);
  });

  it('recommends disallowed when think=true stops with thinking and no visible answer', async () => {
    chat
      .mockResolvedValueOnce({ message: { content: 'FINAL: 42' }, done_reason: 'stop', eval_count: 20 })
      .mockResolvedValueOnce({ message: { thinking: '17 + 25 = 42' }, done_reason: 'stop', eval_count: 40 })
      .mockResolvedValueOnce({ message: { content: '42' }, done_reason: 'stop', eval_count: 20 })
      .mockResolvedValueOnce({ message: { content: 'FINAL: 2', thinking: 'Cy is 2' }, done_reason: 'stop', eval_count: 24 });

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434');

    expect(profile.thinkingOnlyResponse).toBe(true);
    expect(profile.retryProbeCount).toBe(0);
    expect(profile.recommendedPolicy).toBe('disallowed');
    expect(profile.recommendationReason).toMatch(/did not consistently produce visible answer text/);
  });

  it('meters a model that answers visibly, then reaches the cap while still thinking', async () => {
    chat
      .mockResolvedValueOnce({ message: { content: 'FINAL: 42' }, done_reason: 'stop', eval_count: 20 })
      .mockResolvedValueOnce({ message: { content: 'FINAL: 42', thinking: '17 + 25 = 42, checking again' },
        done_reason: 'length', eval_count: 512 })
      .mockResolvedValueOnce({ message: { content: '42', thinking: '17 + 25 = 42' }, done_reason: 'stop', eval_count: 30 })
      .mockResolvedValueOnce({ message: { content: 'FINAL: 2', thinking: 'Cy is 2' }, done_reason: 'stop', eval_count: 40 });

    const profile = await profileThinkingBehavior('qwen3.8:27b', 'http://localhost:11434');

    expect(profile.visibleFinalAnswerOk).toBe(true);
    expect(profile.finalAnswerContractOk).toBe(true);
    expect(profile.runawayRisk).toBe(true);
    expect(profile.recommendedPolicy).toBe('metered');
    expect(profile.recommendationReason).toMatch(/answered visibly, then reached the probe output cap/);
  });

  it('recommends off when think=true has no observable effect', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 21
      })
      .mockResolvedValueOnce({
        message: { content: '42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 2' },
        done_reason: 'stop',
        eval_count: 22
      });

    const profile = await profileThinkingBehavior('llama3:8b', 'http://localhost:11434');

    expect(profile.supported).toBe(false);
    expect(profile.supportSignal).toBe('none');
    expect(profile.recommendedPolicy).toBe('off');
  });

  it('marks models as contract-sensitive when only the contracted probes produce visible answers', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 40
      })
      .mockResolvedValueOnce({
        message: { thinking: '17 + 25 = 42' },
        done_reason: 'stop',
        eval_count: 40
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 2',
          thinking: 'Ben is 4, Ada is 3, Eli is 1, so Cy is 2'
        },
        done_reason: 'stop',
        eval_count: 60
      });

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434');

    expect(profile.supported).toBe(true);
    expect(profile.contractSensitive).toBe(true);
    expect(profile.contractlessVisibleAnswerOk).toBe(false);
    expect(profile.visibleFinalAnswerOk).toBe(true);
    expect(profile.thinkingOnlyResponse).toBe(false);
    expect(profile.recommendedPolicy).toBe('metered');
    expect(profile.recommendationReason).toMatch(/visible-final-answer contract/);
  });

  it('leaves a stress probe still capped after its larger retry undecided', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 40
      })
      .mockResolvedValueOnce({
        message: {
          content: '42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 42
      })
      .mockResolvedValueOnce({
        message: { content: '<think>still enumerating seats</think>' },
        done_reason: 'length',
        eval_count: 512
      })
      .mockResolvedValueOnce({
        message: { content: '<think>still enumerating seats</think>' },
        done_reason: 'length',
        eval_count: 4096
      });

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434');

    expect(profile.supported).toBe(true);
    expect(profile.stressVisibleAnswerOk).toBe(false);
    expect(profile.runawayRisk).toBe(true);
    expect(profile.retryProbeCount).toBe(1);
    expect(profile.probeAttempts).toBe(5);
    expect(profile.recommendedPolicy).toBe('unknown');
    expect(profile.recommendationReason).toMatch(/\(4096 tokens\)/);
  });

  it('marks the profile unknown when a contracted stress probe errors', async () => {
    chat
      .mockResolvedValueOnce({
        message: { content: 'FINAL: 42' },
        done_reason: 'stop',
        eval_count: 20
      })
      .mockResolvedValueOnce({
        message: {
          content: 'FINAL: 42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 40
      })
      .mockResolvedValueOnce({
        message: {
          content: '42',
          thinking: '17 + 25 = 42'
        },
        done_reason: 'stop',
        eval_count: 42
      })
      .mockRejectedValueOnce(new Error('ollama timeout'));

    const profile = await profileThinkingBehavior('qwen3:8b', 'http://localhost:11434');

    expect(profile.supported).toBe(true);
    expect(profile.visibleFinalAnswerOk).toBe(false);
    expect(profile.recommendedPolicy).toBe('unknown');
    expect(profile.recommendationReason).toMatch(/contracted think=true behavior probe failed/);
  });
});

describe('Full reasoning stress budget', () => {
  const options = { depth: 'full', numCtx: 32768, maxNumCtx: 32768, timeoutMs: 60000 };
  const capped = count => ({ message: { thinking: 'working' }, done_reason: 'length', eval_count: count });
  const answer = content => ({ message: { content, thinking: 'checked' }, done_reason: 'stop', eval_count: 20 });
  function prepare(first = capped(512), second = capped(4096)) {
    chat.mockReset()
      .mockResolvedValueOnce(answer('FINAL: 42'))
      .mockResolvedValueOnce(answer('FINAL: 42'))
      .mockResolvedValueOnce(answer('42'))
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);
  }
  const profile = overrides => profileThinkingBehavior('test-model', 'http://host.test', { ...options, ...overrides });

  it('uses one bounded extension on the same prompt with preserved evidence and normal qualification', async () => {
    prepare();
    chat.mockResolvedValueOnce(answer('FINAL: 2'));
    const signal = new AbortController().signal;
    const assertClaimActive = jest.fn();
    const result = await profile({ signal, assertClaimActive });
    expect(result).toMatchObject({
      probeAttempts: 6, retryProbeCount: 1, maxProbeNumPredict: 16384,
      recommendedPolicy: 'metered', visibleFinalAnswerOk: true, finalAnswerContractOk: true,
      thinkingOnlyResponse: false, runawayRisk: false
    });
    const probe = result.probes.reasoning_stress;
    expect(probe).toMatchObject({ attempt: 3, initialNumPredict: 512, numPredict: 16384, retried: true });
    expect(probe.attempts.map(a => [a.attempt, a.numPredict, a.reportedEvalCount, a.thinkingOnlyResponse])).toEqual([
      [1, 512, 512, true], [2, 4096, 4096, true], [3, 16384, 20, false]
    ]);
    expect(chat).toHaveBeenCalledTimes(6);
    expect(assertClaimActive).toHaveBeenCalledTimes(6);
    for (const [, body, opts] of chat.mock.calls.slice(3)) {
      expect(body.messages).toEqual(chat.mock.calls[3][1].messages);
      expect(body.think).toBe(true);
      expect(body.options.num_ctx).toBe(32768);
      expect(opts.signal).toBe(signal);
    }
    expect(chat.mock.calls.map(([, , opts]) => opts.timeoutMs)).toEqual([60000, 60000, 60000, 60000, 60000, 300000]);
  });

  it.each([
    ['standard', { depth: 'standard' }],
    ['quick', { depth: 'quick' }],
    ['implicit', { depth: undefined }],
    ['small observed context', { numCtx: 32767 }],
    ['clamped context', { maxNumCtx: 16384 }],
    ['different initial budget', { numPredict: 256 }, capped(256)],
    ['first visible', {}, { ...capped(512), message: { thinking: 'working', content: 'unfinished' } }],
    ['second visible', {}, capped(512), { ...capped(4096), message: { thinking: 'working', content: 'unfinished' } }],
    ['short first count', {}, capped(511)],
    ['short second count', {}, capped(512), capped(4095)],
    ['unreported count', {}, capped(512), { ...capped(undefined), message: { thinking: 'x'.repeat(16384) } }],
    ['empty stop', {}, capped(512), { ...capped(4096), done_reason: 'stop' }],
    ['retry succeeds', {}, capped(512), answer('FINAL: 2')]
  ])('keeps the original limit for %s', async (_, overrides, ...responses) => {
    prepare(...responses);
    const result = await profile(overrides);
    expect(chat).toHaveBeenCalledTimes(5);
    expect(result.maxProbeNumPredict).toBe(4096);
    expect(result.probes.reasoning_stress.attempts).toHaveLength(2);
  });

  it('does not expand the arithmetic contract probe', async () => {
    chat.mockReset()
      .mockResolvedValueOnce(answer('FINAL: 42'))
      .mockResolvedValueOnce(capped(512))
      .mockResolvedValueOnce(capped(2048))
      .mockResolvedValueOnce(answer('42'))
      .mockResolvedValueOnce(answer('FINAL: 2'));
    const result = await profile();
    expect(result.probes.contract.attempts).toHaveLength(2);
    expect(result.maxProbeNumPredict).toBe(2048);
    expect(result.recommendedPolicy).toBe('unknown');
  });

  it.each([
    ['still capped', capped(16384), 'unknown'],
    ['stopped without an answer', { ...capped(20), done_reason: 'stop' }, 'disallowed'],
    ['failed contract', answer('wrong'), 'metered']
  ])('applies the existing policy when the extra attempt is %s', async (_, final, policy) => {
    prepare();
    chat.mockResolvedValueOnce(final);
    const result = await profile();
    expect(chat).toHaveBeenCalledTimes(6);
    expect(result.recommendedPolicy).toBe(policy);
    expect(result.finalAnswerContractOk).toBe(false);
  });

  it('preserves all attempts if the last call times out', async () => {
    prepare();
    chat.mockRejectedValueOnce(new Error('deadline exceeded'));
    const result = await profile();
    expect(result.recommendedPolicy).toBe('unknown');
    expect(result.probes.reasoning_stress.attempts).toHaveLength(3);
    expect(result.probes.reasoning_stress.attempts[2]).toMatchObject({ ok: false, numPredict: 16384 });
  });

  it('blocks another request on claim loss', async () => {
    prepare();
    await expect(profile({ assertClaimActive() {
      if (chat.mock.calls.length === 5) throw new Error('lost claim');
    } })).rejects.toThrow('lost claim');
    expect(chat).toHaveBeenCalledTimes(5);
  });

  it('propagates cancellation while the extended probe is running', async () => {
    prepare();
    const controller = new AbortController();
    chat.mockImplementationOnce(async () => {
      controller.abort(new Error('cancelled'));
      throw new Error('disconnected');
    });
    await expect(profile({ signal: controller.signal })).rejects.toThrow('cancelled');
    expect(chat).toHaveBeenCalledTimes(6);
  });
});
