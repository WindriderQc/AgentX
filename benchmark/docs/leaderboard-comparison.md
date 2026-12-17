# Comparing configurations

The Models table selects the widest eligible series per model, host and reasoning mode, breaking coverage ties by recency. Sorting by score orders observations. Search does not redefine the comparison group. A row can therefore have a peer outside a search result. Open the series for protocol details. The series view retains its own ranking rules.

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
