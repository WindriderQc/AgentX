'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { loadBrowserModule } = require('../../helpers/browserModule');

function publicSource(file) {
  return fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'public', 'js', 'model-profiler', file), 'utf8');
}

describe('profiler UI evidence semantics', () => {
  test('distinguishes a format failure from incorrect content and preserves unknown historical evidence', () => {
    const { escAttr } = loadBrowserModule('model-profiler/models-helpers.js', 'escAttr');
    const { _renderAgentWorkloadEvidence: render } = loadBrowserModule('model-profiler/models-profiling.js', '_renderAgentWorkloadEvidence', { escAttr });
    const turn = { turn: 1, status: 'pass', correct: false, failure: 'format' };
    const workload = { version: 2, summary: {}, session: { correctTurns: 0, turns: [turn] } };
    const historical = render(workload);
    expect(historical).toContain('Format mismatch');
    expect(historical).toContain('original parser');
    expect(historical).not.toContain('Source checks');
    workload.version = 3;
    workload.session.turns = [
      { ...turn, sourceCorrect: true, expected: 'CHECK C01 ok 12', sourceKey: 'LIMIT', answerPreview: 'CHECK C01 ok LIMIT = 12' },
      { ...turn, turn: 2, sourceCorrect: null, answerPreview: '<sample>', answerTruncated: true }
    ];
    const audited = render(workload);
    expect(audited).toContain('1 correct · 0 incorrect · 1 ungraded');
    expect(audited).toContain('CHECK C01 ok LIMIT = 12');
    expect(audited).toContain('&lt;sample&gt;…');
  });

  test('the live chart distinguishes short placement checks from measured speeds in new and older profiles', () => {
    const { _renderContextChart } = loadBrowserModule('model-profiler/models-profiling.js', '_renderContextChart');
    const chart = _renderContextChart([
      { numCtx: 4096, tokPerSec: 27.5 }, { numCtx: 8192, tokPerSec: 0 },
      { numCtx: 524288, tokPerSec: 0, samples: [{ placementOnly: true }] },
      { numCtx: 1048576, tokPerSec: null, placementOnly: true }
    ]);
    expect(chart).toContain('4096 ctx → 27.5 tok/s');
    expect(chart).toContain('8192 ctx → 0.0 tok/s');
    expect(chart).toContain('524288 ctx → Placement check only');
    expect(chart).toContain('1048576 ctx → Placement check only');
  });

  test('labels a bounded pass in both model views and preserves the wording of older receipts', () => {
    const helpers = loadBrowserModule('model-profiler/models-helpers.js',
      'getHighestStage, getHostStages, countAtStage, totalHosts, buildMeta, _fmtCtx, _formatProfileDate, _getStalenessInfo, escAttr, runtimeDriftByHost');
    const renderers = loadBrowserModule('model-profiler/models-render.js', 'renderMetrics, renderModelRow',
      { ...helpers, renderBadge: () => '', renderHostDot: () => '' });
    for (const render of Object.values(renderers)) {
      const model = { name: 'example', profile: { maxVerifiedContext: 65536 } };
      expect(render(model, {})).toContain('max verified');
      model.profile.contextSearch = { upperBound: 65536, source: 'configured', limitReached: true };
      expect(render(model, {})).toContain('test limit reached');
    }
  });

  test('renders capacity and workload recommendations as distinct fields', () => {
    const render = publicSource('models-render.js');
    expect(render).toContain('p.maxVerifiedContext');
    expect(render).toContain('p.recommendedInteractiveContext');
    expect(render).toContain('p.recommendedDocumentContext');
    expect(render).toContain('p.performanceKneeContext');
    expect(render).toContain('p.qualityVerifiedContext');
    expect(render).toContain('max verified');
    expect(render).toContain('performance knee');
    expect(render).toContain('quality-verified context');
    expect(render).not.toContain('p.optimalNumCtx');
    expect(render).not.toContain('p.recommendedContext');
    expect(render).not.toMatch(/optimal ctx/i);
  });

  test('labels missing concurrency and lab telemetry as unknown, never production-best evidence', () => {
    const render = publicSource('models-render.js');
    const profiling = publicSource('models-profiling.js');
    expect(render).toContain('agentx.profiler-hardware-collector/v1');
    expect(render).toContain('lab GPU telemetry unknown');
    expect(profiling).toContain('quality-verified context');
    expect(profiling).not.toMatch(/best production/i);
  });

  test('keeps the Full prefill/decode matrix visible and unknown offload explicit', () => {
    const profiling = publicSource('models-profiling.js');
    expect(profiling).toContain('Prefill / Decode Matrix');
    expect(profiling).toContain('profile?.prefillDecodeMatrix');
    expect(profiling).toContain("? 'Unknown'");
    expect(profiling).toContain('95% CI');
    expect(profiling).toContain('coefficientOfVariation');
    expect(profiling).not.toMatch(/optimal ctx/i);
  });

  test('shows agent-sized prefill and long-context quality, in the backend step order (#367)', () => {
    const profiling = publicSource('models-profiling.js');
    expect(profiling).toContain('profile?.prefillDecodeMatrix?.longPrefill');
    expect(profiling).toContain('profile?.longContextQuality');
    expect(profiling).toContain('Agent-sized prefill');
    const pipeline = fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'routes', 'profiler', 'pipeline.js'), 'utf8');
    const backendFull = pipeline.match(/full:\s*\[([^\]]+)\]/)[1].split(',').map(step => step.trim().replace(/'/g, ''));
    const frontendFull = profiling.match(/full:\s*\[([^\]]+)\]/)[1].split(',').map(step => step.trim().replace(/'/g, ''));
    expect(frontendFull).toHaveLength(backendFull.length);
    expect(backendFull.indexOf('long_context_quality')).toBe(frontendFull.indexOf('Long-context quality'));
    expect(backendFull.indexOf('long_context_quality')).toBe(backendFull.indexOf('prefill_decode_matrix') + 1);
  });

  test('renders only aggregate streamed TTFT p50 instead of a representative throughput sample', () => {
    const render = publicSource('models-render.js');
    const profiling = publicSource('models-profiling.js');
    expect(render).toContain('p.ttftP50Ms');
    expect(render).toContain("p.ttftMeasurement === 'streamed_wall_clock'");
    expect(profiling).toContain('measurementQuality?.ttftP50Ms');
    expect(profiling).toContain('TTFT p50');
    expect(render).not.toContain('p.ttftMs');
  });

  test('renders an unqualified Full run as incomplete instead of successful', () => {
    const profiling = publicSource('models-profiling.js');
    expect(profiling).toContain("const unqualifiedFull = depth === 'full' && !benchmarkQualified");
    expect(profiling).toContain('Full profile incomplete — not qualified on');
    expect(profiling).toContain("unqualifiedFull ? 'Not qualified' : 'Profiled ✓'");
  });

  test('rebuilds persistent authority badges and masks non-authoritative recommendations on reload', () => {
    const models = publicSource('models.js');
    const helpers = publicSource('models-helpers.js');
    const render = publicSource('models-render.js');
    expect(models).toContain('classifyProfileEvidence(profile, evidence, selectedHostId)');
    expect(models).toContain('evidenceProfile.recommendedInteractiveContext = null');
    expect(models).toContain('evidenceProfile.recommendedDocumentContext = null');
    expect(helpers).toContain("status: stale ? 'stale' : qualified ? 'qualified'");
    expect(render).toContain("{ label: 'Qualified', tone: 'qualified' }");
    expect(render).toContain("{ label: 'Not qualified', tone: 'unqualified' }");
    expect(render).toContain("{ label: 'Stale', tone: 'stale' }");
    expect(render).toContain('recommendationsAuthoritative === true');
  });
});
