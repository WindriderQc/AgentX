# Hermes in personal and family conversations

## Dedicated local Family profile

Personal and Family use separate APIs, profiles and credentials. Configure
`HOUSEHOLD_FAMILY_HERMES_URL` as an explicit loopback or private LAN origin.
Use separate random bearer keys of at least 16 characters for
`HOUSEHOLD_FAMILY_HERMES_TOKEN` (Core to Hermes) and
`HOUSEHOLD_FAMILY_HERMES_PROVIDER_TOKEN` (Hermes to Core). Keep both on the
server. Enable `HOUSEHOLD_CONVERSATION_RELAY_ENABLED=true` and the existing
[Family voice and guardian routing](AGENTS_AND_VOICE.md). Protected local-only
policy still excludes native engines.

Use the native runs API on a separate profile. Configure its only provider
for Chat Completions at Core's private
`/api/voice-personas/family/inference/v1` with the provider key and
`agentx-primary`. Disable fallback providers, native tools, attachments,
memory, scheduled work, auxiliary calls and automatic recovery. Begin
the profile's SOUL.md with a `<family-persona>` section, close it with
`</family-persona>` and keep it within 8192 characters. This is the
profile's contribution to the family prompt. The generated environment
preamble stays out of the local family system message.

Core sends the submitted text or voice transcript and an opaque turn
reference. A new native session key per turn prevents replaying history
outside the parent's selected window. A single authenticated callback on
the same Core process binds the exact text and profile to that turn. The
callback reuses the local conversation service, including its admission,
history, parental grants, tool loop, kitchen timer, screens, spoken response
projection and read-only guardian. Only the final assistant stream goes
back through Hermes. Core checks it against the native receipt, retains the
run ID and records the actual serving host, including a relay. No second
model pass is required. An expired callback after a restart cannot perform
new actions. Inspect the saved turn and native receipt before retrying.

For an operator check, leave `HOUSEHOLD_FAMILY_CONVERSATION_BACKEND=agentx`.
Create a single Family session with the ordinary family pack, mode and
scope and explicit `backend=hermes`, supplying the provider bearer on the
private connection at session creation. Ordinary clients retain the
configured default. Qualify audio, tools, views, interruption and guardian
handoff before changing the default to `hermes`. Only the family scope
of `kidx_nestor` uses this profile. Reader and the local LLMx scene
path stay separate. Set the default back to `agentx` to roll back new
sessions. Retain the Family API and provider for existing Hermes sessions.
The personal API is never a fallback.

Check the isolated paths with `node --test core/surfaces/household/test/family-hermes.test.js`
and `npm test --prefix core -- --runInBand --runTestsByPath tests/integration/household-family-hermes.test.js`.

### Send only the current household input to native engines

Set `HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY=true` on Core to keep Hermes and
OpenClaw available for ordinary typed or dictated turns while preventing
automatic Core source transfer. The current text is sent under the selected
native session identity. Core omits selected notes, household members, older
messages, recaps, screen contents, work and review context. A file or a
private-source transfer is refused before native submission, with a local
conversation offered for that task. The same policy covers retries and worker
callbacks. A lost admission with an older enriched payload needs native
reconciliation. Stored user preferences are preserved.

On the personal surface the browser still submits its screen fields. Core skips
automatic intake of the selected card and ArtX observation, model-based
collaboration and contextual illustration sampling. The opt-in switch can
group verified personal voice cards locally. The layout and current selection
stay outside the Hermes request and collaboration reader. Core can still open
material directly. Ordinary list, table and text cards from personal Hermes
voice wait for a matching complete written reply. Speech can start earlier.

The [optional local voice relay](AGENTS_AND_VOICE.md) can use a bounded
read of completed personal turns when history and local layout are enabled.
The explicit Hermes request stays unchanged. A relay correction is local
to Core and does not enter native history on return.

A rejected voice receipt still fails the turn. The delivery comparison records
lengths, the common prefix length, channel counts and equality flags when
bounded projection succeeds. Oversized or unparseable data yields only sizes.
These diagnostics contain no snippets and never authorize replay. An unchanged
spoken channel cannot establish that displayed details agree.
[Contextual presentation](CONTEXTUAL_PRESENTATION.md) · [ArtX](ARTX.md)

For personal voice turns, Core supplies a fixed, per-request style instruction
separate from user text. Simple questions get a direct answer. Before substantial
work Hermes is asked to outline one or two steps and their purpose in one public
sentence, then continue the authorized work in the same turn. Typed turns in
explicit-input mode carry empty instructions. Retries preserve the original body.
The [shared voice instruction](CONTENT_PRESENTATION.md#voice-and-screen-instructions) asks for the spoken summary first
and complete supporting detail in screen blocks. A block opening releases the
summary to playback while the written content is still streaming.

A confirmed public interim message releases the last spoken words to the voice
player while the run continues. The browser keeps tool activity on screen and
speaks the plan once. Native execution can overlap playback. The model controls
whether it supplies a plan before calling a tool.

For a stand-alone engineering Pipeline status request in a personal Hermes
conversation, Core posts the four active-status counts directly in the local
conversation. Personal LLMx uses the same response. The request and result
stay in Core.

Core also handles a direct request to see the children's chores locally.
It opens `/kid` in the conversation and keeps the requested day. The person
selects a profile in the read-only page. [Family pages](AGENTS_AND_VOICE.md#family-pages-clock-and-speech-projection)

For a direct question about the configured model, Core reads the personal
Hermes profile's model selection and resolves local aliases against the active
routing snapshot. Core gives the read 1.5 seconds and reports the configured
target or an unavailable reading with a local status receipt. This read starts
no native run or inference. For other wordings, the personal agent can call
the owner-only `model_status` tool to read the same configured target. It
accepts no profile or host supplied by the model.
The provider that actually served an earlier turn belongs to that turn's receipt.

This mode allows the native engine to use its own previous history and actual
provider, including a cloud provider. A person can disclose information in
the current message. For households that require all current input and native
history to stay local, the stricter option below takes precedence.

### Household sources restricted to local inference

With `HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY=true` the browser offers only
AgentX / Ollama for new household sessions. Configure Core's inference hosts
for local models. Core rejects explicit Hermes, OpenClaw and OpenCode
selections before submitting a protected turn. A local listener cannot
establish where its native worker sends inference requests. The explicit
input restriction above does not establish local execution either.

Core retains the original transcript and native identifiers. Opening another
turn in a native session returns `HOUSEHOLD_PROTECTED_SOURCES_LOCAL_ONLY`.
Start a new AgentX conversation to continue locally. The OpenCode model
catalogue, Desktop history refresh and reconciliation also stay unavailable
under this policy. A known Hermes run can still be observed or stopped.
A lost Hermes dispatch without a run identity requires
native reconciliation because replay would submit the original private payload.
The native work observer and browser speech-service fallback are unavailable
while this policy is active. The owner-memory adapters must also be installed on
native runtimes accessed independently of Core's household sessions.

A separate native worker would need verified isolation for the full lifetime
of its persisted sessions. Qualification uses synthetic inputs and a counted
external destination. Check provider overrides, tool results, compaction,
fallback, retry and process restart. A refusal before dispatch checks Core’s
admission policy alone. Keep independently operated channels separate.

Nestor's personal surface can use Hermes for its native agent loop while Core
keeps the visible conversation, selected context and receipts. The browser's
existing microphone, local transcription, segmented speech, interruption and
reactive avatar remain in use. Family and LLMx scene sessions cannot select
the personal Hermes profile. Existing conversations keep their selected engine.

## Configuration

Set `HOUSEHOLD_HERMES_URL` to the private Hermes API origin and
`HOUSEHOLD_HERMES_TOKEN` to its server-only bearer credential. Optionally set
`HOUSEHOLD_PERSONAL_CONVERSATION_BACKEND=hermes` for new personal conversations.
Set `HOUSEHOLD_HERMES_ASSISTANT_NAME` to recognize direct model questions
addressed to a custom assistant name. The default name is Nestor.
The catalog exposes only whether Hermes is configured, never its token or
endpoint. The browser retains its own explicit engine choice.

Use the native Hermes gateway API (`/v1/runs`), which differs from its web
dashboard. Configure an isolated instance with its chosen provider, identity
and toolset. A Codex subscription connection belongs in Hermes' protected
native credential store. No OpenAI credential is passed to Core or the browser.
The operator chooses the fallback provider in Hermes; a local Core inference
endpoint retains Core's ordinary model routing and admission. Do not lock
each request to a provider/model when native fallback is required.

## Shared tools and usage guidance

Hermes consumes AgentX capabilities; it does not own a parallel tool library.
Follow [the shared capability contract](SHARED_AGENT_CAPABILITIES.md) when
developing tools from any coding client or runtime. Configure its native MCP
client against Core's private `/mcp` bus and explicitly select the toolset and
tools appropriate to the profile. Keep the narrower `/mcp/memory` endpoint for
memory-only consumers. Never expose the owner bus to a family profile.

An owner profile can select `personal_task_dossier` on Core's personal
`/api/consumers/nestor/v1/mcp` transport for
evidence-based personal-task review. Its read/propose operations are shared
with Local; the human decision remains in My day. Explicitly add the tool to
the native profile's selected MCP tools when installing this capability.
Discovery alone does not grant it to an existing Hermes or OpenClaw session.

Install the reviewed [agentx skill](../skills/agentx/SKILL.md) through
the native Hermes skill mechanism (for example `skills.external_dirs`
pointing at the deployed checkout's `skills/`, so each deploy updates it). The same source is suitable for other
authorized clients. Native skill-reading tools and API toolsets must be enabled
explicitly; a copied skill alone does not activate Core tools. Keep native
sampling disabled unless the instance deliberately admits that extra inference.

Qualify discovery and real tool execution separately. Core's catalogue is not
evidence that the current Hermes turn can call it, and a configured MCP URL is
not a completed capability check.

### Specialist consultations

For a completed Hermes `consult_team` request, read `evidence.runtime.provider`
and `evidence.runtime.model` on the result for the same `requestId`. Each
identifier comes from the matching native receipt. Missing fields are unknown.
The top-level `runtime` names the engine. A reported alias identifies only
what Hermes observed. For CloudX, the owner MCP tool checks Core’s current
cloud budget before a new request. A closed or unavailable budget blocks a
new request and leaves `status` available for earlier requests.
See the optional [subscription transport](../integrations/hermes/cloud-transport/README.md)
for shared Hermes OAuth and the additional budget checks at each model call.

## Turns and interruption

Core records a dispatch fence in the canonical conversation before admission.
The browser turn determines a stable idempotency key; native session affinity
uses a stable server-generated conversation header. An existing Hermes session
keeps its history, including compression, without retransmitting Core history
on every turn. Selected notes and reference material remain user-context data.

Public text deltas and content-free tool activity are translated into the
existing conversation stream. Internal reasoning and raw tool arguments/results
are excluded. Core separates confirmed commentary from the next phase in the
text and speech stream, including answers supplied by the terminal receipt.
Hermes can omit an interim marker for repeated tool commentary. When the
personal voice stream ends with the entire native answer but the preceding
text is unconfirmed, Core checks a bounded page of that native session once.
The current request, time, tool names and paired call IDs, every commentary
and the complete answer must agree. Plain speech allows different blank-line
spacing between the same lines. No history is forwarded to a model or
added to the turn by this check. Failed verification keeps the mismatch.
The terminal native receipt supplies reported model, provider and usage.
The served model and provider alone cannot establish that a fallback occurred.
Content-free tool-completion receipts are journaled before consuming the next
event. Duplicate turns and archived recovered replies retain those receipts,
native tokens and provider, including when the reply text was already saved.
Recovered knowledge-search receipts set the same RAG flags as live turns.
Completed direct cloud runs also submit an idempotent
[declared usage receipt](ANALYTICS.md#declared-native-usage) to Core; local
fallback does not declare another cloud call.

### Permission requests during a turn

Hermes can ask for permission before a flagged action. In a streaming personal
turn Core keeps the run open and sends the request to the page that holds the
turn. The page says that permission is needed and why in one plain sentence,
then shows the exact command with **Refuse**, **Allow once** and **Always allow**.
The choices come from Hermes. **Always allow** appears only when Hermes offers
it, and the card names the command type it covers. Hermes saves that choice in
its own profile, where it applies to every surface of that profile.

Only a tap answers. A spoken reply interrupts the turn, which stops the run and
withdraws the request. With no answer, Hermes refuses at its own deadline
(`approvals.timeout`) and the turn continues. A command longer than the display
limit can only be refused from the card.

The answer names the exact native request and execution generation. Core sends it
once: a lost response is reported as unconfirmed and never sent again. A
one-time token reaches only the live stream, so another page, a reload or a
caller who knows the session cannot answer. After a reload, use the native
console or let the request expire. Core keeps neither the command nor the token.

Non-streaming turns, Family and background consultations cannot show a request.
Core stops those runs with `HERMES_APPROVAL_REQUIRED`.

### Interrupting a turn

An interruption requests the native run's stop and waits for terminal status.
An uncertain result retains its fence and blocks replacement. A lost acceptance
is reconciled using exactly the stored body and key, for at most fifteen minutes;
older uncertainty requires native-owner reconciliation before any new launch.
A pending turn whose stream was lost can be recovered from a matching terminal
receipt. If the final answer diverges from the streamed text, Core records
`HERMES_OUTPUT_MISMATCH`. The delivered turn remains failed and its fragment
stays visible. A native completion cannot replace a settled answer, failure
or cancellation on reconnect, history reads or the next request. Reads defer
recovery while a live turn is still settling. Repeating the latest browser
identity retains its delivery outcome.
A provisional completion is rechecked against the same native run. A confirmed
failure, interruption or cancellation closes the original pending turn before
another request can replace its journal. A late read cannot replace a newer
receipt. No Core-level retry through a different agent loop occurs.

On a lost delivery the browser reads the exact retained personal turn by
session and client turn ID. It never resubmits that prompt automatically.
A confirmed cancellation stops pending speech. An unresolved result directs
the user to the original history. A voice playback error after successful
delivery leaves the written answer in place. Family and ephemeral conversations
do not use this retained-history recovery path.

An optional [conversation relay](NESTOR_CONVERSATION_WORK.md#local-conversation-relay)
lets a new spoken turn use the existing local guardian while an exact
detached Hermes run is still transported and freshly observed running. The
original action, native session and result stay with Hermes. Missing native
proof gives a status, never a guessed busy state or another dispatch. This is
separate from a background reviewer. For direct requests to file Pipeline
tickets or GitHub issues, the relay explains that it cannot submit them.
When asked to resume a conversation without prior messages, it asks which
topic to resume. Return context identifies the relay turns
as historical reference data and asks for visible corrections when necessary.

Hermes retains its own native execution history on the operator's host. Core's
conversation erasure does not automatically erase that external native store.
The operator manages that store through Hermes' own lifecycle controls.

The personal [ephemeral conversation switch](EPHEMERAL_CONVERSATIONS.md) refuses
Hermes dispatch because this native contract requires a durable journal. The
interface offers an explicit AgentX / Ollama choice for ephemeral exchanges;
ordinary Hermes sessions keep their existing tools, routing and history.

## Acceptance

CPU fixtures cover session persistence, family exclusion, private credentials,
streaming, local-fallback attribution, lost responses, idempotency expiry and
confirmed cancellation. Live conversation and speech checks require the
instance's heavy-work queue and native admission. Physical microphone/playback
acceptance remains distinct from synthetic tests and a healthy API listener.

## Stream completion and uncertain stops

A terminal native receipt completes any missing streamed suffix through the same
speech/display parser, without repeating the prefix. A divergent terminal answer
refuses success and retains its receipt. A terminal SSE event ends the subscription
even if the HTTP connection stays open; Core still reads the terminal status.

A failed stop response never authorizes another turn. Core can confirm the original
run by a fresh status read, without repeating the stop. If it remains uncertain,
the original fence stays held. Content-free error codes and run identity accompany
the error in server diagnostics, including failures after HTTP streaming began.
These fixtures do not establish the root cause of a historical transport failure.

### Bound long Hermes chat requests

Core limits chat inference to 512 messages. Short tool exchanges can exhaust
that count before Hermes reaches its token threshold. In a profile using
`agentx-stream-delivery`, the custom `agentx-primary` route ending in
`/api/llm/v1` packs history at **400** outgoing entries, targeting **320**.
The check includes Telegram, API turns, retries and final summaries. It
runs after request middleware, including ephemeral personal context.

Only the outbound copy changes. The first and latest user messages, the
latest 96 entries, system and developer messages, non-text media and private
reasoning stay separate. Older completed tool rounds are grouped first,
preserving call IDs, arguments and results as chronological JSON inside
a tool result. Plain historical dialogue can also be grouped as labelled
data. Each block must round-trip intact. The model sees a different layout
for older exchanges and JSON quoting may add tokens. Native token compression
remains independent. There is no new model call, session rotation or memory
write for this count limit.

At **480 or more** entries after packing, the adapter refuses locally before
Core. Inspect prior action receipts before continuing. Keep the original
conversation available. For exceptional histories with many protected rows,
use native `/compress` or start a separate session. Logs contain only counts.
Hermes middleware can skip failed hooks, so the check wraps both lazy
`agent.chat_completion_helpers` dispatch targets. The startup probe below
requires the checked paths to pack a 521-entry fixture and reject 480
protected entries before either mocked transport is called.

### End a broken provider stream after delivery

For a dedicated Hermes API profile, install
[`agentx-stream-delivery`](../integrations/hermes/stream-delivery) as
`plugins/agentx-stream-delivery` under the profile home, enable it in
`plugins.enabled` and restart the idle gateway. The stream interruption check targets top-level
`api_server` requests to `agentx-primary` through the custom chat-completions
provider. It runs inside Hermes, where a stream lost after visible output
and a genuine output-token limit can both appear as `finish_reason=length`.
Only Hermes' marked partial stream ends the turn as a non-retryable failure.
The native transcript retains the fragment. Core records the failure and
the next user message can continue in the same session. Normal length
continuations, pre-delivery error handling and successful-turn reviews keep
their native behavior.

The Hermes request hooks lack the native response marker. This opt-in
adapter wraps the private `agent.turn_truncation._continue_text` decision
in the profile process. Test every candidate runtime before starting
the gateway. Use a fresh disposable Hermes home with the candidate's
dependencies, only this plugin enabled and a plugin link to the exact
release being checked. The check uses synthetic responses and no model.

```sh
export HERMES_HOME="$probe_home" AGENTX_PROBE_HOME="$probe_home"
export HERMES_DISABLE_LAZY_INSTALLS=1
hermes --run-module unittest discover -s "$release/stream-delivery" -p verify_runtime.py
```

Require both a zero exit code and the line `agentx.stream-delivery.v2 verified`.
The probe requires actual plugin discovery, a failed run without continuation
after a broken stream or a missing terminal event, and normal continuation
at a real output limit. It also exercises both chat dispatch paths below. An empty or skipped test run cannot qualify a build.
Keep an independently runnable, tested fallback for an incompatible update.
Verify the enabled plugin and its target again after restoring the profile.
Run `python -m unittest discover -s integrations/hermes/test -p "test_*delivery.py"`
in a Hermes environment. A real mid-stream break requires separate live
qualification. To remove this policy, retire its startup check, disable
the plugin and restart the idle gateway.
