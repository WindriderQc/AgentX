'use strict';

const { loadBrowserModule, loadLeaderboardTextModules } = require('../../helpers/browserModule');
const { pairedInterval, comparisonPairs } = require('../../../src/services/benchmark/pairedRanking');

function sample(n, delta = 0) {
    return new Map(Array.from({ length: n }, (_, i) => [String(i), {
        category: 'coding', level: 4 + (i % 2), sum: i % 8 + delta, count: 1, known: 1, confidence: 1
    }]));
}

const grade = (x, y) => pairedInterval(x, y, { coding: 1 }, {}, { scoreField: 'quality_score' });

test('paired resampling cancels shared item difficulty and preserves sign, including zero scores', async () => {
    const reference = sample(64);
    const trial = sample(64, 1);
    const result = await grade(trial, reference);
    expect(result).toMatchObject({ wins: 64, gap: 1, low: 1, high: 1, unresolved: false });
    expect(await grade(reference, trial)).toMatchObject({ losses: 64, low: -1, high: -1 });
    expect(await grade(reference, reference)).toMatchObject({ ties: 64, low: 0, high: 0, unresolved: true });
    expect(await grade(new Map([...trial].reverse()), reference)).toEqual(result);
});

test('a missing question, inconsistent levels or small samples cannot establish a tie', async () => {
    expect(await grade(sample(31), sample(31))).toBeNull();
    expect(await grade(sample(32), sample(33))).toBeNull();
    const changed = sample(64);
    changed.get('1').level = 1;
    expect(await grade(changed, sample(64))).toBeNull();
    changed.delete('1');
    changed.set('extra', changed.get('0'));
    expect(await grade(changed, sample(64))).toBeNull();
});

test('only complete standalone results with the same mode, scorer and judge can provide descriptive evidence', () => {
    function series(model, mode = 'off', judge = 'judge', missing = 0, version = '1.2') {
        return { reasoningMode: mode, comparison: { scorerFamily: version, promptSet: { perPrompt: true } },
            groups: [{ comparable: true, headline: { model, host: 'test', tier: 'local',
                generalistScore: model === 'best' ? 85 : 80,
                catalogProgress: { missing }, promptCoverage: { covered: 165 - missing }, judgeModels: [judge] } }] };
    }
    const pairs = comparisonPairs([series('peer'), series('best'), series('unknown', 'unknown'),
        series('different', 'on'), series('other-judge', 'off', 'other'), series('partial', 'off', 'judge', 1),
        series('legacy', 'off', 'judge', 0, '1.1')]);
    expect(pairs).toEqual([{ peer: expect.objectContaining({ model: 'peer' }),
        leader: expect.objectContaining({ model: 'best' }), sameSeries: false }]);
});

const text = loadLeaderboardTextModules();
const { evidenceHtml } = loadBrowserModule('leaderboard-v2/paired-evidence.js', 'evidenceHtml', text);
const { tieMarks } = loadBrowserModule('leaderboard-v2/combined-board.js', 'tieMarks', text);
test('a tied rank needs a visible reference and a matching series, even with overlapping individual margins', () => {
    const a = { displayedRank: 1, headline: { pairedScope: true, model: '<ref>', host: 'host',
        qualityCohortFingerprint: 'v1', confidence: 2, score: 8 } };
    const pair = { reference: { model: '<ref>', host: 'host', cohort: 'v1' }, prompts: 64,
        low: -0.3, high: 0.2, gap: -0.1, wins: 16, ties: 30, losses: 18, draws: 2000, sameSeries: true, unresolved: true };
    const b = { displayedRank: 2, headline: { pairedScope: true, pairedComparison: pair, confidence: 2, score: 7.9 } };
    expect(tieMarks([a, b]).get(b)).toEqual({ withRank: 1, paired: true });
    expect(tieMarks([b]).size).toBe(0);
    const html = evidenceHtml(b.headline);
    expect(html).toContain('No clear gap');
    expect(html).toContain('64 shared prompts');
    expect(html).toContain('&lt;ref&gt;');
    expect(evidenceHtml(b.headline, { generalist: false })).toBe('');
    pair.sameSeries = false;
    expect(tieMarks([a, b]).size).toBe(0);
    expect(evidenceHtml(b.headline)).toContain('Different series');
    delete b.headline.pairedComparison;
    expect(tieMarks([a, b]).size).toBe(0);
});

test('separate counts include all measured JSON attempts even with no correct output', () => {
    const html = evidenceHtml({ jsonDiagnostics: { total: 4, contentCorrect: 0, formatCompliant: 2 } });
    expect(html).toContain('JSON content <b>0/4</b>');
    expect(html).toContain('Raw JSON format <b>2/4</b>');
});

test('duel removes whole questions, preserves grade weights and reports incomplete timing', async () => {
    const x = sample(64), y = sample(64);
    for (const row of x.values()) Object.assign(row, { timed: 1, duration: 1000 });
    Object.assign(x.get('0'), {
        name: '<b>trial</b>', count: 3, sum: 21, minScore: 1, maxScore: 10, timed: 3, duration: 3000
    });
    y.get('1').sum += 3;
    const result = await grade(x, y);
    expect(result.details).toMatchObject({
        unequalCounts: 1, reversals: 1, fixedPrompts: 0,
        candidate: { attempts: 66, repeated: 1, varied: 1, meanMs: 1000 },
        reference: { attempts: 64, repeated: 0, varied: 0, meanMs: null }
    });
    expect(result.details.questions.length).toBeLessThanOrEqual(5);
    const first = result.details.questions[0];
    expect(first).toMatchObject({ name: '<b>trial</b>', candidate: 7, reference: 0 });
    const html = evidenceHtml({ pairedComparison: { ...result, sameSeries: true, reference: { model: 'peer', host: 'local' } } });
    expect(html).toContain('View duel');
    expect(html).toContain('&lt;b&gt;trial&lt;/b&gt;');
    expect(html).not.toContain('<b>trial</b>');
    expect(html).toContain('Attempt counts differ');
    x.delete('0');
    y.delete('0');
    expect(first.without).toBe((await grade(x, y)).gap);
});

test('a singleton stays fixed and a different protocol never suggests a pooled rank', async () => {
    const x = sample(64), y = sample(64);
    x.get('0').level = y.get('0').level = 3;
    const result = await grade(x, y);
    expect(result.details).toMatchObject({ fixedPrompts: 1, questions: [], reversals: 0 });
    const row = { pairedComparison: { ...result, sameSeries: false, reference: { model: 'peer', host: '<x>' } } };
    const html = evidenceHtml(row);
    expect(html).toContain('Different series · descriptive only');
    expect(html).toContain('&lt;x&gt;');
    expect(html).toContain('Run-to-run variation is unknown');
    expect(html).toContain('matching settings');
    expect(html).not.toContain('Most influential');
    expect(evidenceHtml(row, { generalist: false })).toBe('');
});
