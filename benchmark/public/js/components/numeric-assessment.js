// The scorer owns both grades. In particular, never derive a reasoning
// grade from the model's private thinking or from its overall grade.
const grade = value => Number.isFinite(value) ? `${value.toFixed(1)}/10` : 'Not assessed';

function rankingRule(rule) {
    switch (rule) {
        case 'answer-only': return 'Only the final answer counts toward ranking.';
        case 'human': return 'A human review sets the ranking score.';
        case 'blended': return 'The final answer counts for 80% and visible reasoning for 20%.';
        case 'existing': return 'Ranking keeps the recorded grade.';
        default: return '';
    }
}

function calculationNote(checks) {
    const example = checks?.examples?.[0];
    if (checks?.status !== 'contradiction' || !example) return '';
    const escape = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const values = example.kind === 'congruence' ? 'Residues' : 'Values';
    return `<div>Intermediate calculation failed · <code>${escape(example.expression)}</code>.
        ${values} ${escape(example.left)} ≠ ${escape(example.right)}.
        Rigor is zero. The blind judge gave ${grade(checks.judgeRigor)} for rigor.</div>`;
}

export function renderNumericAssessment(result) {
    const assessment = result.numericAssessment;
    if (!assessment) return '';
    const { correct, answerScore, reasoningScore, method, rigor, clarity, rankingScore, recordedScore, rule, replayed } = assessment;
    const answer = correct === true ? 'Correct' : correct === false ? 'Incorrect' : 'Unresolved';
    const format = result.answer_diagnostics?.formatCompliant;
    const dimensions = [['Method', method], ['Rigor', rigor], ['Clarity', clarity]]
        .filter(([, score]) => Number.isFinite(score))
        .map(([label, score]) => `${label} ${grade(score)}`).join(' · ');
    const original = result.quality_score ?? recordedScore;
    const revised = replayed && Number.isFinite(recordedScore) && recordedScore !== original;
    const recorded = Number.isFinite(original) && (original !== rankingScore || revised)
        ? ` Recorded quality ${grade(original)}.` : '';
    const replay = revised ? ` Replayed quality ${grade(recordedScore)}.`
        : replayed ? ' Rechecked from the saved response.' : '';
    let ranking;
    if (result.excluded_from_leaderboard) ranking = 'Excluded from ranking.';
    else if (Number.isFinite(rankingScore)) ranking = `Ranking score <b>${grade(rankingScore)}</b>. ${rankingRule(rule)}`;
    else if (correct == null) ranking = 'Ranking pending. The numeric check could not verify the answer.';
    else if (assessment.requiresReasoning) ranking = `Ranking pending. The required reasoning has no grade yet. ${rankingRule(rule)}`;
    else ranking = 'Ranking pending.';
    return `<section class="r-numeric" aria-label="Numeric answer and visible reasoning">
        <dl>
            <div><dt>Final answer</dt><dd><b>${answer}</b>${Number.isFinite(answerScore) ? ' · ' + grade(answerScore) : ''}</dd></div>
            <div><dt>Visible reasoning</dt><dd><b>${grade(reasoningScore)}</b></dd></div>
            ${result.answer_diagnostics ? `<div><dt>Output format</dt><dd>${format === true ? 'Pass' : format === false ? 'Fail' : 'Unknown'}</dd></div>` : ''}
        </dl>
        ${dimensions ? `<div>Weighted reasoning criteria · ${dimensions}</div>` : ''}
        ${calculationNote(assessment.calculationChecks)}
        <div>${ranking}${recorded}${replay}</div>
    </section>`;
}

export function renderNumericSummary(assessment, focused = false) {
    if (!assessment) return '';
    const { checked, correct, unresolved, reasoningCount, reasoningMean, rule } = assessment;
    const count = n => Number.isSafeInteger(n) && n >= 0;
    if (![checked, correct, unresolved, reasoningCount].every(count) || correct > checked
        || !(checked || unresolved || reasoningCount)) return '';
    const answers = checked ? `${correct}/${checked} correct` : 'None resolved';
    const reasoning = reasoningCount && Number.isFinite(reasoningMean)
        ? `${grade(reasoningMean)} · ${reasoningCount} ${reasoningCount === 1 ? 'attempt' : 'attempts'}` : 'Not assessed';
    const ruleNote = rule === 'blended'
        ? 'When the prompt asks for written steps, the answer counts for 80% and the steps for 20%. Otherwise only the answer counts.'
        : rule === 'answer-only' ? 'Only correctness counts for resolved answers.' : rankingRule(rule);
    return `<section class="r-numeric" aria-label="Numeric answers across the full series">
        <dl>
            <div><dt>Numeric answers</dt><dd><b>${answers}</b>${unresolved ? ' · ' + unresolved + ' unresolved' : ''}</dd></div>
            <div><dt>Mean visible reasoning</dt><dd><b>${reasoning}</b></dd></div>
        </dl>
        <div>Full series including repeats.${focused ? ' Level and domain filters do not apply.' : ''}
            ${ruleNote}</div>
    </section>`;
}
