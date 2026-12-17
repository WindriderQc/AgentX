# Execution sources

AgentX selects an execution source and a mode. Model origin and billing are
separate facts published by that source.

| Source | Mode | Execution owner |
| --- | --- | --- |
| Local direct | Model | Existing Ollama inference, routing, host admission and claims |
| OpenClaw | Model | Native provider SDK, supplied context, one model invocation |
| OpenClaw | Agent | Native agent profile, tools, memory and fallback policy |

The local contract names its engine. Ollama is implemented; selecting an
uninstalled engine fails explicitly. Another local engine can extend that
boundary without becoming an AgentX cloud adapter.

```mermaid
flowchart LR
  Core["AgentX Core: conversations, context, memory/RAG, tasks, attachments, events"]
  Contract["Existing chat / inference / benchmark contracts"]
  Local["Local direct · Ollama"]
  Native["OpenClaw · model or agent"]
  Providers["Native local or cloud providers"]
  Core --> Contract
  Contract --> Local
  Contract --> Native
  Native --> Providers
  Local --> Core
  Native -->|execution receipt| Core
```

## Conversation destinations across consumers

| Destination | Requested identity and owner | Evidence returned |
| --- | --- | --- |
| AgentX-routed model | Existing routing mode and optional task lane. Core selects the eligible host and model. | The routing receipt identifies the served host and model when observed, including a fallback. |
| Explicit model on a host | Existing host inventory identity and model identifier. The consumer checks the catalogue and the runtime enforces admission. | The execution receipt records the actual target and measurements available for that call. |
| External agent profile | Existing execution descriptor with source, agent mode and native agent ID. The instance supplies allowed profiles. | The requested agent and native run identify the turn. Provider, served model, usage and tools come from native evidence when available. |

These are destination choices, independent of the avatar, voice and optional
surface persona. The source catalogue, host inventory and routing policy remain
authoritative for their own entries. AgentX-Home supplies private profile IDs,
credentials, allowed surfaces and connection configuration. A model subscription
or agent label alone cannot establish which model answered. An unobserved model
or cost stays unknown.

Playground is the reference consumer. Other AgentX surfaces can offer a subset.
Profiler and Benchmark hardware workflows share explicit host/model identities
and qualified measurements. A native model-only SDK benchmark requires its own
isolation evidence. A profile with memory, tools and fallback belongs to an
agent conversation and cannot establish that hardware measurement.

### Hermes surface boundary

The existing Hermes Runs transport owns native submission, idempotency, event
filtering, status, stop and durable reconciliation. Household retains its
personal-space access checks, private-source policy and existing session key.
The server-side trusted-extension capability `hermesProfiles.createSource`
accepts an instance-supplied catalogue and authorization callback. It journals
runs and archives receipts through the existing surface conversation store.
Each enabled profile names a separately configured native endpoint.
`list(actor)` returns authorized display names and execution descriptors only.

The hosting surface must resolve the actor from its trusted access boundary.
The source binds a new canonical conversation to the surface, owner, endpoint
and native profile at creation. Journal reads, conditional writes and
idempotent archival must use that binding. The native session key also binds the
endpoint. Switching profile requires another conversation. A native turn sends
the current typed or dictated text and reads the native terminal receipt. It
leaves instructions, native history and model selection to Hermes.

A trusted instance extension calls
`runtimeServices.hermesProfiles.installPlayground({ app, profiles, resolveOwner, authorize })`
while registering with Core. Supply only explicitly approved Runs endpoints.
`resolveOwner(req)` verifies the incoming browser session against the instance's
identity authority and returns `{ ownerId, role: 'owner', verified: true }`.
The resolver must validate credentials on every request. A browser-provided
name, a LAN address and a runtime service credential cannot establish ownership.
`authorize(actor, execution, surface)` checks each profile for this owner.
Family-pinned devices and the shared default identity are refused.

The Playground requests `GET /api/playground/hermes/profiles` on its own origin.
Without an installed extension it receives an empty list. An admitted user can
start a native thread, continue it through the ordinary composer or its voice
button, and reopen it from History. Each operation rechecks the owner and the
bound profile. Only the current text is sent. Private conversations live in
their own canonical surface namespace. The browser keeps pending turns in the
current view and sends the same turn ID on retry. Runtime endpoints, secrets
and private profile definitions belong to the instance.

### Contract checks

| Boundary | Executable coverage |
| --- | --- |
| Routed and explicitly selected models | Core's `tests/unit/routeDecision.test.js` checks requested, selected and actual model/host identities, including fallback. |
| External agents and model-only workloads | The broker's `test/execution-sources.test.js` checks native source isolation and unknown model/cost. Its `test/openclaw-executor.test.js` exercises the hardware/model isolation boundary. |
| Native profiles across consumers | Core's `tests/integration/hermesProfileSource.test.js` runs two synthetic profiles against loopback Runs and the canonical store. It checks owner, endpoint and profile binding, restart, duplicate turns and unknown or observed model. |
| Household surface policy | The Household `hermes-transport`, `native-explicit-input` and `protected-native-sources` tests exercise the existing personal-access and source-transfer rules against the extracted transport. |

## Selection and ownership

`execution: { source: "openclaw", mode: "model", model: "provider/model" }`
selects a native model. `mode: "agent", agentId: "configured-agent"` selects a
native agent. The Playground uses equivalent opaque model identifiers
`openclaw:model:provider/model` and `openclaw:agent:configured-agent` in the
existing picker. Explicit OpenClaw selection excludes automatic local routing
and cross-model fallback in AgentX. An uncertain turn is never replayed through
the other source.

Core assembles and persists conversation context. Model mode does not add an
OpenClaw persona, session history, memory or tool execution. Core-provided RAG
and conversation history remain explicit input. Agent mode runs the native
profile. In Playground agent mode, the completed answer is delivered once; native
progress may be rewritten, so this path does not promise stable token deltas,
thinking or tool receipts. Its usage and cost remain unknown when the native
Responses API does not provide them. Existing Household native sessions and tool receipts retain their
dedicated conversation transport.

Core's reverse OpenClaw local bridge stays local. It cannot delegate an
OpenClaw selection back to OpenClaw. Embeddings keep their local inference
contract.

Provider credentials, endpoint configuration, model aliases, fixed provider
routing and prices live in OpenClaw. AgentX holds its existing gateway service
credential (`OPENCLAW_GATEWAY_URL`, `OPENCLAW_GATEWAY_TOKEN`). It reads a native
catalogue; it does not query provider catalogues or accept provider credentials
in campaign transport files.

## Native model execution

`integrations/openclaw/model-execution` is installed as an OpenClaw plugin.
Its authenticated routes are `GET /api/agentx/execution/models` and
`POST /api/agentx/execution/model`. Provider transports come from OpenClaw's
model registry and LLM SDK. The plugin does not implement a provider client.

The catalogue distinguishes local, included subscription, declared free, paid
and unknown billing. Zero prices alone do not prove free cloud usage: a native
`:free` alias or an explicit native model `params.billingKind: "free"` declaration
is required. Native model metadata can similarly declare included usage.
An included subscription means marginal included usage;
it does not price the subscription itself. Unknown cloud pricing blocks model
execution. Paid execution needs a native `maxRequestCostNanodollars` ceiling;
the default is zero. A narrower request or benchmark grant ceiling also applies.
The reservation conservatively prices the native context window and output
limit. Paid campaign admission uses the same bound before allowing a call. It is an estimate from the native catalogue, not an invoice guarantee.
Provider-account spending limits remain configured with OpenClaw and the provider.

An instance that wants no per-request ceiling sets `maxRequestCostNanodollars`
to the largest safe integer; the reservation is still computed and recorded.
The plugin keeps a running total of dispatched paid model-mode calls in
`paid-spend.json` under its OpenClaw state directory and publishes it as
`spend` in the catalogue: paid calls, estimated nanodollars, and the number of
calls whose cost was not observed (a dispatched call that failed is counted
there, never priced). A paid call is refused before dispatch when that total
cannot be read. Core raises the `openclaw-paid-spend-step` alert each time the
total crosses another 10 USD. The total is a runtime estimate from native
catalogue rates, not an invoice, and it does not include native agent runs.

Model mode streams text and thinking and propagates cancellation. It accepts
only bounded generation parameters and refuses requested parameters that are
absent from the final native payload. No agent session, delivery, fan-out or
tool executor runs. Protocol fixtures may supply tool schemas and receive tool
calls; those receipts state that schemas were supplied and zero tools executed.
The first model API accepts text context. Image content and replayed tool messages
require an explicit contract extension; the existing local and Household paths retain
their attachment contracts.

Model-only admission uses the native API and its transport contract. OpenClaw's
package version is available in the catalogue and receipts as provenance.
Changing version metadata alone leaves admission and target identity intact.
Installed-SDK tests intercept the HTTP boundary and check one attempt on
success, 429, 503, connection failure, a broken stream and cancellation. The
plugin compares the final payload with the submitted context on each call and
refuses provider-held state, server-side model fallback and SDK-added prompts.

`google-generative-ai` and the API-key path of `google-vertex` also require an
approved executable SDK and dependency fingerprint in `native.mjs`. It binds
the OpenClaw distribution, `@openclaw/ai` and `@google/genai`. Manifest version
metadata is excluded. Package exports, dependency resolution and executable
code remain part of the fingerprint. The native catalogue publishes the
digest as `nativeTransportFingerprint` and binds it into the target identity.
A shadow dependency or unvisited code symlink closes admission. Changes to
the effective SDK or dependency code require the installed-SDK transport tests.

Vertex qualifies only its native API-key (Express) client. The native provider
must explicitly declare `auth: "api-key"`; the catalogue publishes the bounded
`nativeAuthMode` and includes it in target identity. Preparation also checks the
actual public SDK auth result, refusing other modes, absent keys, ADC markers
and placeholders before a provider client runs. ADC, OAuth and service-account
clients remain unavailable. The tests use the public native auth resolver with
synthetic configuration and intercept the real model transport, including when
synthetic ADC environment settings are present; they perform no credential setup.

Azure Responses and Mistral additionally bind their actual native client and
installed runtime/peer dependency code through `client-sdk-fingerprint.mjs`.
Resolution shadows, changed package code and changed optional-peer presence
cannot inherit qualification. The native catalogue publishes the client digest
as `nativeTransportFingerprint` and binds it into target identity.
Azure admits only model-configured routing, with no native environment override
for its endpoint, resource, API version or deployment map; final native route
drift refuses before HTTP. Mistral admits only models declared non-reasoning.
These client qualifications use the existing native SDK, with no production
dependency change or provider credential map in AgentX.

| Native API | Applied | Refused before dispatch |
| --- | --- | --- |
| `openai-completions` | output limit, temperature, seed, topP, JSON, thinking | numeric reasoning budget when unapplied |
| `anthropic-messages` | output limit, thinking on/off and level, temperature where the model accepts it | seed, topP, JSON, numeric reasoning budget |
| `openai-responses` | output limit, thinking on/off and level, temperature where the model accepts it | seed, topP, JSON, numeric reasoning budget |
| `google-generative-ai` (pinned SDK code) | output limit, temperature, thinking on/off, level and numeric budget | seed, topP, JSON; thinking off where the native model cannot disable it |
| `google-vertex` (pinned SDK code, explicit API-key mode) | output limit, temperature, thinking on/off, level and numeric budget | seed, topP, JSON; unqualified auth/client modes; thinking off where the native model cannot disable it |
| `azure-openai-responses` (pinned client code, model-configured route) | output limit, temperature, thinking settings where natively applied | seed, topP, JSON, numeric reasoning budget, unsupported thinking off, environment route overrides |
| `mistral-conversations` (pinned client code, non-reasoning model) | output limit and temperature through native Chat streaming | seed, topP, JSON, reasoning models and requests |

A target without JSON and seed cannot be a judge. The general gateway excludes
`openai-chatgpt-responses` because that transport cannot set an output
limit in the request. The [subscription candidate](../integrations/benchmark-harness-broker/README.md#publish-an-isolated-subscription-candidate)
uses a separate acceptance rule within the Benchmark broker. Other Google APIs remain
unavailable in model mode. Google qualification uses a
synthetic native provider configuration and intercepts the actual SDK network;
it does not install a provider, enable instance targets or make a live call.
Configured native agents on these APIs remain accessible. This is a runtime capability gate, with
no AgentX provider client.

The subscription adapter uses an isolated OpenClaw SDK and its own native
account discovery. The selected agent supplies only its OAuth scope.
Discovery must return the exact model and the same account before every
question. A cached fallback catalogue, an API key or a changed account
stops execution. No user session, agent instructions, tools or conversation
are sent. The SDK handles provider authentication and transport. The child
process checks the outgoing request and permits one streaming call without
redirects, retries or provider substitution.

The provider sets its generation ceiling. Benchmark checks the returned
output usage, including reasoning, against the campaign's answer budget.
An overrun consumes subscription quota and fails the cell.
The receipt distinguishes this check (`verified-usage`) from configuring
the limit before generation. It records the native ceiling and the verified
`low` reasoning effort. Use the production sampling profile with reasoning
enabled. No temperature, top-p, seed or numeric reasoning limit is sent.
The reported marginal charge for included usage is zero. This says nothing
about subscription price or remaining quota. Prior results without a matching
receipt retain their previous reasoning classification.

The SDK parameter wrapper is an internal generic OpenClaw function. The
loader checks its named export and records its file fingerprint. Existing
benchmark targets continue to verify their fingerprint against the native
catalogue. A change to the target code or configuration requires a fresh target
snapshot. The native SDK still owns provider transport.

## Receipts and benchmark meaning

Conversations retain the native execution receipt. Benchmark model execution
adapts it to the existing WorkerEnvelope/WorkerReceipt boundary, including
context and payload fingerprints, isolation evidence, cache tokens and the
native receipt fingerprint. Agent CLI execution cannot claim `isolated_model`,
even when its observed tool count is zero. Agent targets cannot judge isolated
models. Raw targets publish judge eligibility only after the native JSON format
and the existing judge seed contract are supported. The qualified
2026.9.4 completions transport forwards both through the native parameter wrapper.
Local Ollama native agent cells run under a budget Core enforces before each
model call. Benchmark
opens one budget per cell in Core from the WorkerEnvelope turn, tool-call and
token ceilings; the cell's claims carry only its id. Core's OpenClaw bridge
reserves each turn before dispatch and refuses the call with a 409 once a
ceiling is reached, so no Ollama request is opened and no fallback runs. Core's
own counts close the cell and are stored with the result; a refused call fails
the cell as `budget_exceeded`, and a turn count that differs from the receipt
fails it. Cloud and paid native agents reach their provider without Core, so
they stay unavailable until OpenClaw itself enforces those limits before each
call. Model mode has
a single invocation ceiling. The [broker installation procedure](../integrations/benchmark-harness-broker/README.md#instance-configuration)
describes the required catalogue refresh order. Historical agent receipts retain
their existing ranking rules below.

A native agent ranks on the same leaderboard as bare models. The campaign kind
does not split the quality cohort: results share one when scorer, judge and
generation settings match. The execution identity stays distinct. An agent is
its own entry (`harness:<harness>:<target id>` as its host), labelled as an
agent with its context window and tool count, so two agents on one model, or an
agent and the bare model behind it, never share a row. Its context and tools are
part of what is measured, not a comparability defect. An agent row is rankable
on a complete `native-ceiling` worker receipt, a bare harness model on a
`portable` one; the other exclusions (truncation, infrastructure failure,
executable verification) apply to both.

SDK identity proves the native selected route and requested model alias. It
does not observe the served model revision or the upstream provider behind a
router. New receipts use `modelVersion: "unknown"` and record that limitation.
SDK costs are runtime estimates; they are not labelled provider-reported.
The SDK's empty zero-usage defaults cannot become successful measured results.
Frozen model profiles include their observation window so unobserved revisions
are not silently combined across catalogue refreshes.
Missing conversation cost or usage remains unknown, including aggregate cost.

For OpenRouter isolated benchmarks, the native model profile must already pin
one upstream route and disable provider routing fallback. Otherwise the target
is unavailable for model benchmarking. The result still does not claim an
independently observed upstream identity. The former direct executor's exact
generation metadata and reported invoice cost are unavailable through this SDK.

The qualified 2026.9.4 direct completions transport drops `seed` and `topP`
and its simple options omit JSON format. The plugin forwards these bounded
parameters through OpenClaw's existing generic extra-body wrapper and verifies
the final payload before HTTP dispatch. An installed-SDK test proves all three
parameters and one HTTP attempt without opening a provider socket. New portable campaign
contracts at version `1.1.0` can declare `seed: null` to request native defaults;
version `1.0.0` retains its historical null-to-zero normalization. This differs
from a seeded historical campaign. Numeric reasoning budgets are also refused
when the SDK fails to apply them. Agent request overrides are refused because
the native Responses endpoint does not attest their application; set them in
the native agent profile. Options are a qualified OpenClaw update or a native
SDK improvement, followed by the same transport tests.

## Migration and validation

1. Install and qualify the native plugin using the accepted OpenClaw package.
   Validate catalogue visibility, billing, fixed routing, bounded spend,
   streaming, cancellation and actual parameter application. No LLM campaign is
   required for the synthetic checks.
2. Adopt source selection in Core and the Playground. Existing local requests,
   host admission, local embeddings and Household agent continuity must pass.
3. Project native models into the existing benchmark catalogue with
   `materialize-openclaw-model-catalog.js /private/new-catalog.json
   /private/existing-catalog.json`. The optional existing catalogue preserves
   local targets and native agent profiles. Local native model benchmarking is
   withheld until Core claim propagation is qualified; existing claimed local
   executors remain usable. Expired cloud entries in a mixed catalogue do not
   disable freshly observed local pins.
4. Retire the direct provider client and remove its Core/Broker credential
   injection. Recreate executable pins before activation. Keep former catalogue
   snapshots, commits, raw results, WorkerReceipts, cohorts and provenance outside
   Git. No database migration rewrites historical scores or identities.

The removed implementation is the OpenRouter isolated executor, its Qwen-specific
materializer and isolated profile, and the campaign OpenAI-compatible/OpenRouter
transports. The local Ollama transport, native agent executor, generic broker,
price accounting, provider telemetry and historical error categories remain.
Historical local trials may be stored outside Benchmark; database absence is
not evidence that a trial never occurred.

Relevant checks:

```bash
npm test --prefix integrations/benchmark-harness-broker
npm test --prefix integrations/openclaw/model-execution
npm run build --prefix core
```

The installed-SDK test runs when OpenClaw is available next to the plugin and
injects the native network port. Other synthetic tests require no OpenClaw
installation. Egress tests permit only the configured gateway from AgentX;
provider HTTP construction is confined to the native SDK inside OpenClaw.
`AGENTX_REQUIRE_OPENCLAW_SDK=1 node --test integrations/openclaw/model-execution/test/native-google-qualification.test.mjs`
requires the real qualified SDK; absence fails instead of skipping. A skipped
suite is not qualification. Google payload validation verifies exact supplied text,
rejects provider-held cached context, retry overrides and hidden message parts,
and retains partial output on broken streams and cancellation. Native request
identity, served model revision, invoices and live provider acceptance remain
unverified by the synthetic Google tests.
Azure/Mistral qualification additionally runs in a Linux network namespace with
only loopback, using the actual SDK model-fetch port and socket guards. Native
payload construction, retry decisions and response parsing remain unchanged.
The module README gives the required isolated command. Bedrock's declared API
has no provider registered in this SDK's stream entry and remains closed.
Deployment acceptance additionally checks container credential names and
observed Core/Benchmark/Broker destinations. Do not merge synthetic tests with
live model qualification or claim deployment from a successful source build.
