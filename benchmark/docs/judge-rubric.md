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

A judge **qualifies** on ordering, because the product ranks models: ordering
with ties at half ≥ 85 %, MAE ≤ 1.5, every reference answer at full marks, and
no failed attention probe. Absolute agreement and correlation are diagnostics;
on the authored set, the judge with the best absolute agreement was the worst at
ordering. The response names the criteria and which ones a run failed.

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

### Native inference interruption

A managed standalone calibration stops when its inference times out without a
native completion receipt, an error body is interrupted, a transport connection
fails, an unclassified gateway 502/504 is returned, or Core reports lost, closed, aborted, or quarantined
inference admission. These failures propagate through binary votes, reference
scoring, and calibration cases; they are not unreadable answers or host-busy
retries. No partial calibration is published as a qualification.

Disconnecting the calibration caller aborts its shared judge signal. The owner
hands uncertain admission to durable recovery and drains its heartbeat rather
than releasing the admission without proof. This handoff is not evidence that
the native generation has stopped or that recovery has completed.

## Comparing a fixed set of questions

Difficulty runs from 1 to 5. Each response earns a quality score from 0 to 10.
Custom test depth remains the default. Light depth samples a prompt per category
and selected level. Full depth uses the current library.

Choose **Fixed core v1** under **Prompt selection** for the same 24 questions
in the same order across batches. The suite spans all five levels, with 18
prompts using deterministic checks and six using executable reference tests.
Ten French-language tasks exercise evidence, scheduling, intent, permission
and data handling with synthetic inputs. They measure stated decisions. Run
the dedicated tool qualification harness for proof of real calls. The subset
does not measure translation or creative writing.

Use `data.fixed_core` from `GET /api/benchmark/prompts`. When available, send
its `id` as `prompt_suite`, its exact `levels` and ordered `prompt_ids` to
preflight and batch launch. Omit `depth_config`. A missing, duplicated or
changed library member makes the suite unavailable. The server validates the
same selection after library synchronization. Installation-specific document
IDs do not enter the suite digest. When changing a contract, give the revised
suite a new ID and digest. Keep the question's text or reference aligned with
its checks so earlier results remain distinguishable.

Fixed selection controls only the questions. Compare the scorer, judge and
generation settings independently. On the strict tasks a conclusive mismatch
is terminal. Other deterministic checks may defer to a judge, and executed
code still receives secondary grades. Inspect both fully solved exercises
and passed cases when comparing code.
