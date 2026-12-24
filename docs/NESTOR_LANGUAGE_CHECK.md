# Personal Nestor tool selection

The [language check](../core/scripts/nestor-language-check.cjs) measures
the principal model’s first decision **after** a local shortcut misses.
Run it on changes to prompts, tools, model pins or context, and on a recurring
operator schedule. Give each window its own queue request and use a stable seed
such as its operation UUID or UTC date. Use the original seed in a separately
admitted comparison when a change appears to affect a case.

Fourteen [synthetic cases](../core/scripts/nestor-language-cases.cjs) vary Quebec
French phrasing, topics, clip names, durations and video selection. The
generator recombines forms of address, politeness and dictation errors with
each task. It uses a finite vocabulary and can repeat a prompt. Cases cover
indirect and imperfectly transcribed searches, a title selected from the current
list, full screen, a signed rewind, resuming playback, a sound request, a timer and its follow-up,
local forecasts, an interactive view, withdrawn searches and choices, a quotation and a negation.
The check validates tool names, schemas and the requested argument values.
Extra calls fail. A negative case must have access to the tempting tool and
produce a nonempty answer without calling any tool or emitting display markup.

The case builder runs the local AgentX conversation executor with the personal
pack, turn-bound definitions, presentation context and synthetic local timer
offer. It captures the request before inference. A separate Core gateway call
receives that request without the answer key. Its response goes only to the
scorer. No tool handler receives the decision. No real conversation, personal
history, weather service, YouTube request, timer or browser is needed. Use
[conversation qualification](NESTOR_CONTEXT_QUALIFICATION.md) for separate
checks of actual delivery, Hermes, service permissions and speech.

The separate `--owner-pipeline` option exercises four synthetic engineering
requests with a focused selection of real MCP schemas. It checks capture,
reading a card from a different channel, consent for the exact plan and a
withdrawn decision. The candidate includes competing personal and general
tools. It runs no handlers and grants no new tools to local voice turns.
This check measures tool selection only. The default fourteen-turn schedule
is unchanged.

## Offline checks

With Core dependencies installed, inspect the generated requests and run the
fixtures. The integration test uses loopback with the real HTTP routers and
in-memory substitutes for queue admission and model inference.

```sh
node core/scripts/nestor-language-check.cjs --dry-run --seed example
node core/scripts/nestor-language-check.cjs --owner-pipeline --dry-run --seed example
node --test core/surfaces/household/test/nestor-language-check.test.js
```

A preview lists synthetic user text and the offered tools. It runs zero
inferences and awards zero passes.

## Live operator check

1. Follow [custom coding work](HEAVY_WORK_QUEUE.md#custom-coding-work).
   Reserve the current principal endpoint under a single operator identity.
   Record the issue or task, session, permitted window and receipt reference.
   The client issues up to fourteen sequential requests with 90-second timeouts.
   Allow 20 minutes for a slow installation. Each call must fit within the
   remaining reservation and normal Core admission.
2. After `begin-operator`, save both IDs and persist a one-launch record
   before starting the process. Use a trusted Core HTTPS origin or loopback
   HTTP. Inject an existing gateway client's key as `AGENTX_LLM_API_KEY` from
   the operator's secret store. Keep keys out of arguments, files and logs.
3. Run the following command once. Redirect stdout to private evidence outside
   Git. In the Core container, omit the leading `core/` from the script path.

```sh
node core/scripts/nestor-language-check.cjs \
  --core "$CORE_ORIGIN" --request-id "$QUEUE_ID" --dispatch-id "$DISPATCH_ID" \
  --seed "$WINDOW_DATE"
```

Core verifies the operator dispatch before each call. The gateway uses
`agentx-primary` under the installed pin, with interactive continuity disabled
even for a dedicated conversation client. A changed or unverified target
stops the check. The single JSON report records the seed, dispatch identity,
attempts, completions, offered tools, selected names, timings and verdicts.
It omits raw model output and arguments.

| Exit | Meaning |
| --- | --- |
| 0 | All decisions passed, or the explicit offline preview completed |
| 1 | Complete suite with at least one mismatch or missing offer |
| 2 | Incomplete run, invalid invocation or unverified evidence |

Inspect partial results before recording an outcome. The client sends no
replacement request. A lost response, `unresolved: true` or a missing report
requires reconciliation under the original dispatch. Record the product
revision, check result and native release evidence in the private operator
receipt. Use `finish-operator` only after confirming termination and release.
