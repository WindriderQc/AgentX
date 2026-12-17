'use strict';

const ranking = require('./currentGrades');
const { entryKey } = require('./leaderboardPerformance');
const { diagnoseJson } = require('../scoring/jsonDiagnostics');

// Count scored responses, including repetitions. Unlike catalog coverage
// this is an answer-level measure on the displayed axis and level range.
async function annotateJsonDiagnostics(rows, scope, scoreMatch) {
    if (!scope.pinned) return;
    const fingerprints = [...scope.catalog].filter(([, p]) => p.jsonReference).map(([id]) => id);
    if (!fingerprints.length) return;

    const entries = new Map();
    const cohorts = new Set();
    for (const row of rows) {
        const cohort = row.qualityCohortFingerprint;
        if (row.generalistScore == null || !cohort || (scope.cohorts && !scope.cohorts.has(cohort))) continue;
        entries.set(entryKey(row.model, row.host, cohort), row);
        cohorts.add(cohort);
    }
    if (!cohorts.size) return;

    const query = {
        $and: [scoreMatch, {
            prompt_fingerprint: { $in: fingerprints },
            quality_cohort_fingerprint: { $in: [...cohorts] }
        }]
    };
    // Restrict the projection to JSON prompts and stream it. Large non-JSON
    // responses, judge transcripts and hardware snapshots stay in MongoDB.
    const fields = 'model host quality_cohort_fingerprint prompt expected_answer response deterministic_scoring output_contract';
    const projection = Object.fromEntries(fields.split(' ').map(field => [field, 1]));
    const cursor = ranking.aggregate([{ $match: query }, { $project: projection }]).cursor();
    for await (const result of cursor) {
        const row = entries.get(entryKey(result.model, result.host, result.quality_cohort_fingerprint));
        if (!row) continue;
        const check = diagnoseJson(result);
        if (!check) continue;
        const stats = row.jsonDiagnostics ||= {
            total: 0, contentCorrect: 0, formatCompliant: 0, contentOnly: 0, both: 0
        };
        stats.total++;
        if (check.contentCorrect) stats.contentCorrect++;
        if (check.formatCompliant) stats.formatCompliant++;
        if (check.contentCorrect && !check.formatCompliant) stats.contentOnly++;
        if (check.contentCorrect && check.formatCompliant) stats.both++;
    }
}

module.exports = { annotateJsonDiagnostics };
