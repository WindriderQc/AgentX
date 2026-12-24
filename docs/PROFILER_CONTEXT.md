# Interpreting context profiles

The Profiler's [runtime continuity panel](OPERATOR_UI.md#profiler) distinguishes
a saved measurement from restoration and runtime release. An interrupted request
does not establish a context ceiling or authorize replay.

Keep four different observations separate:

- **Model capacity** is the declared window in model metadata.
- **Tested context** is the largest candidate that passed the recorded workload,
  repeated samples, GPU checks and request deadline for an exact artifact/runtime.
- **Interactive/document recommendations** select passing candidates under their
  configured throughput-degradation thresholds. They are performance policies,
  not measurements of maximum memory capacity or recall quality.
- **Active context** is the instance's selected runtime contract. A profile or
  transport correction does not itself authorize changing this contract.

## Generation settings and their owners

In **Models → Config**, the local runtime section reads the host pin, selected
context, workload recommendation and the installed model’s Ollama manifest.
The manifest declares the available effort levels and sampling defaults. The
Profiler’s thinking probes compare boolean on/off behavior. A named level in
the manifest has no measured quality or latency until an evaluation runs at
that level. Registry overrides and older context tests remain catalogue data.
Running the Profiler or opening a registry entry does not rewrite a host pin
or a personal agent profile.

For local chat, Playground **Thinking** applies a task policy in Auto mode.
An explicit named level must be available on the actual execution target.
The compatible gateway maps explicit local reasoning effort to Ollama, and
qualified tool calls use the execution profile tested with tools. **Compare
turns** shows the effort sent and its source for a completed local chat turn.
With **Model defaults**, Playground leaves sampling to the loaded model.
**Custom** preserves operator settings. A compatible Qwen4 renderer also
offers the [manufacturer’s thinking and direct-answer sampling presets](https://huggingface.co/Qwen/Qwen4-35B-A3B#best-practices).
Existing saved Playground configurations retain their custom sampling.

In SuperDad **Settings**, selecting Hermes shows its personal provider and
model. A Core alias also shows its resolved pin and engine default effort
when available. The Hermes dashboard owns the agent profile. The selected
persona supplies the style. A single turn may have different settings, for
example when Core applies a qualified tool profile.

On GPU hosts, Full searches up to the generation model's declared window.
It keeps the 262,144-token default when that metadata is missing. Standard
keeps the same default budget. An explicit `maxCtx`, the configured
`CONTEXT_PROBE_MAX_CTX`, and the CPU host policy bound the search. The
receipt records the actual upper bound and its source. The model list marks
a search that passed its budget while the model declares a larger window.

Above 262,144 on GPU, Full checks placement with a small prompt before
sending the filled samples at a new allocation. An observed spill at the
exact requested window rejects that candidate and narrows the search. Every
passing window still requires all filled repetitions.

For normal routed inference, Core sends the HostPreference pin as `options.num_ctx`
when the caller omits that option. A verified workload recommendation remains
separate evidence: it does not override the pin or rewrite a Modelfile. If no
pin exists, an explicit Modelfile `PARAMETER num_ctx` is a fallback before a
verified profile recommendation. Native `model_info.context_length` describes
capacity and does not set a normal request context. A caller that deliberately
sends a different `num_ctx` changes the request; the OpenClaw bridge rejects a
value that differs from its effective routed context with
`CONTEXT_POLICY_MISMATCH`.

A transport failure at the next candidate does not prove a VRAM ceiling. Inspect
each sample's failure, latency, actual prompt tokens and GPU evidence. Preserve
earlier receipts: a targeted large-window success and a later full sweep may
measure different workloads and use different baselines. A single-point targeted
probe cannot establish a small-prompt-relative interactive recommendation.

The probe records this distinction. A step or sample with
`failureKind: "transport"` ended without an answer from Ollama (the client
deadline expired or the connection was lost) while the model stayed fully
GPU-resident at the requested context. It reports no degradation percentage,
because no throughput was measured. Every other failure is `"capacity"`,
including a transport failure without that residency proof. When the nearest
failure above the tested context is a transport failure, the snapshot and the
context profile's latest evidence carry `ceilingFailureKind: "transport"` and
the tested context is a floor. Such a run may raise `maxVerifiedContext`, but it
keeps a higher value already verified for the same artifact and runtime
(`latestEvidence.ceilingRetained: true`) unless the same run holds capacity
evidence at or below it. Raise `CONTEXT_PROBE_TIMEOUT_MS` to verify a window
whose reload and prefill exceed the request deadline.

When a step's deadline expires with the model resident at the requested context,
the run aborts the request and Ollama's `/api/ps` must prove it stopped (see
[profiler
restoration](OPERATIONS.md#profiler-restoration-and-unknown-recovery)). A proven
stop records the step as timed out (`failureCode: "ETIMEDOUT"`,
`requestStopProven: true`, placement observed just before the abort) and the
probe sends no further candidate, so a slow CPU host completes with the context
verified below the timed-out step as a transport floor. Raise
`CONTEXT_PROBE_CPU_TIMEOUT_MS` to verify a larger CPU window.

Every ladder rung is measured with its prompt filled to the probe's fill
percentage of that rung's window. The interactive recommendation and the
performance knee therefore price a nearly full window. They do not measure a
short prompt in a large allocated window; Full's throughput curve, which holds
the allocation fixed and varies the fill, is the evidence for that.

The throughput curve fills the window the host serves: when the model is pinned
on the host below the verified maximum, the 10–90 % fills are taken of the
pinned context (Core's pin), otherwise of `maxVerifiedContext`. The context
probe above still verifies the maximum, so a pin proposal keeps its evidence;
only the curve stops sending above-pin fills that no route uses and that are
the longest requests of a Full run. When Core's pins are unreadable, the curve
uses the verified maximum.

Each curve request's deadline is sized from its own prompt. The first request
uses the host-test timeout (`testTimeoutSec`, `HOST_TEST_TIMEOUT_MS`); every
later one gets that floor plus twice the prefill time predicted from the slowest
prompt-eval rate measured so far in the curve, capped at 540 s (the probe's
600 s transport policy less the stop-proof backstop). A flat 60 s cut a 50 %
fill at 262,144 tokens (~97k tokens at ~970 tok/s) and quarantined the host.
A fill that still times out, proven stopped, ends the curve; later fills are
larger.

The prompt generator's requested fill is not the measured tokenizer coverage.
Use `promptTokens` and `promptCoveragePct` for the actual workload. Neither an
allocated context window nor a partially filled successful probe proves recall
quality across every token of that window.

## Long-context quality

A Full profile then checks whether the model still reads such a window
(`longContextQuality` in the profile evidence). At 32k, 64k, 128k and 196k
(`PROFILER_LONG_CONTEXT_QUALITY_TOKENS`) up to the largest verified context, and
at that context itself when it is larger, the model reads a deterministic
document of varied filler filled to about 80 % of the window. Five facts are
planted at 5, 25, 50, 75 and 95 % of its depth, plus a two-hop chain (a
shipment's courier, then the cabinet where that courier keeps a key) with a
decoy chain beside it. It answers six numbered lines, scored exactly, with no
judge: a line counts when it holds its planted value and no other. The prompt
is refilled from Ollama's `prompt_eval_count` when it underfills (below 60 %)
or leaves no room for the answer, since Ollama drops the start of a prompt that
does not fit. A window Ollama did not run at the requested size
(`context_mismatch`), a request error or an empty answer (`no_answer`) is not
scored. `qualityVerifiedContext` is the largest window that passed, all six
lines exact, with every smaller window passing too; `qualityContextStatus`
reads `verified` only then. Each result keeps the per-depth recall, whether the
two-hop answer was right or the decoy's, and its prompt size. The probe runs
under the profile's workload reservation and is skipped with
`PROFILER_LONG_CONTEXT_QUALITY_ENABLED=false`. It measures recall and one
inference step on synthetic text, not the reasoning of a real agent task.

## Agent-sized prefill

Full issues one unscored request at the fixed grid's context before the
first cell it needs to measure. That cell's `warmup` records the status,
latency, token counts and timing of the request. The five steady-state
repetitions then use fresh prompts. Resuming a partially measured grid
warms the runner at the first unfinished cell and preserves saved cells.

The Full matrix's fixed cells stop at a 16k prompt. Its `longPrefill` series
measures 32k, 64k and 128k windows (`PROFILER_MATRIX_LONG_PREFILL_TOKENS`), each
on its own and filled to 90 %, skipped above the verified safe context, with
two samples of 32 decoded tokens. It reports the prefill rate
(`prompt_eval_count` over `prompt_eval_duration`), the time to first token
(prompt evaluation plus one generated token, from Ollama's timings) and, apart,
the model load that a new window usually costs.

## Voice responsiveness

A spoken conversation needs the first word within about a second, while an
assistant turn carries a large standing prompt (instructions, tools, memory).
The Full profile's `voiceProbe` measures 4k, 8k, 16k and 24k prompts
(`PROFILER_VOICE_PROMPT_TOKENS`) on one window, the pinned one when it holds
the largest size, skipped above the verified safe context. Each size runs two
pairs of turns: a cold turn with a unique first line, evaluated in full, then a
warm turn repeating that prompt with a short new question, so the prompt cache
serves the shared prefix. Times come from Ollama's phases as for agent-sized
prefill; a warm turn evaluating in under half the cold time is a cache hit.

A size is fluent when the warm first word arrives within 1,000 ms and
generation reaches 15 tok/s. `voiceProbe.summary.fluentPromptTokens` is the
largest size, counted from the smallest, at which every size is fluent; the
leaderboard shows it as the voice badge with the per-size cold and warm times.
The cold time is the first turn after the standing prompt changes. Skip the
probe with `PROFILER_VOICE_PROBE_ENABLED=false`.

The probe excludes the live checks that precede generation in Core. On a
turn that needs exact tool evidence, Core reads the host and model profiles
from Benchmark, then verifies the installed artifact. Its second request to
`GET /api/profiler/evidence/inference/:modelName` passes `toolOnly=1` with
the host URL, host ID, digest and runtime fingerprint. Benchmark resolves
the same tool qualification without rebuilding the readiness projection.
An incomplete identity yields an unknown qualification. Older clients still
receive the full response and Core accepts either response for this second
read. Measure the time to first reply text separately from model latency
and the time to speaker output.

## Prompt cache

Ollama serves a repeated identical prompt from its prompt cache: it still
reports every prompt token in `prompt_eval_count`, but `prompt_eval_duration`
covers only the last one (measured on Ollama's main branch: 5,052 ms, then
59 ms, for the same 1,534-token prompt). Every throughput, matrix and
agent-sized prefill sample therefore starts with a line of its own, and the
evidence says so (`promptIsolation: "unique_first_line"`). Prompt-eval speeds
and TTFT in profiles without that field may have been served from the cache.

## First token after silent reasoning

The throughput samples send `think: false` and decode a fixed budget
(`HOST_TEST_NUM_PREDICT`, 64 by default). Some runtimes withhold what a model
still reasons before it answers: the samples then report generated tokens and
no streamed text, so they cannot time a first token.

In that case the Profiler takes one first-token sample per required TTFT
sample. Each repeats the throughput request with a larger decode budget
(`HOST_TEST_FIRST_TOKEN_NUM_PREDICT`, 1,024 by default) and times the first
streamed text, the delay a caller waits with thinking off. The evidence keeps
them apart: `firstTokenSamples`, `ttftNumPredict` and
`measurementQuality.ttftSource: "first_token_samples"`. Tokens per second, the
comparison latency and the published host snapshot still come from the
throughput samples. A model that stays silent through the larger budget has
no measured first token and is not Benchmark-qualified.

## Baseline after a first load placed elsewhere

A first profile has no context to request, so the runtime picks one, and the
baseline is measured there. When that load is not placed as the host declares
and the context search verifies a smaller window, the Profiler measures the
baseline again at the verified window and repeats the placement check there.
That second check alone decides `spill`; nothing is tolerated at either size.
`firstLoadPlacement` keeps the first observation (context, reported sizes,
speed) beside the baseline that replaced it. Full saves this pass as its own
resumable stage.

## Pin context proposals

A completed profile compares its evidence with the host's Core pins
(`GET /api/profiler/context-proposals?hostId=` and the profile progress result's
`contextProposal`). Each probe sample records the other models Ollama reported
loaded beside the probed model (`coResidents`: model, size, VRAM share, context;
`null` when the inventory was unreadable).

- **Proposed** is the largest passing candidate whose samples all had the model
  and every other pinned resident fully in VRAM, each co-resident at its pinned
  context when one is set. Expected VRAM is the host usage recorded there.
- **Unknown limit**: no candidate has that proof, or the profile predates
  co-resident recording. The candidates and missing residents are listed; the
  qualification is a reprofile with the listed pins resident. A context verified
  alone is shown as such, never offered as the pin. A decrease is offered only
  after a capacity failure (spill/OOM) at or below the current pin; a ladder that
  stopped on a transport timeout (`contextCeilingFailureKind: transport`) only
  proves a floor and asks for requalification with a longer probe deadline.
- **Not pinned** / **not applicable** (embedders) / **matches**: no offer.

Interactive and document recommendations are available for workload-specific
request budgeting only when their exact-artifact evidence is verified. Normal
pinned calls keep the pin's window unless the caller explicitly selects another
allowed request context. A proposal never writes recommendations into the pin.

`POST /api/profiler/context-proposals/:model/decision` takes `{ hostId,
proposalId, contextSize, decision }` naming the exact proposal shown; a changed
proposal is refused as `PROPOSAL_STALE`. `keep_current` is recorded and keeps the
proposal visible until the pin matches or a newer profile (new `proposalId`)
replaces it. `apply` is forwarded to Core's guarded `pin/context` route (see
[resident model pins](OPERATIONS.md#resident-model-pins)); its outcome, including
a rollback, is recorded with the decision. When Core gives no HTTP answer the
decision is `apply_outcome_unknown`: Core may have applied the pin, so the next
read compares against the live pin and the operator checks it before retrying.

## Pinned context fit after Ollama drift

The lane card's **Request pinned fit check** records a manual Core heavy-work
request for an exact pinned completion model whose context profile records a
different Ollama version. It starts nothing. Plan its slot in Automations →
Calendar and explicitly choose **Run now**. This executor refuses `autoStart`;
an upgrade, a page read and a restart never launch it.

`POST /api/profiler/fit-checks/request` takes `{ requestId, hostId, pinIndex }`.
The UUID binds one intent, frozen pin set, artifact digest, physical runtime,
Ollama version and context. Reuse it after a lost reply. Core's existing queue
owns the window and dispatch; the existing Profiler admission, host claims,
`profile_run` journal, cancel/stop proof and restoration own the runtime. The
fit performs one empty-prompt allocation at the pin's context, checks the native
two-observation runtime receipt and pinned-set residency, and records its
observation before native restoration/release. The five-minute queue estimate
is planning metadata, not a measured duration or a promise of completion.
The response records elapsed time including restoration; the load request has a
60-second deadline with the existing native stop-proof backstop.

The lane projection and `GET /api/profiler/fit-checks/:id` retain the exact
identity, effective context, observation time, result and release status.
Missing/partial evidence is unknown; CPU spill or a changed pin, artifact,
runtime or effective context fails. Every failure requires revalidation while
preserving the pin. A pass proves allocation and full GPU residency only at
that exact context with the frozen pinned set. It does not qualify throughput,
quality, tools, the driver or other windows, change native profile levels or
thresholds, rewrite historical proofs, or erase general runtime drift warnings.

Cancellation uses `POST /api/profiler/fit-checks/:id/cancel`: unstarted work is
cancelled in Core; running work uses the existing native Profiler cancellation.
After writer loss, inspect the same receipt and native recovery, never another
ID. `POST /api/profiler/fit-checks/:id/reconcile` settles an interrupted fit as
failed only when the matching native journal records restoration and Core
release. If admission's response was lost before that journal existed, the
native operator can supply `{ nativeIdentity: { admissionId, generation,
principal, recoveryId } }` for read-back of the original Core release receipt.
This action restores/releases nothing. Missing proof keeps replacements fenced;
a recovered release never turns an incomplete observation into a pass.

Agent workload probe version 2 gives each tool turn up to 1,536 output tokens
for the twelve-claim fixture. Tool results carry the name of the function that
produced them. The evidence records the output budget, how many turns reached
it, and an `output_limit` stop reason when the runtime cuts off a turn before
returning a complete call.

Version 3 records the expected line and up to 512 characters of each reply
in the growing conversation. The response contract requires a single
`CHECK` line with the requested claim ID, verdict and numeric value. The
source check also recognizes a value introduced by `actual value is` or a
single `KEY = value` assignment whose key it verifies against the supplied
file. Free text with no unambiguous supported reading is ungraded.
Previous profiles show the original parser
result and any recorded format failure. Each turn includes earlier replies
in the conversation history.

## Resuming a Full profile

Full saves each completed measurement stage and each measured fixed matrix
cell under the active native run journal. The record includes the calibration
for the next cell and the workload that obtained each measurement. A stopped
run keeps its working data. Its ordinary performance and qualification
receipt is published only when the profile reaches its normal save step.

After native restoration and release, start Full again on the same model and
host, through the usual admission. It resumes compatible stages and cells
and measures the interrupted one. A fresh complete run, a changed artifact,
runtime version, residency, pin, settings, or superseded context evidence
starts a new series. The finished profile carries the contributing workloads
in `stageHistory`. While a run is incomplete, the failure panel and
`GET /api/profiler/evidence/checkpoint/:modelName/:hostId` expose its saved
progress. Reading progress never dispatches work.

Full refreshes the Data driver observation at admission and publication. If a
previously observed driver cannot be revalidated, the saved work stays in
place until the runtime identity can be checked again.

For a running host queue on Full, send `{"afterCheckpoint":true}` to
`POST /api/profiler/pipeline/profile-host/:queueId/cancel` to stop after
the next newly saved stage or cell. Ollama's current request settles
before the checkpoint and Core restores the pins through native release.

The host queue keeps its progress receipt in MongoDB. A receipt left running
without a live tracker reports interrupted progress. Core checks runtime
ownership and release independently. Quick and Standard measurements keep
the deeper published receipt for an unchanged artifact and runtime. The
recent-profile filter checks the requested depth.

A matrix cell has one retry after an HTTP 429 before work or a deadline with
a verified stop receipt. A lost terminal response ends dispatch until native
recovery settles the original request. Completed stages survive that recovery.
If a cell still has a settled execution error, the Full run keeps its working
data and the published profile stays available. A later Full can retry the
missing cells and reuse the stages that settled.

## HTTP deadlines

Long non-streaming probes can spend several minutes before response headers.
The Benchmark Ollama client uses the existing `node-fetch` dependency and HTTP
agents, with its AbortSignal deadline covering headers and the response body.
Ollama mutations and Benchmark generation requests to Core close their HTTP
connection after the response. This keeps a
queued poll from inheriting the socket while the client validates the previous
chunked body. The connection pool still bounds concurrency. An incomplete
generation remains subject to the Profiler's normal recovery procedure.
Native Node fetch uses a different transport and can impose a separate headers
deadline before the configured probe budget expires. Do not silently replace
the client transport or treat a generic `fetch failed` as a model capacity result.

The normal client tests cover delayed headers, stalled headers/body and caller
cancellation using loopback HTTP, without Ollama. An optional real-time regression
waits 310 seconds before headers with a 420-second request budget:

```powershell
$env:OLLAMA_CLIENT_LONG_HTTP_TEST = '1'
npm test --prefix benchmark -- --runInBand tests/unit/ollamaClientTransport.test.js
Remove-Item Env:OLLAMA_CLIENT_LONG_HTTP_TEST
```

This test performs no inference. Passing it repairs transport evidence; it does
not retroactively qualify a historical profile, change pins, or establish a new
context recommendation. An authorized future GPU probe is a separate operation.
