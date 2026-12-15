'use strict';

jest.mock('../../../src/clients/ollamaClient', () => ({
  generate: jest.fn(),
  listRunning: jest.fn()
}));

const { generate, listRunning } = require('../../../src/clients/ollamaClient');
const {
  runPrefillDecodeMatrix,
  getMatrixConfig,
  planMatrix,
  DEFAULT_PREFILL_TOKENS,
  DEFAULT_DECODE_TOKENS,
  CELL_CTX_MARGIN,
  _internal
} = require('../../../src/services/profiler/prefillDecodeMatrix');

function ollamaResponse({ promptTokens, completionTokens, prefillTps = 500, decodeTps = 100 }) {
  return {
    prompt_eval_count: promptTokens,
    prompt_eval_duration: (promptTokens / prefillTps) * 1e9,
    eval_count: completionTokens,
    eval_duration: (completionTokens / decodeTps) * 1e9
  };
}

afterEach(() => {
  jest.clearAllMocks();
  delete process.env.PROFILER_MATRIX_PREFILL_TOKENS;
  delete process.env.PROFILER_MATRIX_DECODE_TOKENS;
});

beforeEach(() => {
  listRunning.mockImplementation(async () => ({
    models: [{
      name: 'm:latest',
      context_length: generate.mock.calls.at(-1)?.[1]?.options?.num_ctx
    }]
  }));
});

describe('getMatrixConfig', () => {
  test('measures decode with thinking explicitly disabled', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 64 }));
    await _internal._runCell('http://host:11434', 'm:latest', { prefillTokens: 512, decodeTokens: 64 }, 8192, 10000);
    expect(generate).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ think: false }), expect.anything());
  });

  test('returns fixed defaults when nothing is configured', () => {
    const cfg = getMatrixConfig();
    expect(cfg.prefillTokens).toEqual(DEFAULT_PREFILL_TOKENS);
    expect(cfg.decodeTokens).toEqual(DEFAULT_DECODE_TOKENS);
  });

  test('parses env overrides, dedupes and sorts', () => {
    process.env.PROFILER_MATRIX_PREFILL_TOKENS = '4096, 1024,1024';
    process.env.PROFILER_MATRIX_DECODE_TOKENS = '128';
    const cfg = getMatrixConfig();
    expect(cfg.prefillTokens).toEqual([1024, 4096]);
    expect(cfg.decodeTokens).toEqual([128]);
  });

  test('falls back to defaults on garbage env', () => {
    process.env.PROFILER_MATRIX_PREFILL_TOKENS = 'not,numbers';
    expect(getMatrixConfig().prefillTokens).toEqual(DEFAULT_PREFILL_TOKENS);
  });

  test('explicit options win over env', () => {
    process.env.PROFILER_MATRIX_PREFILL_TOKENS = '999';
    const cfg = getMatrixConfig({ prefillTokens: [2048, 512], decodeTokens: [32] });
    expect(cfg.prefillTokens).toEqual([512, 2048]);
    expect(cfg.decodeTokens).toEqual([32]);
  });
});

describe('planMatrix', () => {
  test('marks cells beyond safe context as not fitting', () => {
    const { cells, numCtx } = planMatrix([512, 8192], [64], 4096);
    const small = cells.find(c => c.prefillTokens === 512);
    const big = cells.find(c => c.prefillTokens === 8192);
    expect(small.fits).toBe(true);
    expect(big.fits).toBe(false);
    // num_ctx sized from the largest FITTING cell, rounded up to 1024
    expect(numCtx).toBe(Math.ceil((512 + 64 + CELL_CTX_MARGIN) / 1024) * 1024);
  });

  test('caps num_ctx at safe context', () => {
    // required = 512+64+margin = 832 fits in 900, but rounds up to 1024 → capped
    const { numCtx } = planMatrix([512], [64], 900);
    expect(numCtx).toBe(900);
  });

  test('no safe context means everything fits', () => {
    const { cells, numCtx } = planMatrix([16384], [1024], null);
    expect(cells[0].fits).toBe(true);
    expect(numCtx).toBe(Math.ceil((16384 + 1024 + CELL_CTX_MARGIN) / 1024) * 1024);
  });

  test('returns null num_ctx when nothing fits', () => {
    const { numCtx } = planMatrix([8192], [1024], 2048);
    expect(numCtx).toBeNull();
  });
});

describe('runPrefillDecodeMatrix', () => {
  test('retains the first request separately from all five steady-state samples', async () => {
    const data = { promptTokens: 512, completionTokens: 64 };
    generate.mockResolvedValueOnce(ollamaResponse({ ...data, prefillTps: 400 }))
      .mockResolvedValue(ollamaResponse({ ...data, prefillTps: 1000 }));
    const matrix = await runPrefillDecodeMatrix('http://example.test', 'm', {
      prefillTokens: [512], decodeTokens: [64], warmup: true, longPrefill: false
    });
    const [cell] = matrix.cells;
    expect(cell.warmup).toMatchObject({ status: 'pass', promptTokens: 512, completionTokens: 64,
      runtimeContextLength: matrix.numCtx, prefillTokensPerSec: 400, promptEvalDurationMs: 1280 });
    expect(cell.prefillStatistics).toMatchObject({ sampleCount: 5, mean: 1000, coefficientOfVariation: 0 });
    expect(cell.samples).toHaveLength(5);
    const requests = generate.mock.calls.map(([, body]) => body);
    expect(requests).toHaveLength(6);
    expect(requests.every(body => body.options.num_ctx === matrix.numCtx)).toBe(true);
    expect(new Set(requests.map(body => body.prompt.split('\n')[0])).size).toBe(6);
  });

  test('warms only at the first fresh cell of each run and retains the earlier warmup', async () => {
    const cells = new Map();
    const stageCheckpoint = { readCell: key => cells.get(key), saveCell: (key, value) => cells.set(key, value) };
    const input = { prefillTokens: [512], decodeTokens: [64, 128], repeats: 1, warmup: true,
      longPrefill: false, stageCheckpoint };
    const first = ollamaResponse({ promptTokens: 512, completionTokens: 64 });
    generate.mockResolvedValueOnce(first).mockResolvedValueOnce(first)
      .mockRejectedValueOnce(Object.assign(Error('unknown request outcome'), { retainAdmission: true }));
    await expect(runPrefillDecodeMatrix('http://example.test', 'm', input)).rejects.toThrow('unknown request outcome');
    expect([...cells.keys()]).toEqual(['p512d64']);
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 128 }));
    const resumed = await runPrefillDecodeMatrix('http://example.test', 'm', input);
    expect(resumed.cells.map(cell => cell.warmup.completionTokens)).toEqual([64, 128]);
    expect(generate.mock.calls.map(([, body]) => body.options.num_predict)).toEqual([64, 64, 128, 128, 128]);
    generate.mockClear();
    const reused = await runPrefillDecodeMatrix('http://example.test', 'm', input);
    expect(generate).not.toHaveBeenCalled();
    expect(reused.cells).toEqual(resumed.cells);
  });

  test('resumes completed cells with their calibration and measures the interrupted cell', async () => {
    const cells = new Map();
    const stageCheckpoint = { readCell: key => cells.get(key), saveCell: (key, value) => cells.set(key, value) };
    const input = { prefillTokens: [512], decodeTokens: [64, 128], repeats: 1, safeNumCtx: 4096,
      longPrefill: false, stageCheckpoint };
    generate.mockResolvedValueOnce(ollamaResponse({ promptTokens: 512, completionTokens: 64 }))
      .mockRejectedValueOnce(Object.assign(Error('lost terminal receipt'), { retainAdmission: true }));
    await expect(runPrefillDecodeMatrix('http://example.test', 'm', input)).rejects.toThrow('lost terminal receipt');
    expect([...cells.keys()]).toEqual(['p512d64']);
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 128 }));
    const matrix = await runPrefillDecodeMatrix('http://example.test', 'm', input);
    expect(matrix.passCount).toBe(2);
    expect(generate.mock.calls.map(([, body]) => body.options.num_predict)).toEqual([64, 128, 128]);
  });

  test.each([
    ['before-work rejection', { status: 429 }, 2],
    ['attested timeout', { deadlineAbort: true, stopProof: { outcome: 'stopped' } }, 2],
    ['unattested close', { code: 'ERR_STREAM_PREMATURE_CLOSE' }, 1]
  ])('bounds a cell retry after %s', async (_reason, error, expectedCalls) => {
    generate.mockRejectedValue(Object.assign(Error('request failed'), error));
    const matrix = await runPrefillDecodeMatrix('http://example.test', 'm', {
      prefillTokens: [512], decodeTokens: [64], repeats: 1, safeNumCtx: 4096, longPrefill: false
    });
    expect(generate).toHaveBeenCalledTimes(expectedCalls);
    expect(matrix.passCount).toBe(0);
    expect(Boolean(matrix.cells[0].retry)).toBe(expectedCalls === 2);
  });

  test('runs every fitting cell and computes separate prefill/decode throughput', async () => {
    const captureTelemetry = jest.fn(async ({ prefillTokens, decodeTokens, repeat }) => ({
      ok: true, prefillTokens, decodeTokens, repeat
    }));
    generate.mockImplementation((host, body) => Promise.resolve(ollamaResponse({
      promptTokens: body.options.num_ctx,
      completionTokens: body.options.num_predict,
      prefillTps: 800,
      decodeTps: 120
    })));

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512, 2048],
      decodeTokens: [64, 256],
      safeNumCtx: 8192,
      captureTelemetry
    });

    expect(result.cellCount).toBe(4);
    expect(result.passCount).toBe(4);
    expect(result.skippedCount).toBe(0);
    expect(generate).toHaveBeenCalledTimes(20);
    expect(captureTelemetry).toHaveBeenCalledTimes(20);
    expect(result.telemetrySampleCount).toBe(20);

    // Single shared num_ctx across all calls
    const ctxs = generate.mock.calls.map(([, body]) => body.options.num_ctx);
    expect(new Set(ctxs).size).toBe(1);
    expect(ctxs[0]).toBe(Math.ceil((2048 + 256 + CELL_CTX_MARGIN) / 1024) * 1024);

    const cell = result.cells[0];
    expect(cell.prefillTokensPerSec).toBeCloseTo(800, 0);
    expect(cell.decodeTokensPerSec).toBeCloseTo(120, 0);
    expect(cell.promptEvalDurationMs).toBeGreaterThan(0);
    expect(cell.runtimeContextLength).toBe(ctxs[0]);
    expect(cell.passingSampleCount).toBe(5);
    expect(cell.samples.every(sample => sample.hardwareTelemetry?.ok === true)).toBe(true);
    expect(cell.prefillStatistics.confidenceInterval95.method).toBe('student_t');
    expect(cell).not.toHaveProperty('ttftMs');
    expect(cell.status).toBe('pass');
  });

  test('skips cells that exceed safe context with an explicit reason', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 64 }));

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512, 16384],
      decodeTokens: [64],
      safeNumCtx: 4096
    });

    const skipped = result.cells.find(c => c.prefillTokens === 16384);
    expect(skipped.status).toBe('skipped');
    expect(skipped.error).toMatch(/safe/);
    expect(result.skippedCount).toBe(1);
    // Every generation belongs to the fitting 512 cell; the skipped cell never runs.
    expect(generate).toHaveBeenCalledTimes(5);
  });

  test('flags short completions as invalid decode samples', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 10 }));

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512],
      decodeTokens: [256],
      safeNumCtx: 8192
    });

    expect(result.cells[0].status).toBe('short_completion');
    expect(result.passCount).toBe(0);
  });

  test.each([
    ['prompt', { prompt_eval_duration: 0 }],
    ['decode', { eval_duration: 0 }]
  ])('rejects a %s timing sample even when token counts are sufficient', async (_label, override) => {
    generate.mockResolvedValue({
      ...ollamaResponse({ promptTokens: 512, completionTokens: 64 }),
      ...override
    });

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512],
      decodeTokens: [64],
      safeNumCtx: 8192
    });

    expect(result.cells[0]).toEqual(expect.objectContaining({
      status: 'invalid_timing',
      error: expect.stringMatching(/duration|throughput/i)
    }));
    expect(result.passCount).toBe(0);
  });

  test('records per-cell errors without aborting the matrix', async () => {
    generate
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValue(ollamaResponse({ promptTokens: 1024, completionTokens: 64 }));

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512, 1024],
      decodeTokens: [64],
      safeNumCtx: 8192
    });

    expect(result.cells[0].status).toBe('error');
    expect(result.cells[0].error).toBe('boom');
    expect(result.cells[1].status).toBe('pass');
    expect(generate).toHaveBeenCalledTimes(6);
  });

  test('rejects a cell when Ollama does not attest the requested resident context', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 512, completionTokens: 64 }));
    listRunning.mockResolvedValue({ models: [{ name: 'm', context_length: 2048 }] });

    const result = await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512],
      decodeTokens: [64],
      safeNumCtx: 8192
    });

    expect(result.cells[0]).toEqual(expect.objectContaining({
      status: 'error',
      runtimeContextLength: null,
      error: expect.stringMatching(/requested .* observed 2048/i)
    }));
    expect(result.passCount).toBe(0);
  });

  test('reports progress for every cell including skipped ones', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 400, completionTokens: 64 }));
    const seen = [];

    await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512, 16384],
      decodeTokens: [64],
      safeNumCtx: 2048,
      onProgress: ({ index, total, cell }) => seen.push({ index, total, status: cell.status })
    });

    expect(seen).toHaveLength(2);
    expect(seen[0].total).toBe(2);
    expect(seen.map(s => s.status)).toContain('skipped');
  });

  test('decode footer requests more integers than num_predict allows', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 400, completionTokens: 256 }));

    await runPrefillDecodeMatrix('http://host:11434', 'm', {
      prefillTokens: [512],
      decodeTokens: [256],
      safeNumCtx: 8192
    });

    const [, body] = generate.mock.calls[0];
    expect(body.prompt).toMatch(new RegExp(`1 through ${256 * 4}`));
    expect(body.options.num_predict).toBe(256);
  });
});

describe('_parseTokenList', () => {
  test('handles empty and invalid entries', () => {
    expect(_internal._parseTokenList('', [1, 2])).toEqual([1, 2]);
    expect(_internal._parseTokenList('0,-5,abc', [1])).toEqual([1]);
    expect(_internal._parseTokenList('300,100,200', [])).toEqual([100, 200, 300]);
  });
});

describe('prompt fill calibration', () => {
  // A tokenizer that counts 74 % of the filler's estimated tokens, as measured
  // on gemma4:12b, underfilled every cell above 512 before calibration.
  const tokenizerRatio = 0.74;
  const underCountingModel = async (_host, body) => ollamaResponse({
    promptTokens: Math.round((body.prompt.length / 4) * tokenizerRatio),
    completionTokens: body.options.num_predict
  });

  test('rescales the filler so every cell reaches its requested prefill', async () => {
    generate.mockImplementation(underCountingModel);
    const result = await runPrefillDecodeMatrix('http://host:11434', 'm:latest', {
      prefillTokens: [512, 2048, 8192], decodeTokens: [64], repeats: 5
    });

    expect(result.passCount).toBe(3);
    for (const cell of result.cells) {
      expect(cell.status).toBe('pass');
      expect(cell.passingSampleCount).toBe(5);
      expect(cell.promptCoveragePct).toBeGreaterThanOrEqual(90);
      expect(cell.promptCoveragePct).toBeLessThanOrEqual(110);
    }
  });

  test('gives up after the bounded retries when the prompt cannot be filled', async () => {
    generate.mockResolvedValue(ollamaResponse({ promptTokens: 100, completionTokens: 64 }));
    const result = await runPrefillDecodeMatrix('http://host:11434', 'm:latest', {
      prefillTokens: [2048], decodeTokens: [64], repeats: 5
    });

    expect(result.cells[0].status).toBe('prompt_underfill');
    expect(generate).toHaveBeenCalledTimes(3);
  });

  test('bounds the scale step', () => {
    expect(_internal.nextFillScale(1, 2048, 1519)).toBeCloseTo(2048 / 1519, 5);
    expect(_internal.nextFillScale(1, 2048, 100)).toBe(2);
    expect(_internal.nextFillScale(1.3, 2048, 0)).toBe(1.3);
  });
});

describe('prompt cache isolation (#367)', () => {
  // Like Ollama, serve the longest prefix shared with the previous request from
  // the prompt cache: prompt_eval_count still counts every token, but the
  // duration covers only what was evaluated.
  test('repeated cells evaluate their whole prompt instead of reading the cache', async () => {
    let previous = '';
    generate.mockImplementation(async (_host, body) => {
      let shared = 0;
      while (shared < previous.length && previous[shared] === body.prompt[shared]) shared += 1;
      previous = body.prompt;
      const promptTokens = Math.round(body.prompt.length / 4);
      const evaluated = Math.max(1, promptTokens - Math.round(shared / 4));
      return { ...ollamaResponse({ promptTokens, completionTokens: body.options.num_predict }),
        prompt_eval_duration: (evaluated / 500) * 1e9 };
    });
    const matrix = await runPrefillDecodeMatrix('http://host:11434', 'm:latest', {
      prefillTokens: [2048], decodeTokens: [64, 256], repeats: 5, safeNumCtx: 8192, longPrefill: false,
    });
    expect(matrix.promptIsolation).toBe('unique_first_line');
    const firstLines = generate.mock.calls.map(([, body]) => body.prompt.split('\n')[0]);
    expect(new Set(firstLines).size).toBe(firstLines.length);
    for (const cell of matrix.cells) {
      expect(cell.status).toBe('pass');
      expect(cell.prefillStatistics.p95).toBeLessThan(600);
    }
  });
});
