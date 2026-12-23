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

The plan lists task IDs and fingerprints, sampling, maximum calls and maximum
output. Select a subset with `--tasks id,id` in the desired order. Reusing an
ID inside a task set is invalid. The dry run sends the authored answers
through the selected strategy and grader, including the draft format. It reports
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
for both a check and complete replacement blocks. At the default two seats the four
strategies together use 12 calls per math trial and 9 to 12 per repair trial. The maximum actual
output is 19,456 tokens for math and 16,128 for repairs if the base is 1,024.
Input length, actual generation and elapsed time can differ.

| Strategy | Draft | Information during revision | Final selection |
| --- | --- | --- | --- |
| Solo | One call at the entire allowance | None | Its answer |
| Independent | Same k blind drafts | Own draft | Revision or common chair |
| Council | Same k blind drafts | Own draft and all complete peer drafts | Revision or common chair |
| Note board | Same k blind drafts | Own draft and the checks peers posted | Revision or common chair |

Every team member has the same neutral role. Each draft requests a
single-line `CHECK:` with a verifiable claim or test, then the proposed answer.
Only the first 360 characters of that line's payload can be shared on the
board. A missing check leaves that entry empty. The board is a fixed snapshot
of the first round. Peers never see concurrent revisions or verifier output.
Council shares its rebuttal and synthesis message builders with Core. This
controlled two-round comparison does not reproduce a heterogeneous panel,
human chair interventions, web search or external runtimes.

When needed, a chair receives all available drafts and revisions and
returns one answer in the original format. It never receives grades. The independent team controls for extra attempts, self-review
and synthesis. Compare Council and the board against that team to estimate
the effect of showing peers' work at revision. Compare them against solo to
assess the whole strategy within a fixed output allowance.

Since protocol v2 the first team to run generates the blind drafts once.
All teams receive exactly the same ordered answers, notes and truncations.
Their hashes, receipts and private draft grades must match. Reuse ends
at the task and repetition boundary. Reviews and chairs still run separately.
Even identical synthesis inputs and seeds may yield different verdicts.
The report counts those disagreements. Historical v1 reports retain their
original budgets and independently generated drafts. Historical v2 repairs
retain model-authored diffs and the original chair verdict.

Order rotates across tasks and repetitions. Each repetition adds 1,000
to the starting seed. Each task adds its zero-based index times `2k + 1`.
The solo call and first seat use that trial seed. Subsequent drafts,
revisions and synthesis increment it by one in order, identically for all
teams. With the same task order the first repetition matches the v1 seeds
for a single run. For five repetitions starting at 101, the starting seeds
are 101, 1101, 2101, 3101 and 4101. The full two-seat plan requires 360
math calls. The full repair plan allows 585 to 780 calls. Skipping
a synthesis leaves the next trial and all other strategies on their original
seeds and budgets.

## Repair draft format

For repository repairs, v4 gives the first round a single format. The first
line contains a concrete check. Complete replacement blocks start on the
next line. A draft for an unrelated example might read

```text
CHECK: double(4) returns 8.
REPLACE src/example.js 2 2
  return n * 2;
END
```

The parser removes this leading line only for drafts. The board shares the
check, and Git checks the remaining edits. The joint count in the report
requires both a nonempty check and an applicable patch in the same draft.
It measures format compliance. The executable tests measure correctness.
A missing check leaves the board entry empty. An invalid patch can still
accompany a useful check.

Solo, revisions and synthesis retain the v3 blocks-only request. Reviewers
and the chair can receive different evidence as drafts change. Both the
draft question and the final question contribute to the task fingerprint
from v4 onward. The v5 and v6 plans change selection with the same questions. The math suite keeps the v3 plan and prompts. Historical v1 through v5
requests replay their recorded protocol without starting a new evaluation.

## Deterministic repair patches and revision fallback

Since v3, the editable files have numbered lines. Each repair answer gives one
or more replacements against those originals. The following example replaces
line 2 with two lines. The numbers and the `|` separators stay out of the
replacement text.

```text
REPLACE src/example.js 2 2
  const value = read();
  return value;
END
```

Both line numbers are inclusive. An empty block removes the specified lines.
To insert lines, replace an adjacent line and include it in the result.
Separate blocks can target distinct ranges or files in any order. An
unclosed block, trailing prose, an invalid range, overlapping edits, or an
unlisted path rejects the entire proposal. A no-op cannot count as a patch.

Benchmark constructs the changed contents in memory in original coordinates.
It emits a single unified hunk per changed file in fixture order. File paths,
old lines, context, counts and line endings come from the editable originals
and the computed result. The model never sets Git metadata. The exact diff
passes through `git apply --check` on fresh copies of only the editable files.
The isolated grader receives that same diff. No relaxed application, repair
of malformed replies or test feedback occurs.

Each reviewing member sees only its own draft diagnostic. The board carries
only a peer's posted note. The chair sees diagnostics on all proposals.
Diagnostics use fixed messages and omit Git errors and private file names.

In **v6**, Benchmark completes every revision, grades each physical answer
once and takes the **first applicable revision passing the public test**
in seat order. This rule is recorded as
`revisionPriority: first-public-passing-revision`. If a revision qualifies,
the team skips synthesis. Otherwise it sends all proposals to the chair,
with the original seed and token cap. An inapplicable chair answer still
uses rule 1 below. No revision can qualify for rule 2 in that case.

Historical v5 always requests a synthesis before grading. Its two
mutually exclusive fallback rules apply to the original chair answer.

1. If the patch cannot apply, take the first applicable **revision**.
   This is the v3 and v4 rule. A failing replacement gets no second chance.
2. If the patch applies and fails the public test, take the first applicable
   **revision** that passes that test. The plan records this rule as
   `publicFallback: first-public-passing-revision`. In v3 and v4 an applicable
   chair patch always stood.

Keep the original answer when it passes the public test or no revision
qualifies. Solo, drafts and math never participate in fallback. A rejection
before execution supplies no public test signal. The selector uses only
patch applicability and the isolated grader's public pass flags. A revision
that passes the public test but fails a withheld or regression test still
wins over a later fully correct revision and scores a failure. Neither the
combined grade nor any test output goes into a model request. Reusing the
existing verdict adds no test execution, model call or output budget.

The report distinguishes raw and selected results.

- **Revision priority** shows how often a revision was chosen directly,
  how many passed all tests, and the number of actual chair calls and passes.
  Each trial records its direct seat in `directSeats`. The journal records
  `directSeat` on that arm and has no synthetic chair receipt.
  Only actual chair answers participate in chair patch counts, misses,
  solves or comparisons of identical chair inputs. A skipped chair has
  no measured counterfactual verdict.
- In v6 the planned calls and output are ceilings. The report checks that
  each missing dispatch and its unused cap correspond to exactly one
  verified priority choice. `execution.skippedSyntheses` counts these choices.
- The selection table gives the original success count, replacements,
  recovered passes, and how many selected answers applied and passed.
  Individual trials identify the seat and original failure on replacement.
  In v5, **Fallback by cause** splits team replacements and recoveries by
  the original problem. The public counts exclude inapplicable syntheses,
  even if the selected revision subsequently fails the public test.
- Final accuracy, per-seed counts and paired contrasts use the selected
  verdicts. The difference between original and selected success counts
  measures the observed contribution of fallback on these same calls.
  Comparing v3 with v2 also changes the repair prompt and output format.
  Comparing v4 with v3 isolates the first-round format change in the prompts.
  For v5, subtract `selection.publicFallbackPassed` from the final pass
  count to recover the v4 policy's result on the exact same generations.
  A separate v4 run can also differ because the sampled answers changed.

## Scoring and interpretation

- **Math** uses the hard catalog's six exact integer prompts. A single
  integer must match with zero tolerance.
- **Repository repairs** use the 13 authored fixtures. The candidate sees
  the stated task, numbered editable files and public test. Each patch must apply in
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
  A truncated chair answer may trigger revision fallback from v3 onward.
  Failed reference checks or unavailable isolation stop the comparison.
  The reference answer and test verdicts never enter a live model request.
- **Final accuracy** counts the selected answers that pass. The fraction of
  trials with at least one correct revision measures what was available to
  the chair. A chair miss means the original synthesis failed despite a
  correct revision. A chair solve succeeds when every revision failed.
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
holds the plan and contract identities, call and generated patch hashes,
counts, grades, fallback choices, pending dispatch and native release receipts. It stores no raw answers, private
reasoning, prompts or test output. Preserve the native evidence when closing
the queue's operator receipt. A lost reply requires reconciliation with that
same identity. An identical invocation reads the existing entry without
launching. Changing a plan under an existing ID fails. A stuck
`preparing`, `running`, `stopping`, `finishing` or `reconcile` entry needs inspection by the native
owner. Never clear a quarantine or substitute another launch for a missing
receipt.

## Owner stop and resume

Use a second operator shell in the Benchmark service with access to the same
private database. The owner boundary is shell and database access. The
browser shows the commands and makes no control requests. Use the exact
queue request ID without the `collaboration-` workload prefix.

```sh
node scripts/collaboration-evaluation.js --stop --request-id "$QUEUE_REQUEST_ID"
node scripts/collaboration-evaluation.js --status --request-id "$QUEUE_REQUEST_ID"
```

The first command durably changes a stop-aware `preparing` or `running`
entry to `stopping`. Repeating it keeps the original request time. Each
dispatch and verdict checks that state in its journal write. Once the final
verdict has committed the run is `finishing` and the stop window is closed.
An older runner cannot accept a stop. Keep the live process running.

* A dispatch already committed drains with its normal heartbeat and timeout.
  A terminal answer from the exact model is discarded before grading. If
  grading has already started the journal refuses the verdict. The runner
  verifies ownership, restores the host and releases the managed workload
  without waiting for claim expiry.
* Wait for **both** `stopped` and `released: true`. A stop request, a dead
  process or elapsed time alone cannot prove release. An uncertain dispatch
  or release stays in `reconcile`. Check the original native receipts.
* Close the original [operator dispatch](../../docs/HEAVY_WORK_QUEUE.md#custom-coding-work)
  as `cancelled` with its release proof. Release only its own maintenance
  lease and check the Core restart gate for other work. The CLI has no
  authority to close other owners' reservations or restart Core.

The unscored journal preserves the partial trial for audit. A checkpoint
keeps only the contiguous prefix of complete task/repetition groups, with all
four strategies and matching draft receipts. The unfinished group starts over
with its original seed and strategy order because the runner retains no draft
text. The status command reports the discarded calls, next trial and remaining
budget. For v6, `remainingCalls` is the ceiling for uncompleted groups.
Skipped syntheses in retained groups are excluded. Resuming a v5 checkpoint
keeps the original v5 selector and plan fingerprint. A pre-control `failed` journal needs a matching terminal operator
cancellation and both verified native releases to qualify.

To continue, obtain a **new approved queue dispatch** for the remaining work.
Use the original live command with the same Core, host, candidate, task order,
budget, repetitions and seeds. Change the request ID and add the source ID.
For the math example above, run

```sh
npm run --silent evaluate:collaboration --prefix benchmark -- \
  --live --suite math --seats 2 --tokens 1024 --repeats 1 --seed 101 \
  --request-id "$NEW_QUEUE_REQUEST_ID" --resume-from "$QUEUE_REQUEST_ID" \
  --core "$CORE_URL" --host "$BENCHMARK_HOST" --model "$BENCHMARK_CANDIDATE"
```

The new runner checks the plan and checkpoint, obtains fresh admission and
compares the artifact, runtime, context and cap contracts before generation.
It copies only the verified prefix into its own journal. `callsStarted` counts
new calls. The final report counts retained and new calls once, excluding
discarded work. If status lists a successor, reconcile that ID first. A
second stop continues from that successor. Nothing resumes automatically.

If a resume itself failed, keep the original `--resume-from` ID. After the
native owner has reconciled the failure, an operator may add
`--recover-attempt <failed-resume-id>` on a new approved dispatch. This
retains verified whole trials from that attempt without opening a second
branch from the original checkpoint. The failed journal must carry the
restored host and workload receipts plus the matching Core runtime release
and terminal queue attestation. `--status` shows `recoverable` when these
proofs are present. A running, uncertain or unreconciled attempt cannot
contribute trials.

A missing artifact digest allows one fresh metadata read before dispatch.
A changed digest or a second unavailable lookup stops the run. The CLI
never retries generation on a lost response.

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
