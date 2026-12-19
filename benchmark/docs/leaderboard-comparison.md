# Comparing configurations

The Models table selects the widest eligible series per model, host and reasoning mode, breaking coverage ties by recency. Sorting by score orders observations. Search does not redefine the comparison group. A row can therefore have a peer outside a search result. Open the series for protocol details. The series view retains its own ranking rules.

## Top models and charts

The podium above the Models table places one run per model and host, its better reasoning mode by default, by displayed score. A run takes a place once 90% of the selected questions have a grade. Equal displayed scores share a place. An open place names the fullest unfinished run. The podium, category map and performance charts follow the level and domain filters and ignore the search box. A place orders scores from runs whose settings can differ. It never stands for the paired lead described below.

The table opens in the podium's order. Runs that can take a place come first, by displayed score. Runs under 90% follow, also by score. Rows without a score are last. The default order reads the better mode of each row. A score column orders one mode. Choosing a podium mode puts the table in the same order. Reversing a score column reverses the scores inside each group.

Without a filter, category values follow the scoring profile, including its correction per category. A level or domain filter uses plain means per question, so the same category can show two values.

## Current grades

The default leaderboard uses the running scorer version. An answer from
an earlier version contributes once it has an accepted grade under the
current scorer. A released regrade replaces the score of that generation
across the board, including coverage, levels, category averages, timing
and paired evidence. Only the latest valid grade per answer is eligible.
Rejected grades, changed sources and expired qualifications do not restore
scores from a previous version.

Regraded series preserve the original generation boundaries and identify
the new grading contract. Their coverage grows as grades arrive. These
series cannot start generation batches. The batch explorer retains the
original evidence. The scheduler requests `evidence=generations` to
reconcile its original per-cohort execution receipts with stored batches.

## Numeric answers and visible work

The main ranking publishes its numeric policy separately from the version of
the recorded rubric. Under `numeric-answer-80-20/v3` a verified scalar earns
10 for a correct final value and 0 for an incorrect value. The reader extracts
the visible conclusion before comparing it with the reference and tolerance.
It never searches the steps for the expected number. Format diagnostics stay
visible separately. Human reviews retain precedence.

A selection count followed by a sentence that repeats the group and sample
sizes requires agreement with the preceding combination formula. For a final
probability equation followed by labelled decimal and percentage lines, each
fraction and both conversions must match exactly. The reference tolerance
applies only after resolving a single value. Conflicting forms stay pending.

An operator can rescore complete local answers from scorer 2.23.0 without
running a model. From the Benchmark service, pass one to four original
source identities as a JSON array on standard input to
`node scripts/migrate-numeric-answers.js --dry-run`. Each object contains
`resultId`, `batchId`, `promptId`, `promptFingerprint`, `responseSha256`,
`model`, `host`, `cohort` and a boolean `think`. Review the computed entries
and run the same command with `--apply <digest>` and the same input.
Only an unambiguous numeric conclusion without a proof requirement qualifies.
Each write adds an immutable receipt keyed by source, scorer and policy.
Repeating the operation after interruption keeps the same receipts. The
original responses, grades and generation counts remain intact.

The main ranking and detail view revalidate those receipts on read. A
qualified replacement for the same result takes precedence. Answer-only
grades join a single matching regraded series for the same source cohort,
model, host and reasoning mode. If there is no unique match they form a
separate series in the main ranking, with no judge attribution or permission
to resume the old batch. Deployment alone activates no historical grades.

An explicit request for mathematical work makes the final value worth eight
points. The other two come from the visible method, rigor and clarity. The
math rubric weights these dimensions at 35, 25 and 15, normalized by 75.
Compute the blend before rounding to one decimal. A request for two ways to
write a number is a format request. Private thinking and the model's reasoning
mode have no bearing on whether the prompt requires a demonstration.

A deterministic pass checks the visible working before masking the operands.
It excludes hidden thinking and explicit final answer blocks. A demonstrably
false equality, modular residue or product for a defined consecutive sum
sets rigor to zero. The judge retains responsibility for method and clarity.
The checker gives no additional credit when comparisons agree or it cannot
parse the steps. Its bounded integer grammar does not prove arbitrary algebra.
The detail view reports the conflicting values and original blind rigor.
Both saved readings and new results use this rule, in groups of four per
event-loop turn. The main ranking reads the resulting projection without
rewriting responses or replay receipts. This requires no new inference.

An integer fraction and decimal separated by a comma and space can form one
answer when they are exactly equal. Reference tolerance never resolves a
disagreement between these two representations.

A conflicting conclusion or missing required rubric leaves the grade pending.
The ranking drops it from the scored set while the generation ledger retains
the attempted question. The detail view separates the recorded score, answer,
work and ranking score. Series summaries count checked attempts, including
repeats. Only graded questions enter the usual per-question means.

The proof judge sees the task and a redacted excerpt of the visible working.
The input builder removes explicit conclusions and masks numeric answers
in the remaining steps. It omits the reference, original rubric, correctness
verdict, prior scores and hidden thinking. Arithmetic may still allow a judge
to infer the answer. A response without working receives zero for proof.
Two opposite attention probes remain mandatory. For an answer without
working they check for a present and an absent literal on the redaction
marker, avoiding ambiguity about whether withheld content counts as empty.

Blind proof requires both an active math qualification and a matching blind
qualification for that same frozen judge. Run the authored controls as a
dedicated queued grading request. Use the normal grade-replay envelope and
dispatch binding with `purpose: "numeric-blind-qualification-v2"` and
`sources: []`. The service alone supplies the eight cases. The judge must
preserve method and score across correct, changed and omitted conclusions
on two problems, reject unsupported working and penalize a false intermediate
step. The minimum method and weighted mark are 8, the maximum variation
per dimension is 1, and the arithmetic error must cost at least 2 in rigor
and 1 overall. Check the released receipt and
`GET /api/benchmark/judge/qualifications/:id/blind-reasoning`.
A completed test can have a failed verdict. Only `qualified` permits scoring.

A current saved response with an unambiguous correct or incorrect number
can receive one blind reading. Set `replay.purpose` to `numeric-reasoning-v2`
in the approved operator plan. The queue, source hashes, independent
math qualification, attention controls and release checks apply. An included
subscription receipt must verify the original isolated execution. Only
the three proof dimensions enter the blend. Prior nonblind grades remain in
history. Missing, rejected or unqualified proof leaves the ranking pending.

## Matched campaign

1. Record the decision and primary metric before running. Fix model digests, runtime, quantization, sampling settings, seed list, judge identity and qualification, scorer version, weights, catalog revision and ordered prompt fingerprints. Keep the same output and context limits for both candidates. Record hardware and offload. Across hosts, timing measures a deployed configuration.
2. Compare reasoning off and on separately. Use the same full catalog for both candidates in each mode. Start with one common seed. Alternate candidate order in blocks and exclude warm-up from timing. Preserve old evidence. Use a distinct campaign and check the selected cohort before interpreting the table. A new batch alone may reuse existing evidence.
3. Schedule live work through the [heavy-work queue](../../docs/HEAVY_WORK_QUEUE.md). Verify admission, record task and run identities, and reconcile interrupted launches before retrying. Keep counted output-limit failures as zeros. Reconcile infrastructure failures separately. Resume only missing prompts with unchanged settings.
4. Inspect the matched per-question bootstrap interval for the weighted quality gap. An interval containing zero leaves the comparison unresolved. Individual margins do not establish equivalence. Intervals are pairwise and do not adjust for multiple comparisons. Confirm the chosen pair on fresh tasks before switching production.
5. For a decision that warrants confirmation, use two more distinct seeds. The control panel checks three seeds on a fixed sample. Keep control-only repeats outside the scored cohort for exploratory diagnostics. They cannot unlock a lead in that cohort. To qualify without overweighting controls, repeat the whole catalog evenly in the scored cohort and verify seed counts per question. The badge checks the control panel only. Inspect reversals and grade variability separately.
6. Export the Models CSV with comparisonStatus. A paired lead requires the same cohort, limits, judges and scorer, authoritative grading, complete paired evidence against each complete competitor, all peer-minus-leader intervals below zero, and completed seed controls. A positive result says nothing about incomplete competitors. The badge does not verify every runtime setting or a minimum useful gain.

## Role screens

Each subset uses the mean of the observed per-question means, with equal weight per question. Domain sizes affect the result. Missing domains or incomplete coverage limit interpretation. Subsets never inherit the overall interval.

| Screen | Catalog domains | Independent acceptance test |
| --- | --- | --- |
| Big Brain | Agent, coding, reasoning, math | Blind review of held-out multi-step tasks with verifiable outcomes |
| Nestor | Instruction, translation | Québec French voice turns, interruptions, task success and time to first audible reply |
| Coding Team | Coding, agent | Same isolated repository revision and task, fixed tool and time budgets, hidden regression tests, success rate and elapsed time to passing tests including failures as timeouts |

Keep latency, throughput, budget failures and quality separate. Preserve the incumbent if results remain ambiguous.
