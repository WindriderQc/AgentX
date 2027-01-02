# Optional runtime bridges

This code is built into Core, enabled only with `AGENTX_PROFILE=full` and
`AGENTX_RUNTIME_BRIDGES_ENABLED=true`. Do not also install the old trusted
extension: that would register two owners for the same routes.

OpenClaw's Ollama protocol (`/api/openclaw-ollama`) and the OpenAI-compatible
gateway (`/api/llm/v1`) delegate inference, admission, model/context policy and
host settlement to Core. The benchmark broker supplies exact claim metadata;
pipeline requests use Core task records and expiring attribution leases. Native
runtime configuration, accounts, histories and catalog files stay external.

## OpenAI-compatible gateway

`/api/llm/v1` is one OpenAI-compatible door for any client: `models`,
`chat/completions` and `responses`. A client sends the standard OpenAI API key
header, `Authorization: Bearer <token>`, and the token alone says which client
it is. A request without a known token gets 401. Generation requests use
Core's effective model policy, admission and InferenceLog. Configure clients
with `agentx-primary` to follow the principal model, host and pinned context.
The `models` catalog also exposes `agentx-host/<key>` when the host's eligible
pinned chat routes agree on model, URL and context. Selectors should respect
`agentx.selectable` to avoid duplicates of the principal. For a persisted
session, a qualified alias must still resolve to the expected model.

The client id is the caller
(`llm-gateway/<id>`) and the consumer contract (`<id>-gateway-v1`) that
analytics group by. Gateway clients never request household priority: Nestor's
conversations go first.

Clients are declared in the secret `AGENTX_LLM_GATEWAY_CLIENTS`, a JSON object
from client id to token, or to an object with `token` and optional `admission`
and `continuity` fields. For example,
`{"codex-windows":"<random>","script":{"token":"<random>","admission":"immediate"}}`.
Give each device or tool its own token to see its load under its own name.
Tokens are unique and at least 16 characters. `patient` admission (the
default) waits up to eight minutes for a busy host, like Hermes's patient
route. `immediate` is refused at once. Invalid JSON fails startup.

### Interactive clients

For an interactive turn on `agentx-primary`, the gateway accepts
`x-agentx-continuity: conversation` together with `x-agentx-busy-reply: conversation`.
This works for both `chat/completions` and `responses`. When the engine cannot
set headers, a client registration used **only for interactive dialogue** can
declare `"continuity": "conversation"`. Leave that field absent on tokens shared
with automation. A partial header pair disables registration-based opt-in for
the request. No client name grants special behavior.

The [Core policy](../../../docs/OPERATIONS.md#local-conversation-continuity)
must be configured. On an eligible request the local relay takes precedence
over the ordinary patient wait. Missing policy keeps the strict path. A
qualified alias, tool result, structured response or pipeline claim cannot
opt into a conversational substitute. A dedicated client still needs its
normal token. Its identity and consumer contract stay attached to the turn.

Inspect `X-AgentX-Conversation-State` for `primary`, `backup` or `status_only`.
The last state has zero generated tokens. Both degraded states display a
notice. Streaming preserves the protocol's terminal event and waits for
native release. If a stream loses its terminal proof before the response
starts, inspect HTTP 409 and `error.executionState`. If it breaks after
output, leave the partial turn unconfirmed and reconcile its original receipt.
Never retry either outcome through another engine.

### Gateway configuration

Every OpenAI client has its own entry here. The installed ones are `hermes` (`immediate`),
`coding-team` (`patient`, token `AGENTX_LLM_CODING_TEAM_TOKEN` in the runner
environment), `memory-review` (token `AGENTX_LLM_MEMORY_REVIEW_TOKEN` in the
collector environment) and `dsh-studio` (`immediate`,
`AGENTX_LLM_DSH_STUDIO_TOKEN`), besides the Codex clients. The former
tokenless Hermes address, `/api/hermes-openai`, is removed; its traffic was
recorded under `hermes-runtime-v1`.

`responses` serves the stateless Responses API that OpenAI Codex uses
(`store: false`, full history in `input`); `previous_response_id` is refused.
Function tools are offered as is, tools in a `namespace` as `<namespace>__<name>`
and freeform `custom` tools as a function taking `input`; answers are mapped
back to the names Codex declared. Hosted tools such as `web_search` have no
local executor and are not offered. Images (`input_image` data URLs, also in
tool results) are sent to the model; other files are replaced by a short notice.
Reasoning streams as a reasoning summary. Core accepts at most 512 messages,
so a longer history folds its oldest turns into one text message.

Codex configuration (`~/.codex/config.toml`), with the client's token in the
environment variable named by `env_key`:

```toml
model_provider = "agentx"
model = "agentx-primary"
model_context_window = 196608
model_auto_compact_token_limit = 180000

[model_providers.agentx]
name = "AgentX"
base_url = "https://<core-address>/api/llm/v1"
wire_api = "responses"
env_key = "AGENTX_LLM_CODEX_TOKEN"
```

Set `model_context_window` to the principal route's context. Codex warns that
it has no metadata for `agentx-primary`; the warning is harmless.

Every door sends inline images to a model that reads them. When the routed
model does not, Core refuses before admission and the gateway asks AgentX
to describe the images, then runs the request with that text in
their place (`X-AgentX-Images-Described: true`). Remote image URLs are refused.

Hermes therefore sends images natively: in its profile, `model.base_url` is
`/api/llm/v1`, `model.default` is `agentx-primary`, `model.supports_vision` is
`true`, `agent.image_input_mode` is `native`, and `auxiliary.vision` uses the
same base URL and model for its vision tool. The description fallback sends
inline bytes to Core's local principal pin through trusted inference.
Each batch requires terminal output and a matching admission release.
Unknown outcomes stop the request. Waiting for a later admission never
replays a previous batch.

Hermes's provider fallback list is owned by Hermes. The runtime export
(`/api/nerve-center/agent-runtime-config/export`) gives Hermes `agentx-primary`
unless `HERMES_AUTHORITY_MODEL` names another model, so a principal switch
never leaves Hermes on the previous model.

### Scheduled work on the principal model

An OpenClaw provider dedicated to time-sensitive tasks such as mail triage
can send `x-agentx-workload-yield: wait` on `/api/chat` and `/api/generate`
with `agentx-primary`. Keep its fallback list empty and omit the conversation
and busy-reply headers. Core checks the model, pin and reservation normally.
Only a retryable workload reservation before dispatch requests a yield.
The owner keeps its claims and pauses between requests once all its in-flight
work has settled. This includes a judge reserved on a separate host.

The principal role and workload share one 45-second wait budget per inference.
Before dispatch, Core checks a temporarily unresolved principal again every
five seconds for `none_active`, `transitional` and `topology_switch_in_progress`.
The principal read joins an ongoing refresh or awaits a new snapshot when the
held one is five seconds old. A conflict, an invalid declaration, a missing
pin on a resolved target or a group with no configured mode capable of serving
the role fails immediately. Every attempt uses the normal role and pin checks.
Once inference starts the bridge never repeats the resolution loop.

After a successful response the
same Core process allows 20 seconds for another tool call on that host while
the workload is yielding. A provider deadline or disconnect can end the wait
sooner. A long prompt, an owner without a yield point or a manual claim can
still return 409. The job gets no substitute answer. No tool, partial stream
or uncertain generation is replayed. Embeddings, benchmark cells, coding and
report providers and explicit model selections do not opt in through this
header. The default provider behavior is unchanged.

### Ollama conversation providers

OpenClaw chat and generate providers can use the same two
[interactive headers](#interactive-clients) and Core policy. The older
busy-reply header alone selects the separate behavior described below.

When the local host is refused (benchmark, maintenance, another resident model),
the OpenClaw protocol answers 409 so an automation records a failed run. A
conversation provider can instead send `x-agentx-busy-reply: conversation`: Core
then returns an ordinary assistant answer in French naming what holds the host
and since when, and nothing falls back to a cloud model. Declare it as a second
OpenClaw provider with the same `baseUrl` plus that header in `headers`, use it
for the conversational agent with an empty fallback list, and keep cron turns
on the plain provider. The provider names an exact model, not a Core task.
`OPENCLAW_CONVERSATION_FALLBACK_TASK` (for example `nestor_answer_light`) lets
that conversation borrow the task's fallback ladder: a busy, unreachable or
quarantined primary, or one that refuses before any output, sends the turn to
the first available rung, without tools or thinking, with the brain named in
the system prompt, a one-line notice ahead of the reply and `X-AgentX-Degraded*`
headers. An outcome that is unknown after dispatch, a partial stream or a
cancelled turn is never replayed. Unset, or with no rung available, the busy
reply remains. See docs/OPERATIONS.md for the ladder itself.

On the principal alias `agentx-primary`, that conversation borrows the
`daily_operator` ladder when the instance configures one (in
`AGENTX_TASK_FALLBACKS_JSON`), else the task above. It degrades only while the
principal host is held or unavailable (claim, workload, quarantine, down),
never because the principal is busy, and only to a rung pinned with a context
on its host; that pin's context replaces the principal's. The degraded reply
adds `X-AgentX-Degraded-Primary-Host` / `-Actual-Host`. Agents keep the model
`agentx-conversation/agentx-primary`; gateway and Pipeline turns are unchanged.

`OPENCLAW_CONVERSATION_HOSTS` (`model=http://host:11434`, comma-separated) sends
an OpenClaw conversation model to one configured inference host instead of the
routed task model, for example a second agent on a smaller GPU. The bridge sets
no `num_ctx`: Core applies that host's pinned context and keep-alive, so pin
the model on the host first or each turn may load it beside the resident one.

`OPENCLAW_CONVERSATION_NO_THINK_MODELS` (model names, comma-separated) makes the
listed conversation models answer without reasoning, whatever thinking level the
agent or session asks for. It suits a spoken lane, where reasoning delays the
first word; other models and Pipeline turns keep the level they were sent.

A model that several uses share takes its reasoning from the use, not from its
name: a gateway provider that sends `x-agentx-think: off` (or `on`) in its
headers sets it for every turn of that provider, over the list above and over
the level the agent asked for. Another provider of the same model keeps its
own. Any other value is refused (400). Pipeline turns keep their level.

The operations projection, protected OpenClaw/DSH launchers, runtime config
export/validation and coding delivery inbox retain their existing HTTP contracts.
Historical `aio-ops-*` wire identifiers and old Product release receipt readers
remain compatible; they do not create another deployment or source repository.

Set private values through the external `AGENTX_ENV_FILE`; Compose forwards the
supported integration variables. Mount external inventories read-only through
`AGENTX_COMPOSE_OVERRIDE` and set `AGENTX_INSTANCE_ROOT` to their container path.
Its optional `config/agent-registry.yml`, `SCHEDULED.md` and old coordination evidence are read-only projection inputs.
Agent Ops and the full `ecosystem_snapshot` view identify Hermes as the active
agent runtime and OpenClaw as the retiring runtime. Historical registry labels
do not determine readiness. Hermes requires fresh evidence of a running gateway
from `/api/hermes/status`. OpenClaw retains its own observed status until retirement.

Both `ecosystem_snapshot` modes distinguish the Pipeline's unfiltered status
aggregation (`counts`, `countsComplete`, `countsObservedAt`) from its bounded
source page (`sourceRowsComplete`). The active and withheld row counts refer
to that page. Priority ordering covers visible rows only. Never subtract
the number of shown tasks from a status total to estimate private work.

Once all legacy jobs are disabled and their receipts reconciled, set
`AGENTX_OPENCLAW_RETIRED=true` in Core. The default is false. Clear legacy
gateway, inventory and execution credentials and stop external cron mirror
and usage collectors. Keep `AGENTX_OPERATIONS_SSH_*`, explicit credential
hosts `SECRETARY_MAIL_SSH_TARGET` and `GOOGLE_CALENDAR_SSH_TARGET`, and
their key and known-host mounts. Coding probes use the Operations SSH
settings with their own configured target.

In this mode Core returns HTTP 410 on `/api/openclaw` and its child routes.
The local Ollama protocol adapter is independent of the retired control UI.
Agent Ops skips the historical manifest and schedule, reads the Operations
observer snapshot and checks its supervisor heartbeat. A heartbeat older
than three minutes degrades the source. The jobs view retains inert archive
rows. Each configured Hermes consultation and each Household lane selecting
Hermes has a bounded unauthenticated GET to `/health` with no redirects and
a 15-second shared cache. This verifies the listener only. CLI-only agents
remain registry declarations. No model or native session is started.

Verify `/api/agent-ops` reports `openclawRetired`, `sources.operations`,
`sources.hermesProfiles` and the independent `sources.hermes` dashboard
status. Check `/api/automations` for active AgentX jobs and scheduled receipts.
The [report migration](../../../integrations/operations/README.md#scheduled-reports)
must be done separately on the worker.

The optional `config/agent-ops-new-member.json` gives the agent runtime's entry
format to the Agent Ops new-member guide: `{ runtime, entryPath, entry, notes[] }`,
where `entry` may use `{{id}}`, `{{name}}` and `{{model}}` in keys and strings.
Without it, the guide prepares no runtime-specific entry.
Do not commit a copy here. SSH key/known-host mounts and remote paths are explicit
instance settings. Inventory SSH does not implicitly enable coding dispatch or
production probing.

Coding delivery defaults to this repository's `ci.yml` and its five required CI
checks. After merge, the operator uses the unified AgentX launcher. A deployed
receipt requires a clean checkout containing the merge, healthy active services
and matching `AGENTX_BUILD_REVISION` values from each container. Configure the
read-only probe using `CODING_DELIVERY_SSH_TARGET`, `CODING_DELIVERY_REMOTE_ROOT`,
`CODING_DELIVERY_ENV_FILE`, and optionally `CODING_DELIVERY_PROJECT_NAME` and
`CODING_DELIVERY_COMPOSE_OVERRIDE`. No push-to-deploy scheduler is installed.
The explicit legacy workflow/product readers are only for old receipts.

The coding dispatch API remains unavailable until an operator configures its
native backend, which lives in `integrations/coding`. Merely enabling these
bridges does not install or start it.

Portable tests live in `test/`; actual Express/Mongo wiring is tested in
`core/tests/integration/runtime-bridges.test.js`. Synthetic tests and Linux CI
do not establish live OpenClaw/Hermes, GPU, printer or coding acceptance.
