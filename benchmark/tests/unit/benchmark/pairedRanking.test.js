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
    expect(html).toContain('Statistical tie');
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
