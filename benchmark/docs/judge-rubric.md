# Judge rubric

How the decomposed judge grades one response, and why each rule exists. The
question bank is `src/services/decomposedJudgeQuestions.js`; the aggregation is
`src/services/decomposedJudge.js`; per-category weights and the primary
dimension are `src/services/scoring/scoringConfigs.js`. See the [scorer version and compatibility rules](../src/services/scoring/scorerVersion.js).

## One question per call

Each question is asked on its own, with the task, the expected answer (when
one exists) and the response. The judge answers one word. The prompt states:

- YES means the response clearly satisfies what the question asks; NO means it
  does not; NA is allowed only on a conditional question, when the task does
  not call for that at all.
- Judge only what the task asks for. Do not require properties the task did
  not request.
- The expected answer is a reference for meaning and correctness, not required
  wording. A different response that is equally correct earns YES.
- Evaluate the aspect independently: a wrong value does not make the format
  wrong, and good style does not make a wrong answer right.

## Question rules

- **Positively keyed.** YES always earns credit. Calibration on six judges
  showed that every model, larger ones more, answers "is anything wrong?"
  questions by overall impression rather than by wording; a response identical
  to its expected answer lost two points that way.
- **Conditional questions start with "If"** and carry `conditional: true`. An
  NA answer removes the question from the dimension's weight. NA on any other
  question is read as NO, so a judge cannot dodge a question it should answer.
  A dimension whose every question is NA has no score and drops out of the
  average.
- **Anchored to the task.** Secondary dimensions ask about what the task or the
  expected answer requires (its boundary values, its stated constraints), not
  about robustness or efficiency in the abstract.
- **One counted question per category.** "Compared with the expected answer,
  how many of its key points are missing? Count them." (for code: requirements
  not met; for translation: words mistranslated or omitted; for creative: form
  constraints violated). The judge answers 0, 1, 2 or "3 or more", worth 1,
  0.66, 0.33 and 0 of the question's weight. Yes/no questions separate wrong
  from right; the count separates "correct but thin" from "correct". A counted
  question never offers NA, and an unreadable count is an error rather than a
  zero. A standalone final count takes precedence over numbered reasoning;
  decimals, exponents and numeric prefixes of prose are not count verdicts.
- **Creative form is primary.** A "haiku" without 5-7-5 or a dialog when a
  story was asked is wrong, not weak; imagery and engagement are judged among
  pieces that are in the requested form.

## Aggregation

Each dimension is the weighted share of credited questions, 0–10. The overall
score is the weighted mean of the dimensions using the category weights, then
**capped at the primary dimension plus one point**. Without the cap, a wrong
answer collected up to 7.5 points for clarity and style. The primary dimension
is correctness for coding, accuracy for reasoning, knowledge and translation,
answer correctness for math, constraint compliance for instruction and
relevance for creative. The result records `primary_cap` with the uncapped
score.

A **secondary bound** then holds the overall score to a dimension the task's
quality rests on, plus a margin. Without it, a correct answer that was
inefficient, thin or flat kept about 8: its primary dimension was full and its
weakness sat in a dimension weighted 0.15 to 0.20. The bounds are:

- **Coding efficiency + 4.** Efficiency is judged against the expected
  answer's level, so it binds only where the task sets one. A correct but
  O(n) prime test scores 6, not 8.
- **Creative originality + 4 and engagement + 4.** A well-formed but flat
  piece scores 4, not 6.6.
- **Instruction completeness + 1,** like a primary dimension: content the
  instruction requires is as much the task as its constraints. A one-line
  summary that drops two of three key points scores 6.3, not 8.5.

At a margin of 4, a dimension at 0 holds the answer at 4 and a dimension at 6
or more never binds. A dimension with no applicable question sets no bound.
The result records `secondary_bounds` with each dimension, its margin and
whether it bound. The reference scorer has no dimensions, so no bound applies
there.

## Category gates

A gate is one yes/no question a response must pass before its grade means
anything for the category (`src/services/scoring/categoryGates.js`). A response
that fails it is bounded at 1, whatever its other answers, on the decomposed
and the reference path alike. Translation is gated on the target language:
"Is the response written in the language the task asks the text to be
translated into?" The judge answers on the language only, not on accuracy or
completeness, and names, code, placeholders and terms the task keeps unchanged
do not count against it.
Without the gate, a faithful translation into the wrong language kept its
accuracy and scored 4.5 to 7. The result records `gates` with each answer; an
unanswered gate leaves the grade unscored like any failed judge call.

## Attention check

After the questions, two known-answer probes are asked on the same response:
one whose answer must be YES, one whose answer must be NO. A judge that
answers by disposition fails exactly one. The outcome never changes the score;
`judgeConfidence` marks the result for review and caps confidence at 0.3. An
unanswerable probe leaves the check unknown.

## Numeric answers

Starting with scorer 2.24.0, a single number on the last nonempty line takes
precedence over intermediate calculations such as `total = 80 - 28`. An
explicit final answer or a boxed value still takes priority. The extractor
rejects conflicting bare numbers on consecutive lines and checks for a choice
or rejection split across lines. It selects the answer before comparing it
with the reference. A correct result with working can still fail a
`number_only` format check.

The change applies to numeric checks across categories. Grades from earlier
versions stay in their original series without automatic carry-over.

### Replaying saved numbers

An operator can run a one-time correction in the Benchmark container with
`MONGODB_URI` set. Preview the entire eligible population, including previous
passes. Review the IDs, old and new grades, and skipped counts before applying
the digest returned by the preview. Set `PREVIEW_DIGEST` to that value.

```sh
node scripts/migrate-numeric-grades.js --dry-run
node scripts/migrate-numeric-grades.js --apply "$PREVIEW_DIGEST"
node scripts/migrate-numeric-grades.js --dry-run
```

This replay uses the 2.24.0 scorer on embedded 2.23.0 strict numeric math
answers with a number-only contract. It makes no model calls. It requires
an authoritative completed batch, a matching prompt and contract, a complete
response, a reproducible composite score and an unchanged format result. It
leaves excluded, reviewed and judge-dependent answers alone.

A changed grade and its previous values in `scorer_history` are stored in
one conditional update per answer. A changed preview prevents any writes.
If a write conflicts or the process is interrupted, preview again to see
which corrections remain. A second pass skips revised answers.

The leaderboard uses the corrected quality and composite scores. It shows
`numeric_scorer_version` counts separately from the source `scorer_version`.
The original batch, cohort, coverage, timing and judge qualification remain
intact. This correction does not authorize continuing a batch under new
settings. The results explorer shows both grades, their versions and the
revision date.

## Executable correctness

A coding prompt that carries `reference_tests` is not read by the judge for
correctness. The candidate's program is extracted from the response and run
against the authored cases in the code runner. Every case passes or the answer
is wrong; partial credit is the passed weight fraction, below 1, and only
orders wrong answers among themselves, so a wrong program stays in the wrong
tier (overall at most 2). No program, a load error, a crash, a timeout and runaway output
score 0 with their status recorded. The judge still asks the clarity,
efficiency and robustness questions; the correctness questions are skipped,
the executed score enters the weighted average, and the primary-dimension cap
bounds the overall by it. A runner that cannot answer leaves the row unscored
and asks for review; the judge is not asked to guess instead. Rows record
`execution_result`, `code_extraction` and `correctness_source: executable`.

## Calibration

`POST /api/benchmark/judge/calibrate-accuracy` grades the calibration set and
reports agreement within one point, MAE, correlation, the identity check, the
keying-bias diagnostic, the attention-probe summary and pairwise ordering
accuracy (ties counted half).

The set (`benchmark/data/judge-calibration-set.json`) covers every catalog
category with authored responses and reference grades. A case scores on the
path of the catalog prompts it mirrors through the fields it carries:
`reference_tests` run the code, a `reference_answer` selects the reference
scorer, and `judge_criteria` become the decomposed judge's specific criteria.
Every case carries catalog-style criteria, and every category has the three
tiers. Knowledge, reasoning, coding and translation have cases on the
reference path, as some of their catalog prompts do. Translation also has
cases without a reference answer and a faithful translation into the wrong
language on each path. Agent cases are judged against their planted findings.
Math cases the judge grades answer in a form the numeric extractor does not
settle, as such answers reach the judge in production. A case settled without
the judge (a deterministic check, a quick match or executed tests) still counts
in the run's overall figures but not in the judge's validation for its
category. Changing the set changes its fingerprint, so every judge has to be
calibrated again before its grades qualify.

A judge **qualifies** after scoring every reference with ordering accuracy
of at least 85 % (half credit for ties), MAE at most 1.5 and no failed
attention probe. A response identical to its expected answer must also
receive 10 within the case tolerance. The default tolerance is one point,
so 9 passes and 8.9 fails. Absolute agreement and correlation are diagnostics.
The response names the criteria and which ones a run failed.

New runs compare the limits before rounding the displayed averages.
The report and the saved metrics include `qualification_counts`. Error is
summed in tenths of a point, the precision of the per-case grades. An
ordered pair earns two half-points and a tie earns one. For example,
64.6 points of error over 43 cases exceeds 1.5, even though the displayed
MAE is 1.50. Category validation uses the same precision. Prior records
without these counts keep their original decisions, including when
recovering a lost publication acknowledgement.

## Grader qualification and the qualification card

Every completed `calibrate-accuracy` run is recorded (`JudgeQualification`,
append-only, per-case grades kept). A record qualifies one exact frozen execution
contract: the judge model, host, artifact digest, runtime fingerprint, context and generation
settings, together with the scorer version and current reference set fingerprint.
The newest complete record of that identity decides; a later failing run withdraws the qualification, while a run that did not finish (a call
failed, timed out or was cancelled) neither qualifies nor withdraws. Readiness,
a default selection, completion rate or an older scorer version never qualify a
judge. Result rows carry the qualification contract. Missing or changed artifact,
runtime or settings never inherit a qualification from the same model name.
Consensus participants need their own matching contracts; a missing, non-finite
or out-of-range score does not participate in the median and an unscored
tiebreaker never resolves a disagreement.

- `GET /api/benchmark/judge/qualifications` lists the newest record per judge
  identity and scorer version with its current status and causes;
  `/judge/qualifications/:id` returns one record with its cases. Nothing here
  runs inference.
- The generalist leaderboard attaches `graderQualification` to every row. A
  comparable verdict orders models judged on the same terms; it is
  **authoritative** only when every judge behind the row is qualified for the
  row's scorer version and independent of the candidate. A contributing judge
  identified as the same model (`self_judged`) or sharing a model family by
  name (`judge_same_family`) makes the verdict provisional. Family detection
  is a name heuristic and cannot establish shared weights across aliases.
  A provisional rank carries no
  medal, and `verdict.authorityReasons` / `graderCauses` say why. Scores stay
  visible either way. The deterministic axis does not depend on a judge.
- `GET /api/benchmark/results/:id` returns a `qualification_card` that answers
  five questions separately: product behavior (did the run answer), model
  quality (raw scores, never invented), grader (qualified, and whether it held
  up on this answer: attention probe, review flag, incomplete output),
  environment (an infrastructure failure means the model was not measured) and
  evidence (what proof is missing). The Test Inspector renders it; The Bench
  shows each judge's qualification for the running scorer version.

The 43 authored references are a smoke test, not independent human ground truth;
thresholds are to be confirmed on human-graded references. A calibration item with
`reference_tests` is executed like any coding prompt; without a runner it is
reported as incomplete, never silently judged.

### Resumable accuracy calibration

For a shared host, an operator can run the complete accuracy calibration
in slices of one to four references. The server scores the next contiguous
range of the authored suite. Earlier diagnostics cannot enter the series.
A missing grade or a failed attention check stays in the final report.
The ordinary calibration and the series share the same case scorer,
ordering calculation, thresholds and qualification registry.

Use a separate Core operator dispatch for each slice, with a stable series
ID and a fresh request ID. Both identifiers use a lowercase alphanumeric
or hyphen prefix of up to 48 characters, a hyphen and 32 lowercase hex
digits. The diagnostic queue request uses the request ID as its key,
the exact judge endpoint as its only host and a title starting with
`Calibration ` followed by the SHA-256 digest of the compact, recursively
key-sorted JSON object containing `seriesId`, `requestId`, `offset`, `count`
and `judge`. The judge requires explicit `host`, `model`, `num_ctx`,
`num_predict`, `timeout`, `temperature`, `seed`, `think`, `max_retries`
and a single vote with `voting_count` set to 1.

To evaluate the revised instructions before adopting them, an operator may
include `judge.scorerVersion` with the exact value `2.25.0-rc.2` on every
slice of a new series. Omitting the field selects the active scorer. Core's
intent hash covers the choice. The series, its receipts and its qualification
record keep that version. The model's execution settings stay identical.
A candidate record cannot replace a current qualification, authorize a replay
or change the leaderboard. Read the verdict by its qualification ID.

The second candidate places the evaluation question before the material
to assess on every binary call. Each question retains the same task,
reference, response, answer options and retry rules. Both known-answer
probes still run. A valid wrong verdict remains a failed check.

For a diagnostic before a full run, select `diagnosticSuite: "transfer-v1"`
with the candidate version on every slice. The optional selector belongs
in `judge` for a single series or in **both** judges' `settings` when
planning a pair. This fixed set contains twelve synthetic cases across
agent tasks, reasoning and translation. Its prompts and answers are
distinct from the official references. Its target scores are authored
expectations, not independent human ratings. Keep the set fixed for both
judges. Once the cases have informed a change, use a new held-out set to
measure transfer again.

Read the completed series by ID. Its `diagnostic` includes the summary,
`qualificationFailures` under the same thresholds, and per-case scores
and probe verdicts without response text. The diagnostic always has a
null qualification ID. It cannot authorize regrading or blind controls.
Start the official run with a separate campaign ID and omit
`diagnosticSuite`. The official run uses the original reference set only.

After a successful candidate run that validates math, the operator can
submit the existing blind controls with that exact candidate version,
qualification and temporary judge profile. The control request requires
an empty source list. Its receipt under `GET /api/benchmark/grade-replays/:requestId`
reports the eight readings and verdict. Its suite fingerprint includes the
candidate version. This diagnostic cannot satisfy the active blind check.

Both versions use the same references, criteria, weights, caps and qualification
thresholds. The candidate asks the judge to assess one property at a time.
Conditional checks first test whether their condition holds. Counted checks
count only the requested units. The same instructions and evidence accompany
ordinary questions and known-answer probes. An ambiguous binary answer gets
one constrained retry. A missing probe answer leaves that reading incomplete.
Checks against a reference require evidence in the submitted answer. A
diagnosis alone earns no credit for implementing a fix. Omitting a fact can
lose coverage credit but only incompatible claims constitute a contradiction.

After Core dispatch, add `queueRequestId` and `dispatchId` to that object
and POST it to `/api/benchmark/judge/calibration-series`. The first offset
is zero. Poll `GET /api/benchmark/judge/calibration-series/:seriesId`.
An accepted worker continues after the HTTP response. Only the cursor
and receipts are public to the operator during the series. Wait for the
native release, restore the original host state and finish the Core job
before planning the next slice at the returned offset.

A retry with the same identities reads the existing operation. A confirmed
refusal before scoring allows a new dispatch at the same offset. Changed
settings, judge artifacts, runtimes, reference sets or scorers cannot enter
a running series. Failed slices stop advancement. A judge execution
contract mismatch discards the entire slice. Once the running series
already has a frozen contract, a new dispatch may resume at that same
offset after both native release and the original Core queue termination
receipt are verified. The failed attempt stays in the series. Existing
case scores, including failed attention controls, are immutable.
Reconcile a lost reply by series and request ID. Never replace a running
or uncertain request.

If a judge connection closed with `JUDGE_INFERENCE_TERMINALITY_UNKNOWN`,
finish native recovery and close the original failed queue dispatch first.
Send the original slice body to
`POST /api/benchmark/judge/calibration-series/reconcile`. This operation
requires a matching resolved workload journal, restored Core admission
and terminal queue receipt for the exact dispatch. It only settles an empty
last slice after a verified prefix. It preserves the error and records
the admission ID and receipt digest. It cannot generate a verdict, change
the cursor or start inference. Read the series after a lost reply. A repeated
reconciliation returns the settled series. Resume with a new queue dispatch
at the unchanged offset once the step is failed with a verified settlement.
Use the same judge settings and reference set. The first dispatch after
settlement warms a cold judge under its own admission before the verdict
timer starts. It keeps existing residents, uses the frozen context and
does not add a score. Include this warmup in the reserved window.

If publication was interrupted after the final
release, repeating the identical final POST recovers the preallocated
record ID. Only a completed series produces a qualification record, which
can report either success or failure. The ordinary category, independence
and blind reasoning requirements still apply.

### Place two calibration series

An operator can ask Benchmark to place two explicit judges on a set of
approved hosts. Both planning calls below are read-only. They leave the
existing calibration routes and manually scheduled series available.
Deploy the matching Core and Benchmark versions together before using
a resident judge. Core preserves the pin's load options on all judge
calls, including the three reference checks.

1. POST to `/api/benchmark/judge/calibration-series/plan` with these four fields.

   | Field | Meaning |
   | --- | --- |
   | `campaignId` | A new stable identifier in the series ID format above. Its prefix is also the prefix of the operator request keys. |
   | `hostIds` | One to eight distinct configured host IDs, in preference order. Include only machines assigned to this work. |
   | `judges` | Two objects, each with `digest` (64 lowercase hex digits, different artifacts) and `settings` (the explicit judge fields above except `host`). Use the same scorer selector for both. |
   | `estimatedMinutes` | Integer from 1 to 30 per slice, including load and restoration. |

   Benchmark checks fresh Core status, the queue, protected devices, current
   residents, installed artifact digests and execution contracts. It considers
   both assignments before choosing the hosts. An eligible CPU can have one
   temporary slot beside a permanent pin, a single empty dedicated slot or
   the exact pinned judge. A mapped GPU requires the exact resident judge
   entirely in VRAM. A second GPU resident must match its permanent pin too.
   An idle CPU with all slots assigned to other models stays unavailable.

2. Check `data.mode` and per-host `diagnostics` in judge order. A blocked
   result has no plan. Parallel placement requires distinct non-loopback
   IPv4 machines and disjoint resources in Core. Use the same canonical
   address for all services on a machine. Other compatible pairs alternate.
   Save `data.plan` privately before any submission. It binds both assignments,
   settings, devices, reference set, scorer, runtime contracts and pins.
   This includes the thread and draft settings of every pin, including a
   neighboring resident. A draft count of zero explicitly disables drafting.
   Its fingerprint detects accidental changes. It grants no authority.

3. POST that exact plan to `/api/benchmark/judge/calibration-series/next`.
   This rechecks the chosen endpoints and reads each series. It returns
   zero, one or two `intents`. Each has its own queue fields and slice body.
   Each independent machine can advance while its peer is waiting. A shared
   machine serves the less advanced series first. The first slice has one
   reference and later slices have at most two. A machine rests for 125
   seconds after the terminal Core receipt, including between judges.

4. For every approved intent, supply its `queue` fields to the
   [operator executor](../../docs/HEAVY_WORK_QUEUE.md#custom-coding-work)
   with the coding source, allowed window and a separate private receipt
   path. Check local maintenance ownership, machine headroom and other
   service priorities. Keep separate operator state per series and request.
   After native dispatch, add the two Core IDs to `body` and use the existing
   series POST. Keep the returned `judge.placement` intact on every slice.
   The intent hash covers this proof. A changed pin, device mapping or
   execution contract can refuse even the first slice before inference.
   A pinned judge remains loaded. Restore any temporary slot through the
   native owner, verify the exact residents and close the original job.

5. Repeat step 3 using the saved plan. After a lost reply, reconcile the
   same request in Core and Benchmark. An open or uncertain dispatch never
   authorizes a replacement. After a confirmed pre-scoring refusal or a
   natively discarded empty attempt with a verified failed Core receipt,
   the planner can propose up to two single-reference retries at that cursor.
   `review` requires operator inspection. Never move a started series to a
   different host. Read the final qualification by series ID. Replay and
   blind-control eligibility remain independent checks.

If a window expires before dispatch, inspect the original request in Core.
An expired reservation or a terminal job without a matching series step
returns `review` while visible in the queue. An archived key still belongs
to its original job. Preserve the original IDs and use the native operator
to cancel a missed, unstarted window. After confirming authorization for
a new window, send the saved plan to `/next` with a top-level
`expiredQueueIds` array alongside `manifest` and `planFingerprint`.
Keep the same IDs on later calls, up to eight IDs per plan. Benchmark
rereads Core by ID, including archives. Only a matching
`window_expired_before_start` cancellation without dispatch or operation
evidence yields a distinct stable request key for the same slice. This
neither changes the series nor consumes a scoring attempt. The operator
must still submit the new window and obtain admission.

### Temporary CPU judge for stored answers

Read `GET /api/benchmark/grade-replays/judge-profile/:seriesId` after the
first released slice. This operation checks the frozen judge execution
profile and the permanent pin on a two-slot CPU host. It performs no
generation or reservation. Its fingerprint covers the series, judge
contract, context, host and original pin including its digest. The slot
may still be occupied by calibration. The fingerprint remains stable as
the series advances. A ready profile grants no grading authority.

For an eligible replay add `temporaryJudge` containing only `seriesId`
and `profileFingerprint` to the usual grade replay body and its queue
intent hash. The worker requires the completed series, its current
successful qualification, applicable categories, an independent judge
and a free second slot. Blind controls use the same admission protocol.
The ordinary shared path stays unchanged when this field is absent.

The worker takes exclusive workload admission and a native Benchmark
host claim for one small batch. It checks the exact pre-claim resident,
renews the claim during scoring and requires Core to restore that
snapshot before releasing admission. Only jobs with both receipts can
contribute grades or authorize blind reasoning. An uncertain outcome
requires reconciliation by the original request ID.

When recovery records the same Core release before the worker, the worker
accepts the identical receipt for its own admission. For an older temporary
judge replay left uncertain with `WORKLOAD_ADMISSION_RELEASE_RECONCILIATION_PENDING`,
first verify termination and restoration and close the original queue
dispatch as failed. Submit the original request body unchanged to
`POST /api/benchmark/grade-replays/reconcile`. Benchmark checks the queue
receipt and the resolved native workload journal independently. Only an
empty grading attempt can release its source reservations. Its original
error and finish time remain visible in storage. Repeating this call
returns the same failed receipt. Grading requires a new queued request.
Blind controls and reasoning-only reviews are ineligible.

### Native inference interruption

A managed standalone calibration stops when its inference times out without a
native completion receipt, an error body is interrupted, a transport connection
fails, an unclassified gateway 502/504 is returned, or Core reports lost, closed, aborted, or quarantined
inference admission. These failures propagate through binary votes, reference
scoring, and calibration cases; they are not unreadable answers or host-busy
retries. No partial calibration is published as a qualification.

Disconnecting a synchronous calibration caller aborts its shared judge signal. The owner
hands uncertain admission to durable recovery and drains its heartbeat rather
than releasing the admission without proof. This handoff is not evidence that
the native generation has stopped or that recovery has completed.

## Comparing a fixed set of questions

The general catalog has ten [ranking difficulty levels](ranking-levels.md).
Its original five execution levels still control inference settings, the
scoring profile and the identity of archived prompts. Quality runs from
0 to 10. Selecting a ranking level in the launcher starts a fresh run of
the exact general prompts at that difficulty, including completed ones.

**Quick ranking** (`ranking-v2`) is the initial choice on a new browser.
It fixes 64 questions across eight categories and all ten ranking levels. Selection
favors agreement with pairwise order in broad historical evaluations. The
short run estimates order, and its scores can differ from full scores.
The usual coverage and calibration rules still apply.

**Full ranking** starts a fresh run of all 165 general prompts across all
five execution levels. It uses full depth without a suite ID or an explicit list of IDs.
To reuse existing answers, choose completion on the leaderboard instead.
The launcher preserves previous selections, including custom test depth.
Light depth samples a prompt per category and selected level.

**Advanced challenge** (`challenge-v1`) is an optional set of twelve level 5
problems spanning counting, constraint solving, code traces, multi-step
transforms and planning. Each requires one JSON object and uses a strict
deterministic check. See the batch history for these results. General sampling,
the leaderboard and qualification exclude the challenges. The challenge has
no effect on the 165-question completion target or the quick selection.
Regenerate the answer keys with `node benchmark/scripts/hard-prompts/challenge.cjs`
from the repository root. The solver tests also exercise correct, incorrect
and malformed answers. Actual discrimination requires observed results.

**Nestor qualification v1** (`nestor-v1`) isolates ten French-language tasks
on evidence, scheduling, intent, permission and data handling. These tasks
use synthetic inputs and measure stated decisions. Use the dedicated tool
qualification harness to verify real calls. Results remain available in
batch history. General sampling and leaderboard scores exclude these tasks.

Read `data.prompt_suites` from `GET /api/benchmark/prompts`. General prompts
are in `data.prompts`, challenges in `data.challenge_prompts` and qualification
prompts in `data.qualification_prompts`.
For an available suite, send its `id` as `prompt_suite`, its exact `levels` and
ordered `prompt_ids` to preflight and batch launch. Omit `depth_config`.
Select a current suite when reopening a template saved with the retired
`core-v1` or `ranking-v1`. Explicit selections must also stay within one scope.

A missing, duplicated or changed member makes the suite unavailable. The
server validates the selection again after library synchronization. Local
document IDs stay outside the digest. Publish a new suite ID and digest
when revising the contract. Keep the question's text or reference aligned
with its checks so earlier results remain distinguishable.

Fixed selection controls only the questions. Compare the scorer, judge and
generation settings independently. On the strict tasks a conclusive mismatch
is terminal. Other deterministic checks may defer to a judge, and executed
code still receives secondary grades. Inspect both fully solved exercises
and passed cases when comparing code.

### Reading the comparison

Use `series=all` on the generalist leaderboard and optionally filter by
`reasoningMode` (`all`, `on`, `off`, `mixed` or `unknown`). Each mode gets
a separate ranking within each protocol. The mode comes from the resolved
request settings across levels. A reasoning trace alone cannot identify a
mode. A false flag without a recorded mode can be a schema default and remains
unknown. Retired prompts keep their own mode, separate from the current
catalog.

**Models** shows one row for each model and host. The two columns independently
prefer the scored series with the most distinct prompts in view, newest on
a tie. If there is no eligible score, the column shows the observation with
the most graded attempts. A short retest stays accessible in the details.
Separate labels preserve mixed or unknown settings. Expand the row for dates,
category scores, JSON checks, judge caveats and links to the underlying series.
The **Both modes** filter requires two measured scores. It does not establish
identical prompts, budgets, sampling or judges.

The default view shows **Quality** across all execution levels, sorted by
reasoning off. Sort by either mode independently. Each mode shows descriptive
positions only when at least two comparable entries cover the whole selection.
A tied score gets the same position. Search and **Both modes** keep these
positions. An order across protocols cannot establish statistical superiority.
**Test series** keeps the full history and ranks within each protocol.
The optional duel in the details examines gaps on common questions.

When sorting a score column, complete entries come first. Among partial
entries the table orders by average level completion, then score. Compute
each level's fraction of distinct covered questions and average the fractions
over levels containing questions in the selection. Each such level has the
same weight. The progress bar shows distinct covered questions over all
questions. Neither calculation adds a penalty to the existing generalist score.

Select a ranking level, the quick sample or a domain in this view to inspect
a subset of the same series. The subset shows the mean of question means
with one vote per covered question. The unfiltered headline retains the
scoring profile and its original weights. Details retain full-catalog
progress and the completion action always covers the whole catalog.
CSV exports one line per displayed mode with the selection, coverage,
descriptive position and original score in separate columns.

For a complete configuration with a known on or off mode, **Repeatability**
shows repeated questions and how many have different grades. A fixed sample
takes the first two questions per domain by a deterministic hash of the
prompt fingerprint. The estimate counts extra generations to reach three
distinct recorded seeds per sampled question. Missing seed histories are
reported separately. The time estimate uses observed generation latencies
and excludes grading. Opening the plan launches no inference.

**Unranked** means the series contains grades but has no eligible score on
the selected axis. The graded fraction counts attempts, including repeats.
**Unscored** means no grade is recorded in the available data. **Not tested**
means there is no series for this mode in the current selection. **Last
tested** includes later observations even when they cannot replace the
displayed score. Expand the row to open a newer test separately.

For an intentional comparison, use the fixed 64 questions with the same
artifact, host, judge, output budget, context and sampling settings. In
**Judge & Tests**, choose **Force off control** for one run and **Force on
A/B** for the other. Check thinking qualification before starting. Complete
each series independently if the additional coverage is useful. A mixed
policy can vary by level and cannot substitute for either control.

**Reasoning budget** defaults to **Use current settings**. With local models
and a local judge, choose **Standard** for routine comparisons (16,384 output
tokens and 32,768 context tokens) or **Extended** for deeper tests (32,000
output tokens and 65,536 context tokens). Either preset turns on reasoning
at every selected level for this run. The output limit covers both thinking
and the final answer. Preflight verifies context for the selected budget.

Switching back to **Use current settings** restores the previous thinking
policy and limits. Presets leave saved settings intact. A changed budget
creates a separate series. Completion keeps the original contract and budget.

The quality ranking counts an attempt as zero when the runtime confirms the
full explicit output budget was spent thinking without a visible final answer.
This requires a rankable direct model, intact input, a current prompt and
no other exclusion. Category averages, uncertainty and paired comparisons
include the zero. Only series with a real grade can rank. The other axes
keep their original grades. The details and series CSV report the number
of zeros as `budgetFailures`. No judge grade is written. A confirmed zero
covers the question for catalog completion. Speed uses graded responses only.
Repeating a question cannot remove a prior failure and results with different
budgets remain separate.

A Full profile can check a reasoning budget above 4,096 tokens. For the
stress probe only, the measured context must be at least 32,768 and the
runtime must confirm both earlier attempts used all 512 then 4,096 tokens
without a visible answer. The final attempt has up to 16,384 tokens and
300 seconds. The same answer checks apply and the profile records each
attempt. Standard and Quick keep their original budgets.

The quality view compares an eligible entry against its series leader on
the same prompt fingerprints. Both must have a known, consistent reasoning
mode. The paired bootstrap resamples questions 2,000 times within category
and level, keeping repeats together and recomputing both generalist scores.
It requires at least 32 questions and at least 10 more questions than occupied
category and level combinations. The displayed difference is the row score
minus the reference score on a ten-point scale. Win and loss counts use
per-question means before weighting.

A 95% interval containing zero leaves the paired comparison inconclusive.
This describes uncertainty from question selection. It cannot establish
equivalence, account for judge bias or estimate run-to-run variation.
Intervals describe individual comparisons without a multiple-testing
adjustment. A separate descriptive comparison is possible across complete
single-entry series sharing the mode, judge names, tier and scorer family.
These comparisons never confer ranks or ties across protocols.

JSON diagnostics use scored responses with a JSON reference and a matching
task contract. Each attempt counts once, including repetitions. Content
checks the parsed answer against the reference or semantic validator. Raw
format checks for a standalone document and any required key set or exact
layout. A correct answer in a Markdown fence can therefore pass content and
fail format. These measures do not change grades or completion eligibility.

### Reading a duel

Expand a model and select **View duel** on an available quality comparison.
The first value belongs to that entry and the second to the named reference.
The mean duration covers the attempts that contribute to each side of the
quality gap, including confirmed budget failures. It excludes judging and
stays unavailable if any contributing attempt lacks a positive duration.
Timing on the main table continues to cover graded answers only.

For up to 512 paired questions the service removes one whole question at a
time from both sides, recomputes the displayed scores, and lists up to five
questions with the largest absolute changes in the rounded difference.
The count of sign reversals excludes exact ties. A change can reflect
coverage penalties as well as the grades themselves. A large change
identifies a question to inspect. It does not estimate its generation
variance. Questions alone in their category and level stay fixed across
bootstrap draws. A repeat count or a difference in grades across attempts
does not identify the source of that variation. Uneven attempts retain
their original weights. The duel never dispatches work.

### Saved-answer checks

For complete visible answers the results explorer compares supported
numeric keys, numeric pairs and closed single-line keys independently of
the recorded score. It accepts a single unambiguous wrapper for the value
check. For a closed line it compares the whole key with the recorded case
policy and displays the saved format verdict. It never runs a stored
regular expression. A numeric pair can have the right shape and wrong
values. Missing evidence, ambiguous extra text and unsupported contracts
can leave the check unknown or absent. A key match alone cannot verify
other instructions. The JSON view also distinguishes an unreadable document
from one that was parsed and differed from the reference.

These are read-only projections. They neither replace recorded evidence
nor change the scorer, ranking, profile qualification or completion plan.

## Completing a ranked model

Each scored entry with prompt fingerprints shows its distinct general
questions with a valid quality score or a confirmed exhausted reasoning
budget against the current catalog. Each model, host and quality cohort
has separate counters. Reasoning on and off progress independently.
Duplicate answers count once. If a question has both a grade and a confirmed
failure it counts as graded for coverage. Other failures, exclusions,
obsolete prompts and pending grades provide no coverage. Coverage and
grader qualification are independent. The peer comparison still reports
the prompts in common with other models.

To start with **Small batch (8 prompts)**, choose a single local model, a
local judge and an explicit thinking policy. This runs one prompt per
domain from Quick ranking, once each. Use this choice only for a fresh
series. Selecting it again repeats the same eight prompts.

Use **Resume** on a partial row to review one live batch. The dialog
defaults to eight missing prompts. Choose one, four, eight, sixteen or
explicitly select the entire remainder. Limited runs finish missing Quick
ranking prompts first and rotate through domains. The limit bounds the
number of candidate answers. Model loading, generation, judging and
restoration times vary. No further batch starts automatically.

A current local campaign with a reproducible
roster, judge and execution settings is required. Benchmark rechecks all
candidate contracts but executes only the selected model and host. It
generates one answer per selected prompt. The ranking presets and completion
disable early stopping for low scores. A question awaiting grading blocks
completion until the answer has been graded. After scoring, refresh the
leaderboard to see cumulative coverage. Use **Full ranking** for a fresh run.

The read-only `GET /api/benchmark/completion` preview takes `model`, `host`
and `cohort`, plus an optional integer `limit` from 1 through 100.
`missing` counts the full remainder. `testCount` counts this batch alone.
To confirm, send only `completion` containing these fields (including the
same numeric limit if selected) and the returned `token` to
`POST /api/benchmark/batch`. Benchmark derives the IDs
from the current catalog and repeats the check after synchronization.
A changed preview requires a new review. Omitting the limit retains the full
remainder behavior. After 64 valid scores out of 165, the default dialog
offers eight of 101. With all eight scored, the next preview has 93 remaining.
The 100-ID limit still applies to caller-supplied lists. The original
preflight, single active batch rule, workload admission and host claims
also apply to completion.
