# Measuring collaboration

**Measure collaboration** on the [Benchmark page](../../docs/OPERATOR_UI.md#benchmark-collaboration)
asks whether sharing information improves the final answer on a fixed task.
The unit of comparison is the strategy on **one task and repetition**. One
qualified candidate plays every seat and the chair. The experiment isolates
information sharing from changing the model or adding specialist roles.

## Plan and check without inference

From the repository root with the Benchmark dependencies installed, run

```sh
npm run --silent evaluate:collaboration --prefix benchmark -- --plan
npm run --silent evaluate:collaboration --prefix benchmark -- --dry-run --suite math
npm run --silent evaluate:collaboration --prefix benchmark -- --dry-run --suite repo
```

The plan lists task IDs and fingerprints, sampling, call count and maximum
output. Select a subset with `--tasks id,id` in the desired order. Reusing an
ID inside a task set is invalid. The dry run sends the authored answers
through every stage and grader, including the draft format. It reports
`reference_check`, simulated call count and zero model calls. Neither command
needs a database, an inference host or an admission. Neither creates results.

| Option | Range | Default |
| --- | --- | --- |
| `--suite` | `math`, `repo` | `math` |
| `--seats` | 2–4 | 2 |
| `--tokens` | 256–4096 base tokens | 1024 |
| `--repeats` | 1–5 per task | 1 |
| `--seed` | 1–2147000000 | 101 |

## What changes between strategies

For `k` seats and a base of `t` tokens, every strategy can generate at most
`(2k + 1) × t` tokens per trial. Each member splits `2t` between a draft
and a revision. The chair gets `t`. Solo gets the entire allowance in one
call. No phase borrows unspent tokens from a previous call.

| Suite | Draft per member | Revision per member | Default draft / revision / chair | Default solo |
| --- | --- | --- | --- | --- |
| Math | `ceil(t / 4)` | `2t − draft` | 256 / 1,792 / 1,024 | 5,120 |
| Repository repairs | `t + floor(t / 16)` | `2t − draft` | 1,088 / 960 / 1,024 | 5,120 |

Math gives more room to review a short answer. Repair drafts need space
for both a check and a complete diff. At the default two seats the four
strategies together use 12 distinct calls per trial. The maximum actual
output is 19,456 tokens for math and 16,128 for repairs if the base is 1,024.
Input length, actual generation and elapsed time can differ.

| Strategy | Draft | Information during revision | Final selection |
| --- | --- | --- | --- |
| Solo | One call at the entire allowance | None | Its answer |
| Independent | Same k blind drafts | Own draft | Common chair |
| Council | Same k blind drafts | Own draft and all complete peer drafts | Common chair |
| Note board | Same k blind drafts | Own draft and the checks peers posted | Common chair |

Every team member has the same neutral role. Each draft requests a
single-line `CHECK:` with a verifiable claim or test, then the proposed answer.
Only the first 360 characters of that line's payload can be shared on the
board. A missing check leaves that entry empty. The board is a fixed snapshot
of the first round. Peers never see concurrent revisions or verifier output.
Council shares its rebuttal and synthesis message builders with Core. This
controlled two-round comparison does not reproduce a heterogeneous panel,
human chair interventions, web search or external runtimes.

All three chairs receive the complete available drafts and revisions. A
chair must give one answer in the original format. Grading begins only after
that answer. The independent team controls for extra attempts, self-review
and synthesis. Compare Council and the board against that team to estimate
the effect of showing peers' work at revision. Compare them against solo to
assess the whole strategy within a fixed output allowance.

In protocol v2 the first team to run generates the blind drafts once.
All teams receive exactly the same ordered answers, notes and truncations.
Their hashes, receipts and private draft grades must match. Reuse ends
at the task and repetition boundary. Reviews and chairs still run separately.
Even identical synthesis inputs and seeds may yield different verdicts.
The report counts those disagreements. Historical v1 reports retain their
original budgets and independently generated drafts.

Order rotates across tasks and repetitions. Each repetition adds 1,000
to the starting seed. Each task adds its zero-based index times `2k + 1`.
The solo call and first seat use that trial seed. Subsequent drafts,
revisions and synthesis increment it by one in order, identically for all
teams. With the same task order the first repetition matches the v1 seeds
for a single run. For five repetitions starting at 101, the starting seeds
are 101, 1101, 2101, 3101 and 4101. The full two-seat plan requires 360
math calls and 780 repair calls.

## Patch feedback before selection

The repair runner checks the extracted diff with `git apply --check` on
fresh copies of only the editable prompt files. Each member receives a
diagnostic on its own draft. The board carries only the peer's posted note.
The chair sees diagnostics for all submitted proposals. Feedback is limited
to applicability, missing or truncated patches, invalid scope, malformed
diffs, context mismatches and incorrect hunk counts. A second check with
`--recount` can identify a count error and provide the old and new line
counts. It never rewrites or accepts a candidate for grading. Git error text,
private files and test outcomes stay out of the prompts. Checks on solo and
final answers are recorded for analysis only.

## Scoring and interpretation

- **Math** uses the hard catalog's six exact integer prompts. A single
  integer must match with zero tolerance.
- **Repository repairs** use the 13 authored fixtures. The candidate sees
  the stated task, allowed files and public test. Each patch must apply in
  a fresh scratch tree, stay in scope and pass public, withheld and applicable
  regression tests. Candidate commands run with a five-second timeout per
  test, a read-only checkout, private temporary storage and no network.
  The runner requires Git and a working Linux Bubblewrap sandbox with
  namespace isolation. Run the offline check in the intended environment.
  A default Docker security profile can deny namespace creation even when
  Bubblewrap is installed. In that case, run the CLI in a Linux checkout with
  the same Benchmark configuration. Keep the service permissions intact.
  No unsandboxed fallback exists for this suite.
- Empty or token-limited responses fail and supply no usable partial answer.
  Failed reference checks or unavailable isolation stop the comparison.
  The reference answer and test verdicts never enter a live model request.
- **Final accuracy** counts the selected answers that pass. The fraction of
  trials with at least one correct revision measures what was available to
  the chair. It cannot substitute for the final accuracy. A chair miss loses
  a correct revision. A chair solve succeeds when every revision failed.
- **Corrected** and **regressed** count individual transitions from wrong
  to right and right to wrong. Exact matches to another participant's draft
  are descriptive. A visible note need not contain that participant's answer,
  and matching text does not prove the cause of a revision.
- Each of the six pairwise comparisons counts wins, ties and losses. The
  signed change is the first strategy's accuracy minus the second's in
  percentage points. The seeded 95% bootstrap averages repetitions within
  each task before resampling tasks. With fewer than three tasks there is no
  interval. Fewer than ten tasks triggers a small-sample warning. Treat these
  sets as diagnostics. Neither one establishes a general advantage.
- Per-strategy totals include the full standalone cost of the shared drafts.
  Campaign totals count each dispatch once and show draft calls saved.
  Elapsed time covers sequential orchestration, dispatch receipts, inference
  and patch checks. Grading time is separate. The report includes results
  by starting seed and individual trial outcomes. Missing input counts stay unknown.
  An invalid output count or a known context overrun invalidates the run.

## Approved live run

Use the [heavy-work queue's operator procedure](../../docs/HEAVY_WORK_QUEUE.md#custom-coding-work)
for a separately authorized campaign. Link the coding session and task or
issue, name the host, expected duration and permitted window, then keep the
original request ID and dispatch receipt. Complete the offline checks before
the approved start. A plan or a reservation alone cannot launch a run.

The runner uses the configured Benchmark database, service credentials and
`CORE_URL`. Supply the one candidate and host from the approved plan at
execution. Keep the approved inputs outside Git. For example, after the
operator dispatch fence has been crossed for a matching plan, run

```sh
npm run --silent evaluate:collaboration --prefix benchmark -- \
  --live --suite math --seats 2 --tokens 1024 --repeats 1 --seed 101 \
  --request-id "$QUEUE_REQUEST_ID" --core "$CORE_URL" \
  --host "$BENCHMARK_HOST" --model "$BENCHMARK_CANDIDATE"
```

The runner verifies the references before taking a managed workload and an
exact host claim under `collaboration-<request-id>`. Core must attest every
distinct output cap on the same qualified artifact, runtime and verified context.
The runner uses final-only mode, checks the artifact before each call and
keeps native heartbeats active. It never edits the host pin. The report
becomes available only after all trials and both native releases succeed.

The private `CollaborationRun` journal has one entry per request ID. It
holds the plan and contract identities, call hashes, counts, grades, pending
dispatch and native release receipts. It stores no raw answers, private
reasoning, prompts or test output. Preserve the native evidence when closing
the queue's operator receipt. A lost reply requires reconciliation with that
same identity. An identical invocation reads the existing entry without
launching. Changing a plan under an existing ID fails. A stuck
`preparing`, `running` or `reconcile` entry needs inspection by the native
owner. Never clear a quarantine or substitute another launch for a missing
receipt.

## Read-only API

Through the gateway, use `/benchmark/api/benchmark/collaboration`. Inside
Benchmark, omit the first `/benchmark` prefix.

| GET suffix | Result |
| --- | --- |
| `/plan?suite=math&seats=2&tokens=1024&repeats=1&seed=101` | Plan, optionally filtered by comma-separated `tasks` |
| No suffix | Most recent 25 experiments, including incomplete states |
| `/<request-id>` | Plan, contract identifiers and status, plus results for completed runs |

The API omits private host addresses, raw journals and restoration proofs.
These experiments create no leaderboard, routing or qualification evidence.
