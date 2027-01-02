# Shared capabilities for agents

AgentX Core and its domain services own reusable capabilities. OpenClaw,
Hermes, browser surfaces and other clients consume them. Connecting a new
runtime does not create another owner of personal memory, documents, tasks,
business rules or action results.

## Development contract

This contract applies when developing tools from Codex, Claude Desktop,
OpenClaw, Hermes or another coding client. Project instructions link here;
the chosen development environment does not change capability ownership.

- Implement domain behavior once in the responsible AgentX service. An existing
  capability is reused before a new route or implementation is introduced.
- Publish a bounded contract through an existing supported API or the Core MCP
  skill bus. Extend the shared contract when functionality is missing.
- Keep runtime adapters limited to transport, session identity, argument/result
  translation and presentation. They do not reproduce stores or business logic.
- Verify domain behavior in AgentX and verify each changed adapter separately.
  Successful tool discovery does not prove successful execution through a client.
- Keep deployment addresses, credentials, owner data and execution receipts in
  the private instance layer or native stores, outside the public repository.

## Runtime contract

The client uses only the tools actually exposed to its session. Shared code does
not grant identical permissions to every client: owner, family, scheduled jobs
and specialists retain their existing scope and approval requirements.

Core retains canonical data and domain results. A runtime may retain its native
execution history and session memory; these are not a replacement store for
Core's shared personal facts, tasks or documents. An action is confirmed only
after its successful result, with the available domain and execution receipts.

For current personal recall, the native owner adapters read `turn-context`
through `POST /api/consumers/nestor/v1/memory/notes` on qualifying local turns. Core projects
a bounded lexical match of active notes and returns the source-precedence
policy. A match to a retired note signals a protected recall turn without
returning its text. The runtime refreshes this evidence even in continued chats
and limits native history tools during protected turns. For those turns, the
Core inference bridges consume the system policy's control line and send the
current question, evidence and any tool results from that turn to the model.
A missing value stays unknown. Explicit transcript requests keep their history
tools and report past conversation as historical evidence. The live note read
and the native transcript retain their own access scopes. Family and delegated
turns do not receive this owner projection.

Both adapters require the operator-configured Core on loopback or a literal
private LAN address, the pinned `agentx-primary` and a personal profile without
a native provider fallback. OpenClaw binds the actual run to the configured
Ollama bridge at `/api/openclaw-ollama`. Its projection is transient system
context. Hermes checks the actual provider, model, transport and base URL
on each request against the custom Core gateway at `/api/llm/v1`. An unknown
destination, mixed profile or cloud attempt receives no automatic note
projection. The Hermes adapter also requires the local turn binding for every tool on the
Core and owner MCP connections, including newly added tools. OpenClaw uses
its declared personal harness tool catalogue for the same check. This covers
family photos, mail, identifiers, the personal dossier, accounting and Life
Atlas. Each tool retains its existing caller permissions. A verified local
Family or scheduled run can use its existing tools without receiving the
owner’s automatic notes.

Install the [Hermes owner memory plugin](../integrations/hermes/owner-memory-turn)
in the trusted personal API profile with its `agentx-owner` MCP connection.
When a private Hermes dashboard selects that same trusted profile, the instance
can opt in to its native `tui` turns with
`plugins.entries.agentx-owner-memory-turn.settings.allow_tui: true`. This setting
applies to native TUI sessions in that profile. The plugin verifies the same
local destination, fallback configuration and turn identity as for the API.
These hooks govern the projection and those named reads. Previously saved
conversations, tools outside these connections, workspace files and instructions
can independently contain private information. Cloud qualification uses a separate synthetic
profile and fresh conversations with synthetic sources only.

[Work lifecycle](WORK_LIFECYCLE.md) defines task/issue routing, fact ownership,
actor roles and queue interpretation. Runtime adapters preserve Core's read
projections rather than infer automatic execution from a stored status.

Selected context sent to a cloud model crosses that boundary even when the
source service remains local. Expose the capability set intentionally and do
not treat all private data as automatically needed for every conversation.

Portable operating guidance lives in one skill, [agentx](../skills/agentx/SKILL.md):
a short entry page and chapters for access, the personal and family assistant,
Living Sources, operations, Benchmark, Data, development and ArtX. Install it in each participating runtime through that runtime's
native skill mechanism, from the instance (`/api/operator-skill/download`)
or by reading the deployed checkout's `skills/` directory directly. A repository `AGENTS.md` guides development;
it is not automatically loaded by deployed agents. The skill explains how to
use capabilities and does not itself install tools or widen permissions.

Turn-bound tools also depend on the active surface, the request and the current
observation. Family can offer `family_read_screen` for an admissible selected
card and ArtX tools for the display bound to the turn. Core chooses the
record identities. The runtime supplies the supported operation and arguments.
[Family conversation paths](AGENTS_AND_VOICE.md#conversation-paths) · [ArtX](ARTX.md)

## Existing transport

Core's [local advisory decision API](LOCAL_DECISIONS.md) classifies supplied
context using the existing principal pin. It is opt-in per call and executes
no domain action; runtime tool exposure and live qualification remain separate.

Core's `/mcp` endpoint exposes the shared skill bus. `/mcp/memory` is a narrower
view of the same implementation, limited to personal-note search/save and RAG
search. Use the catalogue advertised by the selected endpoint rather than
assuming every product tool exists in every deployment.

Keep both endpoints on the trusted private network. The handler in
`core/routes/mcp.js` selects a catalogue by path. It does not check a human
code or identify a person. The memory profile includes owner reads **and**
writes (`memory_search`, `memory_remember`, `rag_search`). Restrict transport
access accordingly. A client allowlist only limits that client's tools.
See [network access](PARENTAL_ACCESS.md) and [operations](OPERATIONS.md).

The owner bus exposes `judge_calibration` for bounded standalone calibration
reads and owner-requested cancellation. It records the same durable intent as
Core's operator API. Native Benchmark recovery remains responsible for proving
release; clients never clear admissions, child quarantine or queue receipts.
See [the cancellation contract](OPERATIONS.md#cancelling-a-standalone-judge-calibration).

OpenClaw uses its existing Core integration and permission model. Hermes can
consume the same bus with its native MCP client. Provider choice and the number
of agent roles do not change the domain owner. Direct AgentX/Ollama inference
does not become a tool-executing agent merely because a capability is published.

The [presentation/read contract](CONTENT_PRESENTATION.md) follows this same
ownership: Core projects and validates the exact Analytics view snapshot;
Hermes uses `read_presentation` on this bus and OpenClaw relays it through its
optional private-owner adapter. The runtime does not implement another page
reader. Current selection and display observation do not grant domain access.

### Network read profile

Set a dedicated random `AGENTX_NETWORK_READ_TOKEN` (32–256 printable non-space
ASCII characters) on Core and use Bearer authentication at `/mcp/network`.
Unset or invalid credentials deny access. This is an isolated catalogue on the
existing bus. No other tools, task creation, scan requests, owner notes or
edits are granted. The shared compact `network_devices` view remains capped
at 50. The three specialist tools are absent from the shared and Family buses.

- `network_history` matches an exact ID, address, alias or hostname against
  Data's full inventory inside Core. Only a unique match opens the retained
  device history. At most four ambiguous candidates, eight positive witnesses
  and twenty transitions are returned. Repeat with the record ID and `before`.
- `network_collectors` pages by offset in scanner ID order. Data supplies
  `covered`, `silent`, `stale` or `retired` for each collector. A recent
  scan alone cannot establish coverage. A retired collector remains a
  historical witness and never counts toward current coverage. An alert
  reason is a condition, not an incident receipt.
- `network_changes` reads [Data's change feed](../data/README.md#network-identity-coverage-and-history).
  The default start is midnight yesterday in the planning time zone. Continue
  with the returned ISO `since` and `next` as `before`. Check the last page
  before reporting totals. Network observations are untrusted evidence.

Each read includes Data's `coverage` (expected, covered, retired, active,
fresh and status) and the same `freshness` sentence as `network_devices`.
The `inventory` field reports counts and truncation for its compact all-device
view without sending that list. An unavailable registry yields a tool error
for collector reads and null coverage for other reads. This differs from
`unavailable` (expected but none covered) and `unconfigured` (none expected).
`collectorState` on events and sightings describes the source at read time.
Complete coverage never guarantees visibility of every device.

## Qualification

Separate these observations:

1. The server advertises a tool and the client exposes it in the intended scope.
2. An actual client turn calls it and receives the expected bounded result.
3. Any domain mutation is present in the canonical service, with its receipt.
4. The visible conversation and interruption/recovery behavior remain correct.

Use isolated fixtures for source checks. Queue live model and shared-compute
qualification through [the heavy-work procedure](HEAVY_WORK_QUEUE.md). Retain
native admission, stable request identity and recovery rules. Do not replay a
possibly executed mutation to compensate for an uncertain transport result.

`integrations/openclaw/super-dad-memory/test/team-brief-runtime-parity.test.js`
compares the owner MCP transport used by Hermes with OpenClaw's existing HTTP
brief client through the real Core routes and synthetic Secretary and
Accountant records. It checks complete briefs, unavailable sections, record
continuation, the source of the latest transaction date and Core failure
without a database, model or live runtime. Run it with
`node --test integrations/openclaw/super-dad-memory/test/team-brief-runtime-parity.test.js`
after installing Core dependencies; it also runs in the existing integration
suite. This transport check does not establish live runtime parity.

## ArtX display capability

Nestor’s [ArtX](ARTX.md) shares its scene selection and source-backed display
reader through Core's `artx_present` and `artx_read` tools. The browser reports
visibility; Core supplies sky geometry from the same snapshot used to draw it.
Use the current display reference and preserve selected, hidden, expired and
unavailable states. The skill's [ArtX chapter](../skills/agentx/references/artx.md)
also guides the silent idle task; it grants no additional runtime permissions.

## Language-independent access

Follow the [audited capability inventory](NESTOR_CAPABILITIES.md). The model
receives the eligible tools before interpreting an ordinary request. A local
shortcut can finish a clear standalone command early. A miss must still reach
the authorized model with the original intent. Keep exclusions explicit and
scoped. Never grant access, widen an audience or remove a confirmation because
of wording. The same rule applies to spoken consultation and native profiles.

The surface CI checks the composed catalogues, shortcut registry, browser
actions and model offers across equivalent contexts. Verify a new intent
with shortcuts disabled and include a withdrawal or negation. Exercise tool
choice separately through the [scheduled language check](NESTOR_LANGUAGE_CHECK.md).
Review [potential denials](FAILURE_DIAGNOSTICS.md#nestor-capability-denials)
against actual grants and receipts before changing a skill.

## Personal runtime parity

Personal harnesses retain the general Core MCP bus and may additionally connect
`/api/consumers/nestor/v1/mcp`. This owner transport is intentionally absent from
`/mcp` and `/mcp/memory`; family and narrow memory clients do not discover it.
It uses the existing Nestor consumer network/native access boundary, not a
new model-supplied audience. Do not configure it for a family runtime.

| Capability | Shared execution |
| --- | --- |
| Current local collaboration | `collaboration_context`, scoped selected display and sourced research excerpts; no work dispatch or business effect |
| Current presentation | `control_presentation` requests a change only on the selected live personal card. It cannot reveal hidden content, supply a URL, select a video or open another tab. |
| Personal YouTube player | [`youtube_search`, `youtube_play`](CONTENT_PRESENTATION.md#youtube-in-personal-nestor) share the public-topic resolver with local Nestor. Playback requires a separate choice on the current list. |
| Personal model | `model_status` reads the current Hermes profile and resolves its configured alias through Core. It cannot attest which model served an earlier turn. |
| Home Assistant plug | `home_assistant_plug`, a configured plug’s reported state, watts and optional cumulative kWh. The [Maison page](HOME_ASSISTANT.md) uses the same Core reader. |
| Home Assistant lights, switches and sensors | `home_assistant`: list, dated reads and on/off commands for the [devices the instance lists](HOME_ASSISTANT.md#lights-switches-and-sensors). A command is reported done only after a matching fresh read. |
| Owner notes, mail journal and archive | Existing Core note, journal and owner-private recall services; `mail_recall` results add bounded links to records sharing an exact message or thread id |
| Suggestions on request | `context_suggestions`: bounded proposals with evidence from tasks, souvenirs and Life Atlas; no push, digest, task creation or feedback store |
| Life history moments | `life_history`: the existing Nestor history contract (search, get, status; propose and add stay proposals the owner decides in Life Atlas) |
| Secretary and Accountant records | `team_brief`, including freshness and unavailable sections |
| Live specialist actions | `consult_team` with the installed native collaborator |
| Pipeline status and tasks | `ecosystem_snapshot`, `pipeline_tasks`, existing `create_todo`; `pipeline_feedback` records an agent note or verdict through the same feedback record as the Pipeline route, refused under an active automation lease |
| Engineering provenance and authority | `work_relationships` and `work_authority`, shared Core dossier reads; no authenticated human principal or execution grant |
| Pipeline deliverables | `pipeline_artifacts`: registered receipts and verified bounded text |
| Storage file names | `find_files`, reading the existing index, not arbitrary disk content |
| Current public research | `web_search` through Core SearXNG; native Main for page reading |
| Heavy-work queue | `work_queue`: read, file a planning request (coding or Nestor source, no executor) and cancel an unstarted one; no reservation, dispatch or resource ownership |
| Existing coding and assistant workflows | Native Main consultation retains its installed tools and Pipeline policies |

Clients that launch local commands, such as Claude Desktop, reach either bus
through `integrations/mcp-relay`. HTTP clients such as Codex can also use this
adapter for automatic catalogue discovery: it polls only the configured bus's
`tools/list` and emits MCP `notifications/tools/list_changed` on a complete
catalogue change. Calls remain unchanged, with no local tool logic or registry;
the adapter advertises this notification capability in its initialize response.
See the [relay installation and acceptance](../integrations/mcp-relay/README.md).
Codex chats whose notification feature remains disabled use the
[shared native catalogue watcher](../integrations/codex/README.md): it fingerprints
complete HTTP catalogues and updates only a changed bus's cache revision through
native configuration CAS and reload. This transport adaptation preserves tool
restrictions and in-flight bindings, without model calls or daemon restarts.
Core counts MCP `tools/call` exchanges by day, bus, tool and `x-service-caller`.
`GET /api/agent-tools/usage?days=30` reports each advertised tool and its
measured call count. This telemetry covers the bus exchange. Turn-bound Core
calls have canonical turn receipts. Ambient or contextual inference is
attributed in Analytics by caller detail. Display visibility has its own
browser evidence.

Consultation requests require a stable UUID. Core stores the complete question,
dispatch fence, exact native session/run, answer and tool evidence in canonical
conversations. Duplicate delivery replays the same request; changed content
under its identity refuses. The asynchronous response must be polled. Lost
acceptance is reconciled by reading the original native session; ambiguity
retains the fence. No absence, timeout or process restart permits relaunch.
This transport does not grant shell access, bypass campaign approval or turn a
queued request into proof that work finished. Source tests validate contracts;
installation and live runtime parity require separate acceptance receipts.

### Team consultation engines

The owner chooses a member through `consult_team`. Core selects the installed
runtime for that member. A conversation style only changes presentation.
Agent Ops → Team shows defaults for new personal and family conversations and
the configured consultation bindings. These describe configuration. Check
runtime health separately and verify the actual run receipt.

By default the five existing roles retain OpenClaw. An operator can set
`AGENTX_TEAM_HERMES_JSON` in the private Core environment to an object keyed
by member. Each value requires three fields, `profile` (a short identifier),
`url` (the dedicated Hermes API origin), and `token` (its private bearer).
The profile labels a separately installed service. A request cannot select
a URL, inject a profile, or change a running agent. Give each binding its own
endpoint and credentials, separate from the personal conversation service.
The optional `reviewer` role is for technical review of supplied material.
Install it without tools or personal memory. It appears in owner discovery
only when configured. Invalid configuration blocks new consultations.

An optional `access` field with value `read` declares a dedicated reader.
Discovery, Agent Ops and consultation receipts expose this restriction.
The [specialist MCP server](../integrations/specialist-mcp/README.md)
and the profile's effective tools enforce it. A label alone cannot remove
write permissions from another runtime. Configure the reader only after
checking the tools actually exposed to the model. Existing scheduled jobs
and native actions retain their original owner.

Additional private Hermes readers use the same table with `access: read`,
a profile identical to the new member ID, a dedicated origin and token,
`names` (one to five distinct direct addresses, member ID first, ignoring
case) and a short `expertise` string. Core advertises them through the
owner tool and Agent Ops. They have no default route. A direct address
followed by punctuation in a personal Hermes conversation sends only the
submitted text to that profile. The native session key is scoped to member,
binding and chat. Each turn has a separate durable consultation receipt.
Only the private adapter can reconcile these requests. A mention addressed
to the principal stays with the principal. There is no Family, child,
ephemeral, attachment or other backend fallback. Owner scope follows the
[existing LAN and device model](PARENTAL_ACCESS.md), which does not identify
the person at an unpinned browser.

A built-in role with `access: read` may also declare `names`, under the same
rules, to become directly addressable. It keeps its own description, so it
takes no `expertise`. With `"names": ["CloudX", "Cloud X", "Claude X"]` on
`cloudx`, the owner says « CloudX, … » in the personal conversation and
CloudX answers with its own voice and its own thread. Include the spellings
that speech recognition produces. Core reads the live cloud budget before
each new request, as it does for `consult_team`. A closed or unreadable
budget sends nothing and says so. An earlier request stays readable.
CloudX receives only the submitted sentence, never Nestor's history,
memories or tools. Adding `access` changes the binding identity: let
pending CloudX requests settle first.

Every new delegated request snapshots the runtime, profile and native session identity.
Hermes gets an independent session for each UUID. Its only input is the
explicit owner tool question. The specialist profile supplies its own
instructions. Core does not add a Household turn, attachments, history or
selected sources. The browser input guard stays on the Household path and
the local-only backend restriction still applies. Only an exact terminal
receipt can produce an answer. After a disconnect Core observes the saved run
without stopping or relaunching it. A lost acceptance without a saved run ID
requires native investigation. Keep the original binding until pending runs
settle. Removing a route leaves completed answers readable and never sends a
pending Hermes request to OpenClaw.
