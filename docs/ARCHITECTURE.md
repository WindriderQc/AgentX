# Architecture

[Components](#components) · [Ownership](#ownership) · [Access and identity](#access-and-identity) · [Surfaces](#surfaces) · [Decisions](#decisions)

The [private LAN](PARENTAL_ACCESS.md) is the human access boundary. AgentX
has no user accounts or shared human code. [Voice access](VOICE_ID.md)
does not establish speaker identity.

## Components

| Component | Responsibility | Runtime dependencies |
|---|---|---|
| `core/` | Express UI/API; conversations, inference and routing, tools/tasks, memory, attachments, runtime coordination; hosts the surfaces | MongoDB; selected inference endpoints; Benchmark/RAG APIs |
| `benchmark/` | Model evaluations, profiles, scoring, judging and comparison | MongoDB; Core; selected inference endpoints |
| `rag/` | Ingestion, chunks, embeddings and retrieval | MongoDB; Qdrant; Core embedding proxy |
| `data/` (optional) | Filesystem/network inventory, GPU telemetry, feeds, exports and janitor operations | MongoDB; explicitly configured collectors, roots and feeds |
| `shared/` | Cross-service contracts, utilities and the local test harness | None; no separate service |
| `integrations/` | Host-native adapters: OpenClaw tools, coding team, Secretary, operations helpers, memory-review and Data collectors, benchmark harness broker | External instance settings |
| `skills/` | Portable authoring capabilities and format validation; `skills/agentx` is the operator skill, which Core serves as a zip (`GET /api/operator-skill/download`) together with the instance's own sheet when `config/operator-skill/instance.md` exists under the instance root | Explicit consumer invocation |

Each service keeps its own process, `package.json` and test suite. One Compose
definition and one launcher (`agentx` / `agentx.ps1`) run them all.

Compose defaults to project `agentx` and `agentx_canonical_*` volumes. Selecting
another project isolates container names, networks and `${project}_canonical_*`
volumes. Application ports are loopback-only, 3180–3182 (Data 3183). MongoDB and
Qdrant stay internal. Browsers reach Core, Benchmark and RAG through one address:
Benchmark answers under `/benchmark` and RAG under `/rag`, each dropping its own
prefix, so a gateway routes by path without rewriting. Both render Core's shared
layout, whose assets keep their root paths and are served by Core at that address.

Distribution uses optional profiles and capabilities from this one repository.
Concrete host settings, credentials, personal data and backups are external
runtime material. No other repository holds product or operations code; an
instance may keep a private instance repository for its own configuration,
runbooks and assets ([ADR 0001](adr/0001-one-repository.md)).

## Ownership

Core's [living-source directory](LIVING_SOURCES.md) binds source reads to the
server-selected audience and reuses existing producer records, not another memory
store. Personal and family turns share its directory and weather context; private
mail and finance sources remain owner-only. Bounded reads expose freshness,
coverage and explicit continuation independently of producer update schedules.


Native operational jobs use one server supervisor for recurrence and effect
receipts. Core provides bounded status and controls through its existing SSH
bridge. The Automations catalogue combines supervisor observations and declarations
with the Core backup schedule. The orbit view projects enabled jobs from this
catalogue. The Calendar view reuses Cluster Schedule and its resource projections.
Calendar recurrence is a read-only projection of its native owner. Local collectors and
verified off-host transfers execute beside their data. A lost launch/result
retains its identity and blocks replacement. See [operational jobs](OPERATIONS_JOBS.md).

Core's heavy-work queue owns one-off operator/coding requests and their planned
host/device windows separately from task commitments. Cluster Schedule projects
them beside recurring work. Named operator executors preserve native Benchmark,
Profiler and image admission/restoration ownership. The observer reconciles
receipts and dispatches only images already accepted by the image service in a
bounded window. Nestor proposes/reads work through its consumer contract;
LeadX queues Benchmark work behind its existing approval. Core alerts retain
outcomes until acknowledgment; task completion remains separate. Custom coding
checks use explicit operator attestations, never commands stored in a request.
See [heavy work](HEAVY_WORK_QUEUE.md).

Core's `conversationWorks` capability owns durable personal request intake,
work revisions, native attempt/session identity, verified task-read references,
results and ordered delivery events. Household composes its guardian and isolated
native Main sessions for complete personal work, with host-bound refresh of the
shared Core conversation. Accepted legacy reads retain their restricted worker
or native Main owner; OpenClaw owns their native loops. A dispatch fence
precedes the outbound worker request, and uncertain attempts require exact native
reconciliation. Work payloads use the existing transcript owner's storage and
erasure barrier. Browser presentation ownership prevents automatic duplicate
speech and does not grant business execution. See
[the conversation work contract](NESTOR_CONVERSATION_WORK.md).

Surfaces (Nestor, Household, the model workbench) compose personas, domain
policies and reusable Core capabilities. Core owns canonical conversation,
inference/routing, memory/RAG access, tools/tasks, files/images, events/jobs and
observable execution. OpenClaw, Telegram and other external harnesses use those
capabilities and can be replaced without moving canonical data or business rules.

The [shared agent capability contract](SHARED_AGENT_CAPABILITIES.md) defines
development and runtime ownership for these consumers, including the portable
agentx skill and qualification of existing API/MCP connections.

Personal Nestor can also select the optional Hermes native runtime while keeping
the same local voice and avatar surface. Core retains its session dispatch fence,
visible transcript and terminal receipts; Hermes retains its native execution
session. Family can select its own Hermes API and turn-bound local provider.
Core keeps the family context, grants, guardian and tool execution. See
[Hermes conversation](HERMES_CONVERSATION.md#dedicated-local-family-profile).

A capability (ledger, mail triage rules, tasks) lives in Core. An agent is an
isolation boundary in the harness: its own tools and permissions, memory,
session history, channels and scheduled jobs. A team member such as the
Secretary (`secretary`, Gmail) or the accountant (`comptable`, finance) is an
agent because one of those differs from the personal assistant's. A
personality is presentation only (name, tone, voice) laid over an agent;
several personalities can share one agent and none widens its permissions. A
personality may declare the agent it belongs to (`agentId` in the Household
catalog), which gives Super Dad its team cards and a member's voice. A
scheduled job runs on the agent that owns its capability, in isolated sessions.

In native personal voice mode, asking Nestor to consult a specialist stays with
Main and uses its installed delegation tools. Addressing that specialist directly
still selects its own speaker. Complete Main uses its native output budget;
the legacy background read profile retains its separate 4096-token bound.

Chat and consumer routing are not yet fully converged on one path. Family and
child memory and tools stay scoped even where the mechanism is shared.

Nerve Center's principal model choice reuses HostPreference's first resident
and moves every RouterTaskConfig route that host serves with the principal
model. The operator names the model of each option (Standard, Abliterated) in
the same card, from the models installed on the principal host; Core stores
them in `principal_model_choices` and ships no model name. On a fresh install
both options are unset and the switch stays off until one is named. An install
that ran before keeps what it ran: the first read stores its Standard env value
once, and a pin the switch had moved off Standard as Abliterated; that env is
not read for these choices afterwards. Household's Open lane runs
the stored Abliterated model. Both alternatives retain the same pin context; other residents keep
their contracts, and a route on that host naming an unpinned model blocks the
switch until it is aligned (the Nerve Center lists it). Consumers explicitly
selecting `agentx-primary` follow `daily_operator` through the existing Core
bridges while that route serves its host's pin. Concrete model selections
remain explicit. Studio
has request-scoped admission; Coding Team freezes the native capacity model
for each attempt. See [Studio setup](DSH_RESUMPTION.md).

The Coding Team uses a Core-owned executor registry rather than treating its
harness as the scheduler. Executors may use DSH, Hermes or OpenCode behind the same
host-control protocol; request receipts bind every follow-up to the original
executor. For an approved autonomous task, Core persists a dependency-aware
code-step DAG, fans independent non-overlapping steps out to other executors,
and leaves the root executor responsible for deterministic bundle adoption,
final verification and one pull request. See
[multi-host and multi-harness architecture](CODING_TEAM_ARCHITECTURE.md).

On a host with a pin, the pin owns what Ollama loads there
(`core/src/services/hostPinGuard.js`). Ollama reloads a runner for another
model or other load options, so Core refuses with 409 `HOST_PIN_MISMATCH` a
request naming an unpinned model, or a `num_ctx`, `num_gpu`, `num_batch`,
`num_thread`, `use_mmap` or `main_gpu` that differs from the pin; a request
omitting them inherits the pin's values and keep-alive. A Benchmark or Profiler
claim (a host claim, or a Core-minted workload admission on a host it reserves)
and a session hold on its model keep their exact options. A workload admission
on a host it only shares does not: there the pin stays the owner. The
Standard/Abliterated switch is refused while any workload holds the principal
host. The chat UI shows the pinned context instead
of refusing an ordinary turn. Classification, `POST /api/models/ollama/start`
and the conversation fallback (which leaves the principal's load options
behind) follow the same rule. Core sends no `/api/create`.

Task routing sends each task type to its configured model and host. Light
tasks (quick reactions, short Nestor answers, RAG helpers, the janitor) may
carry an instance-configured fallback ladder: when the primary is unavailable
before dispatch, the first rung that passes the same claim, admission and
quarantine checks answers, and the reply is marked degraded. Every other task
is strict and never changes model
([configuration](OPERATIONS.md#light-task-fallback-ladder)).

### Fallback matrix

Five mechanisms may retry or substitute a model call. None escalates to cloud.
Cloud execution requires an explicitly configured and selected consumer lane.

| Mechanism | Applies to | Trigger | Requested vs used | Replay of an executed request | Control |
| --- | --- | --- | --- | --- | --- |
| [Local conversation continuity](OPERATIONS.md#local-conversation-continuity) | Interactive text and voice, independent of the engine | Proven refusal before dispatch or a separate follow-up during verified native work | Principal, bounded resident backup or automatic notice without inference | Never moves an in-flight turn or repeats an action | Core policy and explicit surface, request or client opt-in |
| Transport retry (`core/src/services/routing/inferenceRetry.js`) | Trusted-runtime inference (`runtimeServices.inference.execute`) for OpenClaw pipeline turns. Household turns, OpenClaw conversations and opted-in scheduled calls only wait for a reserved host to yield. | Failure marked `retryable` and `safeToRetry` for a workload reservation, transient admission conflict, request not sent or provider 429/503. Up to 6 attempts within 120 s, exponential backoff. | Same model and host. Attempts and causes reported as `retry` progress. | No. An unknown outcome is not retryable, and a returned stream is never re-entered. | Caller option `retry.enabled`. Interactive wait at most 60 s. Scheduled `agentx-primary` calls with `x-agentx-workload-yield: wait` wait up to 45 s. |
| Task fallback ladder (`core/src/services/routing/taskFallbackLadder.js`) | Seven light tasks with a configured ladder; strict tasks never degrade. | Before dispatch: primary unconfigured, down, claimed, held, blocked, quarantined, busy or VRAM-spilled. After dispatch: one move to the next rung on a refusal proven before output. | `fallbackFrom` / `fallbackTo` marker, `X-AgentX-Degraded*` headers, `routing.degraded` on chat. | No. Only pre-dispatch refusal codes or `ollamaRequestNotSent` move the request (`refusedBeforeDispatch`). | `AGENTX_TASK_FALLBACKS_JSON`, `AGENTX_TASK_FALLBACK_WAIT_MS`. |
| Degraded fallback (`core/src/services/routing/degradedFallback.js`) | `/api/inference/generate` and Core inference for `quick_chat`, `buddy_reaction`, `nestor_answer_light`, or a route-managed request with `allowCrossModelFallback`. | Connection failure, pre-response timeout, HTTP 502/503/504, verified missing model. Same model on another approved host, or an operator-pinned qualified model. | `agentx_degraded` (`requested`, `primary`, `actual`, `modelChanged`) and `X-AgentX-Degraded-Primary-Model` / `-Actual-Model`. | Possibly: a non-streamed request that timed out or lost its connection may have run on the first host. Nothing reached the client: streaming requests are never retried, and only one retry happens. | `DEGRADED_FALLBACK=true`. |
| OpenClaw conversation opt-in (`core/integrations/runtime-bridges/openclaw/conversation-fallback.js`) | OpenClaw turns carrying `x-agentx-busy-reply: conversation` on a routed model; cron turns and pipelines never. | Primary busy, down, quarantined or spilled before dispatch (a claim first gets a yield wait), or a refusal before output. Uses the borrowed task's ladder, without tools or thinking. | `X-AgentX-Degraded-Primary-Model` / `-Actual-Model` / `-Primary-Host` / `-Actual-Host` and a one-line notice at the start of the reply. | No. Only `refusedBeforeOutput` errors move the turn, once. | `OPENCLAW_CONVERSATION_FALLBACK_TASK`; on `agentx-primary`, a `daily_operator` ladder (held or unavailable principal only, pinned rungs). |

### Tasks

[Work lifecycle](WORK_LIFECYCLE.md) defines routing between personal/family
tasks, Pipeline, GitHub and resource planning, their fact ownership and the
shared read-only heavy-work presentation. Shared storage does not merge domain
permissions or completion rules.

Core owns task persistence (`PipelineTask`, atomic `Counter`). Trusted server
consumers receive bounded operations, never models or an ID allocator:

- `runtimeServices.tasks.personal`: create, list, update, complete. Family and
  engineering rows cannot be changed through it.
- `runtimeServices.tasks.family`: launch, check-in, approval, recurrence, cancel,
  reopen. `HouseholdProfile` owns the `household_profiles` collection; the
  household domain keeps its age bands, routines, calendar projections and
  parent-approval rules. Family fields are optional in `PipelineTask`, so other
  task lanes keep their shape.

A family routine repeats `once`, `daily`, `weekly` or every N household days
(`interval`, `intervalDays` 2–90). Daily and weekly repeats step from the due
day; an interval repeat is counted from the approval day, so a late check-in
starts a fresh interval instead of stacking repeats. An optional
`winterIntervalDays` replaces the interval when the approval day falls in the
household winter season (`FAMILY_WINTER_SEASON`, `MM-DD/MM-DD`, default
November 1 to March 31). Changing the frequency away from `interval` clears
both interval fields.

`runtimeServices.household.plants` owns household plant cards
(`household_plants`, with display photos of 2 MB or less in
`household_plant_photos`). The domain rules live in
`src/domains/household/plants.js`:

- A card is a `draft`, `published` or `retired`. Every edit is bound to the
  revision the parent saw.
- A card holds a nickname and room, the chosen species with up to three
  candidates, a care sheet whose entries carry their sources, toxicity for
  children, cats and dogs, a fun fact, up to eight care actions and up to four
  JPEG or PNG photos. A care action follows the family routine rules, with a
  minimum age band.
- Publishing requires a species, a known toxicity level for every subject
  that the parent has confirmed, and at least one care action. A published
  card cannot be edited below that bar; any toxicity edit needs the
  confirmation again. A retired card is frozen.
- `/api/family/plants` reads the child projection by default: published
  cards only, with needs, a do-not-eat flag, the fun fact and photo links,
  never sources, candidates or review state. `view=manage` is the parent
  page's view.
- Photos are served from `/api/family/plants/:id/photos/:photoId`, to the
  child view only once the card is published.
- Model help only proposes, and records its state on the card under
  `assistant`:
  - `POST /:id/identify` (routed task `plant_identify`, vision) stores up to
    three candidates.
  - `POST /:id/care-draft` (routed task `plant_care_draft`) needs the species
    the parent chose. It searches the web at most three times and stores a
    care sheet, toxicity, fun fact and care plan.
  - Sources are only the URLs Core searched; any URL the model writes is
    dropped. The draft's toxicity is never confirmed.
  - Care actions that involve tools, fertilizer, pesticides or repotting, or
    any action on a plant toxic to children, are never for the youngest age
    band.
  - Nothing changes the card's fields or revision until the parent applies
    the proposal. Nestor's `draft_plant_card` tool starts a draft from the
    latest image in the personal conversation (last 30 minutes) and starts
    identification.
- A published card keeps its Kids Room chores in step
  (`householdPlantChores.js`): one family chore per care action assigned to a
  child (`subjectRef: plant:<id>`, `source: household-plant`, `sourceKey:
  plant:<id>:<action key>`), first due on the publishing day. Editing the plan
  updates, adds or cancels open chores; unassigning an action or retiring the
  plant cancels them, and assigning it again brings back the same chore. A
  chore a child has checked in is left unchanged. Each save reports what
  changed, and a sync failure never undoes the card. The card's mood comes
  from its open chores: `thirsty` when a watering chore is due, `needs_care`
  when another one is, `waiting` while a check-in waits for a parent, `happy`
  otherwise. Chores Nestor proposes about a plant keep their `subjectRef`.
- The Kids Room board (`/kids`, `kids-board.js`) shows one card per child,
  two across: the child's open chores as large checkboxes that use the
  ordinary check-in, today's numbers, at most two ideas and a French joke from
  `kids-jokes.js` chosen by chore subject or age band. A card names the
  plants waiting on that child and links to Ma jungle with the child
  selected. The page has no child picker; its five ways of helping are the
  `kidx_nestor` pack modes, offered as a line of small tools above the board:
  a tool, or a spoken turn, opens the pop-up where Nestor answers, and a
  pop-up opened by voice closes by itself. The page reads in French; the
  names of the modes and a few short labels stay in English, as reading
  practice.
- A chore is checked in by voice in two places. On the Kids Room board the
  page sends the child's own words beside each Nestor turn (`kidsRoom.said`);
  in the Famille conversation (`/panel`) the spoken text itself is read.
  Before any model runs, Core (`chore-check-in.js`,
  `domains/household/choreCheckIn.js`) looks for plain words of completion
  and compares them with the open chores: a spoken name keeps that child's
  chores, the chore sharing the most title words wins, and a title said in
  full beats a title said in part. One match goes through the ordinary
  check-in, so the chore waits for the parent as if the box had been touched;
  the reply is a fixed sentence written from that receipt
  (`family_chore_check_in`, authority `core.family-chores`) and the Kids
  Room board refreshes. A tie asks which child or which chore; the candidates
  stay on that turn's receipt and the next answer must settle on one of them.
  A question, a negation, an intention or words that match no chore stay
  with the conversation, whose model cannot check anything in. The parent's
  household-context preference for Famille turns the voice check-in off.
- Ma jungle (`/kids/plants`, `plants-kids.js`, open to pinned family devices)
  shows the published plants, or offers to propose one before the first is
  published. The gallery puts the plants waiting on the selected child
  first, with each plant's mood. A plant card shows its
  needs, a do-not-eat warning when it applies, its fun fact and one large
  button bound to the child's due chore, which uses the ordinary check-in.
  "Nestor me présente…" speaks an introduction in the plant's own voice,
  built only from the published card; "Ask Nestor" opens the Kids Room
  helper with the question ready. Family Nestor turns receive a bounded
  summary of the published cards (needs, toxicity, mood) as their only source
  about the plants, next to the chore summary.
- With `family_plant_show` granted, a Famille turn on the AgentX engine can show
  one plant card (`family-plant-tool.js`). The model names the plant in words.
  Core picks it among the published cards: exact nickname, then a nickname in
  the words, then a species or its first word. Several matches return
  `ambiguous` and nothing is shown. The `family-plant` image block carries
  only a Core plant photo or illustration address, which the display board
  accepts in Famille only. The receipt records the plant shown. On the
  OpenClaw engine, the agent calls the `get_plant` MCP tool with the same
  selection. The harness records a verified receipt with the plant id, and
  Core shows the card only from a verified `get_plant` receipt of the same run
  (`turn-receipts.js`), re-read from the published card.
- A card without a photo can carry a child-friendly illustration
  (`householdPlantIllustration.js`). The parent asks for it on the Plants page.
  Local images draw it through the heavy-work queue with the family prefix,
  from the species alone (never the nickname). The card keeps the receipt
  (operation, idempotency key, sha256) and the archive keeps the bytes, which
  are checked against the receipt when served from
  `/api/family/plants/:id/illustration`. Ma jungle shows it, marked as a
  drawing, only while the card has no photo. Without local images the action
  is not offered.
- `POST /api/family/plants/:id/export-vault` files a published card in the
  vault inbox as a `Plante` note (`src/domains/household/plantNote.js`): the
  template's typed properties, its sections and its sources, marked
  `source: agentx-plant`. The vault inbox adds these properties only for Core
  callers, never from agent input. The export never changes the card.
- The parent page `/dad/family/plants` (`plants-parent.js`, rendering in
  `plant-view.js`) lists drafts first. Adding a plant takes a photo, reduces
  it in the browser and starts identification. Each card is then completed
  in three steps: choose the species, apply or edit the care card (toxicity
  confirmation, care actions assignable only to children old enough), then
  publish with a preview of what the children will see.
  [Folder import](PLANT_IMPORT.md) creates grouped drafts from bounded read-only
  photos, claims original hashes atomically and serializes identification through
  the Core heavy-work queue.
- A child proposes a plant from Ma jungle (`plant-proposal-kids.js`,
  `/api/family/plant-proposals`, rules in
  `src/domains/household/plantProposals.js`). The child sends one photo of
  2 MB or less, reduced in the browser, and may pick a room from a fixed list;
  no other text is accepted. Core keeps it as a draft card with
  `proposal.proposedBy` set to the child's profile. A partial unique index
  keeps one waiting proposal per child, and a refused or racing proposal leaves
  no card or photo behind. The child reads only their own proposal and photo:
  waiting, opened, in Ma jungle, or declined with the parent's reply. The child
  acknowledges an answer before it disappears.
  - The parent list shows proposals first, "Proposée par <child>". Opening one
    (`POST /:id/proposal/open`) is recorded once and starts identification;
    before that, identification refuses with `PLANT_PROPOSAL_UNOPENED`.
  - The parent completes and publishes the card through the ordinary flow,
    which answers the proposal as accepted. `POST /:id/decline`, or discarding
    the draft, retires it and stores a short reply for the child (default
    "Papa a vu ta plante. Merci !"). Both answers are revision-bound, so only
    one wins.
  - Like the other `/api/family` actions, the parent routes stay reachable
    from a pinned family tablet (owner decision,
    [#865](https://github.com/WindriderQc/AgentX/issues/865)); the child page
    offers none of them.

Google Calendar owns personal events, recurring series and standard reminders.
Core's shared `personal_calendar` tool uses one native credential-host transport;
personal runtimes select it through their existing MCP grants. Calendar creates
retain a stable Google event ID for recovery, with no mirror store or parallel
scheduler. Core owns actions to check off and their occurrence-fenced repeating
completion. See [personal calendar](PERSONAL_CALENDAR.md).

Personal-task deadlines follow one contract on every write path (the
Household `POST /api/secretary/tasks` and `POST /api/secretary/tasks/update`
routes and the Secretary MCP `add_personal_task` / `update_personal_task`
tools, which share `personalTaskService.parseDueAt`). `dueAt` accepts a date
(`YYYY-MM-DD`) or a full ISO datetime:

- A date names the household calendar day in the configured household time
  zone (`PLANNING_TIME_ZONE`, default `America/Toronto`) and is stored as the
  end of that day — 23:59:59.999 local (`endOfHouseholdDay` in the household
  domain). It is never midnight of the UTC day: for a household west of UTC
  that instant is still the previous local evening, so a task due
  "Sunday, October 4" would otherwise be due Saturday.
- A full ISO datetime, with an explicit offset or `Z`, keeps its exact
  instant unchanged. The lane and overdue projections read that instant as
  stored.
- Date strings are validated as real calendar days before conversion;
  unparseable values are rejected, not silently stored.

`relevantUntil` stays distinct: it dates the activity the task serves and
requests source review when it has passed; it never proves completion,
cancellation or that no follow-up remains. It is never a deadline and
keeps its stored instant. Day lanes (due today, overdue, briefing) remain
computed in the same household zone as the stored deadline (#292).

Coding-worker selection (`/tasks/next`), the exact worker read
(`/tasks/:id/worker`) and the atomic claim share one scope
(`core/src/helpers/workerTaskScope.js`): the `personal`, `family`, `household`
and `secretary` services and the `idea-drop` and `household-*` sources never
enter the coding lane, including after a requeue clears their assignee. Query
parameters do not widen that scope. Human management of private tasks continues
through the task list, detail and editing routes.

Internal task ownership is distinct from human identity. Human APIs use the
private LAN without an account or code. Check-in and explicit household review
remain separate operations; receipts cannot attest that a parent acted.

Personal mail extractions use `PipelineTask.personalReview`, separate from the
shared execution status. Legacy mail imports and misplaced platform/assistant
work project as pending proposals without rewriting their records. Only accepted
actions enter personal focus and briefings. Human review checks the displayed
revision, records the original wording, and explicitly chooses the deadline;
dismissal retains the source and can be reversed. The human action editor also
checks the displayed revision, retains original wording in feedback, and leaves
source notes untouched. Its read projection includes the deadline's household
calendar date so the editor preserves an unchanged exact datetime. The MCP tools
cannot accept a proposal or call this editor. Desk counts use the complete
snapshot before paging display lists.

Secretary evidence pages retain their raw content and stable page identities.
`sourceContext` describes authored, quoted and attachment spans in original-body
Unicode code-point offsets, computed before the 4,000-character windows. Quoted
headers remain unverified source text; unknown authorship is explicit, and
container headers never stand in for quoted authors. This is a conservative
reading aid, not a semantic currentness or duplicate-resolution authority.
Historical receipts are not invalidated or replayed when metadata is added.

Personal dossier review reconciles an existing accepted task through Core
(`personalTaskDossierService`). A saved read gathers fresh selected Gmail
threads, selected calendar windows, open personal tasks and existing verified
attachment extractions. Missing, partial, draft and quoted evidence stays
explicit. The shared `personal_task_dossier` tool reads and proposes; it cannot
apply decisions. My day shows attributed proposals with dated source excerpts.
Its human decision rechecks native source versions and the task revision, then
commits the update and decision receipt together on the same task. Retries read
that receipt. Appointment confirmation and remaining preparation stay separate.
The morning briefing presents a pending replacement for review instead of
repeating the superseded wording as an urgent commitment. Extraction signals
from catch-up link by exact source thread; they request review without creating
another task or treating a page's status as the task's current state. See
[dossier review](SECRETARY_DOSSIER_REVIEW.md) for scope and transport contracts.

`GET /api/pipeline/tasks/:id/eligibility?automation=true` explains the current
engineering-task admission snapshot with the same dependency, time and automation
predicates used by selection and claim. It grants no permission, acquires no slot
and reveals no private dependency content. The atomic claim remains authoritative.

The exact worker read attaches `planningContext`
(`core/src/services/planningWorkerContextService.js`): the linked Planning
milestones, outcomes and workstreams plus a linked milestone's parent, with a
short "why", success criteria (metric target, target date) and `planning:<id>`
references. Planning stays the authority; the context is computed at read time,
never stored on the task, and bounded (4 items, 2,500 characters). Missing,
archived, non-objective and private links are counted by reference only, and
private task lanes receive none. An item is private when it or any ancestor
(parent or workstream chain, bounded and cycle-safe) has a `private`,
`personal`, `family`, `household`, `secretary`, `finance`, `origin:family` or
`profile:*` tag or a family/household owner; a missing or cyclic ancestor also
counts as private. It is untrusted reference data framed as such in the worker
and planner prompts: instruction-like text in any included field is flagged,
and it never changes the
task scope, tools, budgets, permissions or work mode.

`GET /api/pipeline/attention?scope=engineering|private` pages the open tasks whose
Core next action calls for a human, ordered by rank then `pipelineId`. It reports
an exact total, or a lower bound when its bounded scan does not cover every open
task, and a fingerprint of the full queue so clients signal only real changes.
The two scopes follow `workerTaskScope` and are never merged. The read claims
nothing and consumes neither a slot nor an attempt.
The weekly Planning review reads that same engineering projection for its first
50 delivery actions. It reports the queue's exact total when coverage is
complete, otherwise its lower bound and partial coverage. If the read fails,
the review marks delivery coverage unavailable instead of reusing unscoped
dashboard task rows.

Ideas wait in an inbox before they become work
(`core/src/services/ideaInboxService.js`). Nestor's `add_idea` tool and a
child's explicit idea or reminder in a family conversation each create one
Planning idea in `inbox`, tagged with its origin (`origin:nestor` or
`origin:family`) and kind. Nothing is queued until the parent reviews it on
Dad's Desk ("Idées à trier") or through `/api/planning/ideas/:id/promote`: a
personal task, a pipeline task (`source: planning-idea`, `sourceKey:
idea:<id>`, so a retry reuses it), later, or rejected. Nestor's
`propose_family_chore` tool stages a Kids Room chore the same way (kind
`family_chore`, with the chore as the child would read it and an optional
`subjectRef` such as `plant:<id>`); it creates no chore. The parent chooses the
child, frequency and stars on the card, and the promotion creates one family
chore (`source: planning-idea`, `sourceKey: idea:<id>`, so a retry returns the
same chore). The family agent never creates or proposes chores. A family conversation
also receives a read-only summary of the Kids Room routines; its model cannot
check in, approve or reach personal tasks. A chore said to be finished is
checked in deterministically by Core, on the Kids Room page and in the Famille
conversation (see the Kids Room board above).

### Conversations

Core's owner-scoped exchange store (`services/conversations/`) preserves the
accepted request and ordered response bytes for Playground chat and streaming.
Authenticated server middleware selects the owner; public receipt fields cannot
select another exchange. Recovery checks content hashes and packet counts before
returning complete content. An identical completed retry replays its stored
HTTP response without another inference; an uncertain or interrupted outcome
never authorizes reexecution. A concurrent local retry can wait up to five
seconds for its original delivery to settle.

Canonical conversations store immutable BSON pages and complete binary payloads
behind an atomic reference in `Conversation`. Model reads hydrate the complete
messages; embedded legacy histories move to pages on their next content write.
Message IDs, feedback, attachments and audit evidence retain their contracts.

Optional assistant [answer tables](ANSWER_BLOCKS.md) are declared canonical
message data with a bounded, passive envelope and complete literal-text fallback
in `content`. The existing authorized history route validates them before any
write; Playground restores accessible tables without adding actions or inference
authority. There is no automatic model-output adapter.

A `conversationId` is a continuation handle for the Playground chat endpoints
(`POST /api/chat` and `POST /api/chat/stream`). Core stores every accepted turn
under that id, and on a later call it rehydrates the stored user/assistant turns
into the model context when the caller does not send its own `messages`. An
explicit `messages` array always wins over the stored transcript, so the
Playground browser — which tracks history in memory and resends it — is
unaffected. Rehydration is read-only and owner-scoped: an unknown, archived, or
foreign `conversationId` loads nothing, and the route still refuses such an id
before inference. A connector that posts only the id and the new message still
reaches the earlier turns in the model context, so a stored id stays a real
continuation rather than a storage-only reference.
One durable owner fence spans content writes and canonical publication, including
session counters and conditional review updates in the same root command.
Final writes retain the caller's scope and version predicates; stale saves refuse.
Playground publishers reuse their admitted fence through an owner-bound context.
Search indexes complete current content rather than preview fragments or old
pages, and applies exclusions across the conversation. Full exports hydrate
before writing any output. Missing or corrupt content refuses explicitly.
Publication and erasure share the owner's scope
gate: an erased exchange cannot publish a late first conversation, and a late
browser stopped/failed outcome cannot restore its erased turn identity.

Ordinary admitted Ollama calls preserve complete input with `truncate: false`;
generation and chat also disable context shifting with `shift: false`. The
shared buffered and streaming executors qualify the runtime before admission.
An unavailable or unqualified stable version returns
`INFERENCE_CONTEXT_POLICY_UNAVAILABLE` without dispatch. Benchmark warmup,
scoring and judging use the same context controls as production. Profiler
retains its exact probe payload on a host its live workload reserves exclusively.
Internal session-hold warmups retain their
own runtime preparation contract. Neither caller context values nor benchmarked
Modelfiles are rewritten by this policy.

Runtime admission lets several models run on one host at once. A shared
admission conflicts only with the same model under another residency (context,
runner options or keep-alive), which would make Ollama reload it under a running
call. An exclusive model handoff, an UNKNOWN inference and another endpoint on
the same physical GPU still exclude every other admission on that host.

A workload reserves its hosts, except the ones it holds as shared. Benchmark
holds a separate judge host as shared only when nothing new loads there: the
host has no pin, or its pin is the judge. It then takes no host claim on it:
other callers keep their ordinary shared inference there, beside the judge,
and a household turn does not ask the batch to yield for it. A judge that is
not the pin replaces it: the batch reserves that host and claims it, the judge
warmup unloads the pin, and releasing the claim restores it, so two large
models never load together on a pinned host. The launch pre-flight says which
of the two applies. An exclusive handoff still waits for the batch, and Core
does not share a host that sits on the same GPU as one the workload reserves.

Instances may set `AGENTX_BENCHMARK_PROTECTED_HOSTS` to a comma-separated
list of Ollama HTTP(S) origins, including ports, in Core and Benchmark. The
empty default preserves normal scheduling. New benchmark batches cannot
reserve a listed endpoint or an exclusive endpoint on the same configured
physical resource. A separate judge can still share the protected endpoint
when Core confirms its exact pinned model and context. An unspecified
context inherits the pin. Missing pin evidence or malformed configuration
blocks admission. Benchmark checks this before launch and resume, and Core
enforces it after computing the effective sharing set. Existing admissions
remain recoverable and release through their original owners. This setting
does not stop a running batch or change a pin.

The default `AGENTX_BENCHMARK_PROTECTED_MODE=pinned-judge` allows this
sharing. For devices that also run real-time services such as speech,
set `AGENTX_BENCHMARK_PROTECTED_MODE=reserved` in both services. New
batches and grading replays must select other endpoints even when the
judge matches the pin. Core includes shared endpoints in the physical
resource check and applies this policy to separate judge workloads too.
This keeps a gap between spoken questions from admitting a long generation.

Content writes and erasure share a durable Mongo owner fence, including across
Core workers. Erasure closes admission before waiting for an existing writer,
then deletes the owner's pages, payload chunks and exchange packets. It leaves
only the identity and erasure tombstones needed to reject a replay. A dead writer
or unknown Mongo mutation outcome retains its exact fence: elapsed time does
not prove that a database command stopped, so no TTL steals this ownership.
These primitives work with standalone Mongo and require no transactions.

Surface sessions and turns use Core's `Conversation` collection through
`surfaceConversationService`. Session settings are embedded in the conversation;
text lives in its normal messages, and the turn's tool, safety, voice and scene
evidence is attached to the assistant message. Transcript, evidence, turn count
and application opening are written in one atomic document update, so native
delivery retries cannot append the same event twice. A scene receipt updates the
original assistant message.

Each Household turn captures `speaker {agentId, personaId, personaVersion, name}`,
`performedBy [{agentId, runId}]` and the requested synthesis `voice {provider,
voice}`. Speaker identifies the personality presenting the reply; performedBy
retains native execution and delivery run identities from continuity evidence,
including `deliveredBy` for a requester-settle or background completion. A
consulted agent name alone does not establish its run. Without native execution
evidence, the turn records its session agent with a null run ID. Completed,
deterministic and interrupted turns use the same Household write boundary before
Core persists them. Public audits expose this captured attribution; the `done`
payload exposes speaker both as `data.speaker` and `data.reply.speaker`.
The recorded voice describes the server's requested synthesis, not a playback
receipt. Earlier audits retain their captured identity and voice when session
presentation or instance settings change.

Core's `runtimeServices.conversationRecaps` binds an exact owner/prompt or
surface/pack/scope in server code. The `agentx.conversation-recap/v1` contract
reads the latest confirmed point, prepares an optional local-inference draft and
saves the person's summary, takeaway and next step in `Conversation.sessionRecap`.
Drafts include actual whole-message coverage and write nothing. Saved edits
require the previous recap revision and canonical transcript fingerprint; the
atomic root version refuses concurrent turns or editors. Canonical transcript
references support metadata-only continuity reads. Existing exports and erasure
include the embedded point. Personal Nestor uses its routes and browser
editor, clear private drafts on locking/navigation, and carry confirmed points
as reference context. Family conversations do not receive personal points.

Core's `runtimeServices.conversationPreferences.forOwner` binds an exact server-selected
owner and surface. The `agentx.conversation-preferences/v1` contract reads an
applicable catalog and environment defaults without writing. Explicit overrides
live in `ConversationPreferences`; a unique owner/surface index and revision compare
refuse concurrent editors. Playground, personal Nestor and Famille are
independent. A shared browser editor applies presets only after confirmation.
Surfaces use the selected optional context, inference and background-work switches;
saved content remains available for manual reading and export. Settings changes
invalidate obsolete background results.
Famille preferences are editable from the family settings in the personal interface. Access,
transcript integrity and deterministic safety checks remain mandatory. Native
OpenClaw memory, history and tools retain their own configuration authority.

Surface records use a distinct internal user namespace and are not exposed by
the default Playground history API.

Personal Nestor's background review and isolated native work receive the full
canonical conversation, independently of the guardian's history policy and
selected personal memory. Core's trusted `readTurns` reads one scoped, verified
transcript in canonical order without the list API's pagination cap. Complete
context includes original requests, replies, displayed content, attachment
references and recorded tool evidence. Core joins published background answers
and their retained evidence to the source turns; separate presentation receipts
distinguish available, displayed and spoken content. The existing work-context budget refuses
oversized input explicitly instead of selecting a recent tail or shortening
messages. The guardian consumes the latest completed advice/results with their
source-turn identities while new work proceeds. Model selection changes the
execution route, not these role or context contracts.

AgentX, AgentX-Home and other consumers share three conversation destinations:
a Core-routed model, an explicit host/model pair, or a native external agent
profile. Playground is the reference consumer. Each surface decides which
destinations its caller may use and which context may leave the surface.
A shared transport owns dispatch, replay and terminal evidence. The native
runtime owns its instructions, tools, history and internal routing. AgentX-Home
supplies private profile configuration. Hardware Profiler and Benchmark
workflows reuse host/model identity and measurements for the capabilities they
support. [Execution sources](EXECUTION_SOURCES.md) defines the selection and
receipt contracts.

The Household conversation executor selects Core inference or the configured
OpenClaw native agent loop per session and never replays an uncertain turn on
the other backend. Core inference reports that agent tools are unavailable;
configured OpenClaw supplies native tool receipts. The backend is fixed when
the conversation is created; an instance may give new Family conversations
their own choice (`HOUSEHOLD_FAMILY_CONVERSATION_BACKEND`). On Core inference a
spoken turn uses the instance's voice router task and a typed turn the pack's.

A Household prompt is laid out for the model server's prompt cache, which
reuses only the longest prefix identical to the previous request:

- the system message (Core inference) or the instructions (native agent) hold
  what is the same for the whole conversation: the pack, memory and mode
  contracts, the personality, the surface contract and the reply-channel
  contract;
- the history follows. On Core inference it is a block window
  (`historyWindow` in `persona-records.js`): it grows to the pack's maximum of
  `historyTurns` messages, then drops a whole block of turns at once. A block
  is half the turn window (`ceil(historyTurns / 4)` turns, at least one), so the
  first history message moves once every block, to a multiple of the block,
  computed from the conversation's recorded turn count. The native agent keeps
  its own session history;
- the final user message carries everything selected for this turn (notes,
  household members, approved knowledge, routines, save receipts, the sound
  note, the reply language, a team member's last exchange, the reviewer's
  advice) in one delimited reference block, then the request.

With `HOUSEHOLD_FAMILY_PROMPT_PRIME=true`, a full Family voice reply on Core
inference sends the model the beginning of its follow-up while it is spoken
(`family-prompt-prime.js`; see OPERATIONS.md), for a model that resumes its
cache only near the end of the previous prompt.

Core inference history is rebuilt from the recorded turns, so it contains what
was said and never an earlier reference block; a native session keeps the
blocks it received as historical reference data. LLMx scene and KidX workshop
prompts are part of the instructions and change with the scene or screen they
describe.

A household turn outranks evaluation work on a shared inference host. When a
Benchmark workload reserves the host, the turn asks that workload to yield,
tells the person at once that Nestor is waiting (on screen, and aloud in a
browser voice turn), and waits up to 60 s. The
workload keeps its admission and yields only at a prompt boundary, through
`POST /api/nerve-center/workload-admissions/:id/yield-point`; Core never
yields it on its behalf. While yielded, the host admits shared inference, the
workload's own inference is refused as `workload_yielded`, and its TTL is
renewed; it resumes once the household has been quiet for 20 s. A turn that
still finds the host reserved gets a plain French answer: the OpenClaw busy
reply for native conversations, otherwise `HOUSEHOLD_NESTOR_BUSY`. A request
from OpenClaw's conversational provider (the one that asks for the busy reply,
used by Telegram) gets the same priority and keeps the host through its agent
loop; its wait stops at 45 s, under the gateway's provider timeout.

An OpenClaw service provider can [wait for the principal](../core/integrations/runtime-bridges/README.md#scheduled-work-on-the-principal-model)
without accepting a busy reply. Its successful calls extend the 20 s grace
only for yielding workloads reserving that host. They leave the household's
idle clock and busy notifications alone. The judge starts its call timeout
after the yield point. Its queue drain subtracts the ongoing pause as well as
completed pauses, including when the drain starts halfway through a pause.

### Voice

See [agents, personalities and voice](AGENTS_AND_VOICE.md) for the selection
boundaries and the evidence required to qualify conversation and speech paths.

Core's `core/public/js/voice` owns browser microphone capture, speech endpoint
detection, echo rejection and cancellable playback. Household composes
its conversation loop with its scoped session and turn adapters.
`core/src/services/voice` owns the VoiX transport, primary/backup selection,
request-scoped synthesis validation, deadlines through body consumption and
stream forwarding. Household uses these capabilities. Engine error events
are rejected before audio headers are committed, and a disconnected caller
cancels its upstream request without starting a backup request.

The Voice workshop (`/voice-lab`) composes that same loop for explicit STT-only
tests, without a business turn adapter, and the same speech ladder for previews.
Its attached diagnostic view observes the existing surface conversation and
replays its bounded RAM excerpt without opening another microphone. Browser
capture settings keep per-surface storage; presentation and personality
voices retain their existing owners. A read-only settings projection exposes no
prompts, lexicon, model paths or shared-config write route. Device acceptance
moves under the workshop while keeping its historical receipt contract.

The shared loop speaks a reply clause by clause while it is generated and
prepares at most one clause ahead of the sound. Timed holding phrases are off
by default: ordinary latency does not announce work or a handoff to Main.
Nestor's conversation page, personal and Family alike, opts in with a neutral
phrase after five seconds.
An adapter can opt in with `holdingDelayMs`; an explicitly requested phrase is
dropped when reply text arrives before it plays. Actual work states and host
admission notices remain separate, evidence-backed events.

A turn is spoken in one language. A French or English preference the person
chose wins; in automatic mode the language recognized in their speech decides,
then their words, then French. The loop hands that language to the surface
adapter with every clause, notice and holding phrase, and adapters do not
re-score a clause.

A clause is spoken when text follows its end, so a reply's last clause waits
for a signal that nothing follows. A surface that streams its reply gives that
signal as soon as the spoken text is complete (`onSayEnd`), ahead of the turn's
closing work; the completed turn remains the fallback.

A voice can fail at two moments. Before its stream starts, the synthesis proxy
refuses it and the surface's ladder (`speech-ladder.js`) steps to its next
voice. After an accepted stream has started, the failure reaches playback: the
loop then asks the surface for that one clause again, naming the speech that
failed, at most once per turn and never after an interruption. The ladder
restarts below the voice that failed and that voice is left for the rest of the
turn; a clause prepared ahead with it is prepared again before it is heard.
Household's ladder is the chosen voice, the personality's voice, its catalog
voice, then the device's own voice.

For a surface that keeps it, the loop measures each voice turn
(`voice-timeline.js`): milliseconds from the moment the end of the person's
speech is decided (after the endpoint's trailing silence) to the transcript,
the turn request, the first reply text, the holding phrase if one played, and
the start of the reply's first clause, with whether the turn was interrupted by
then. Three durations explain those marks: the silence waited before the end
of speech was decided (it comes on top of every mark), the length of the
captured clip, and the recognition time the speech service reports, so the rest
of the transcript delay is upload and transport. This is browser timing, not an
acoustic measurement. The loop sends it
once per turn, when that first clause starts or the turn ends without one; a
surface that answers `pending` receives it once more when the turn's request
has ended. `core/src/services/voice/timeline.js` keeps only the known marks and durations
as bounded whole numbers. Household stores them as `voiceTimings` on the recorded
turn (`POST …/sessions/:sessionId/voice-timings`, by the browser's turn id,
within the session's own space) and the parent journal shows the main delays.

The server side of a Household turn is kept the same way (`serverTimings`,
`turn-phases.js`): how long the turn took to prepare its context and to get
its answer, and for a native agent run when the gateway accepted the request,
the run was created, generation or a tool started, the stream ended and the
final answer was read. With the inference log's model phases, this shows what
the agent path costs outside the model.

Speech recognition is slower on its first request after a pause. When a
conversation starts and whenever someone starts speaking after such a pause,
the loop asks its surface to wake recognition (`POST /api/voix/warm` for
Household), so the model runs once
while the person is still talking. It is best effort, sent at most once per
warm period, to the primary speech service only, and an unreachable or older
speech service is not an error.

A turn ends after one second of silence, so a spoken hesitation does not cut
the sentence. Recognition does not wait for that second: after half a second
of silence the shared voice loop offers what was said so far to a surface that
implements `transcribeEarly`, and uses that text when the same pause ends the
turn. If the person goes on, the request is cancelled and the whole clip is
transcribed as before; a failed or declined early request is never the turn's
failure. Household offers it on its local transcriber only, never on the
browser's own recognizer. The turn-taking rule is unchanged: recognition
overlaps the wait instead of following it.

The shared speech boundary removes code fences, images, links, table markup,
HTML and presentation symbols from spoken text while preserving prose and
emergency phone numbers. The browser and the synthesis proxies use it; stored conversation text stays unchanged. Spoken prompt
guidance is shared, with domain limits composed by each persona.

Spoken conversation has one lane: the page captures the microphone and plays
the reply, and the speech service only transcribes and synthesizes (#478). Its
own microphone loop is not used by Core: there is no native session route,
voice-memory consumer or media vault proxy. Stateless transcription and
synthesis may use the configured backup. Choosing a voice never changes shared
VoiX settings.
The browser buffers audio transiently and stops capture when the session closes
or the page is hidden. Native device capture and playback still require their
own device acceptance.

### Attachments

`conversationAttachmentService` owns attachment bytes and extracted document
text in `ConversationAttachment`; user messages hold immutable references. The
capability binds surface, session, pack and scope before upload, download or
context preparation, and rejects an attachment ID from another conversation.
Ollama receives images only after the exact routed model confirms vision
support. OpenClaw receives native image blocks, with bounded earlier attachment
material rehydrated on later turns. Extracted document text is not indexed as
memory. See [attachment behavior and limits](api/NESTOR_ATTACHMENTS.md).

### Local images

Core's optional image capability owns `ImageOperation`, idempotent action
identities, execution state, GPU admission and verified archive references.
The full-profile `/images` page and private native `local_image` tool compose
that capability. Household composes the same service for simple family drawings
after inference settles, through a bounded display directive. That directive
may name a picture already on screen by its number in Core's list of recent
pictures; Core reads the picture back from where it resolved it (a web result
from a public address without redirects, a mounted photo or media file, a
relayed generated picture or a local creation), converts WebP, GIF or AVIF
to PNG (first frame), fits it to a 1,536-pixel JPEG
and accepts it as the only reference of an edit. Every conversation engine and
both spaces use this path; OpenClaw keeps `local_image` for new images. The
family agent receives no private native tools. Core persists the server-resolved conversation
scope with each operation; Household's read routes verify all scope fields.
Private native Household creates use the same binding. ComfyUI only executes
bounded server-owned graphs; callers cannot submit arbitrary workflows.

The Atelier's optional imageX surface delegates bounded text advice and planning
to Hermes through the private studio socket or a configured legacy relay.
Core inspects explicitly selected references locally through the same pinned
vision capability that supplies descriptions for text-only gateway models. Core stores
sessions, transcript and operational evidence in its canonical Conversation
capability under `image-workshop`; the harness is an execution adapter. The UI
applies a validated proposal explicitly before normal image creation. Core
resolves proposal provenance from the completed canonical turn. Read-only
profile documents and configured routing are disclosed without credentials or
arbitrary filesystem access. No unfinished consultation is replayed at restart.
Core validates an optional versioned lettering policy and Hermes text plan,
preserving user-supplied exact labels. One-pass rendering includes those words;
two-pass rendering requests blank areas and retains exact-text constraints in
canonical metadata rather than renderer instructions. The browser preloads
editable labels onto a verified original, with provisional placement requiring
human review. This typography pass uses Canvas/SVG and no model. The policy is
part of request identity, drafts, details and verified recipe exports.

Browser cards read progress and verified completion without re-submitting a
creation. Resume also reads scoped operations independently of the turn audit,
so an accepted image remains discoverable after a lost reply. `/images` loads
the selected operation's stored brief and seed; using its artifact as an editing
reference is an explicit browser action. These are application surface bounds,
not separate human identities: the deployment uses trusted LAN access and its
shared archive may be visible to the household.

The worker reserves every configured GPU consumer endpoint through the existing
runtime coordinator. An optional private physical-resource map also excludes
Core admissions through other endpoints on the same GPU. Stored resource IDs
and an atomic topology fingerprint retain that fence across processes and
configuration changes. CPU-only endpoints remain distinct. This map does not
control unmanaged speech or other CUDA consumers. The image worker's durable
journal precedes resident unloading and prompt submission. Completion requires
terminal job evidence, archive validation and verified resident restoration. Lost responses and restarts preserve an unknown
outcome instead of submitting another prompt. Archive retry is independent of
GPU execution. Native tools return asynchronously so the caller's agent loop
can release a shared GPU before image preparation. See [local images](LOCAL_IMAGES.md).

### Memory

`memoryReadService.forAudience` binds owner or household access in trusted
server code and reuses the RAG client and Memory Policy V2 labels. The Nestor
consumer, memory adapter, chat context builder, MCP search and Household
approved-corpus reader share it. It is an information filter, not
authentication: server-bound capabilities constrain operations, while human
LAN access does not establish the identity of a person. See [ADR 0002](adr/0002-memory-access.md).

Selected notes live in Core's `MemoryNote` model and scoped `memoryNoteService`.
The Nestor browser editor, voice operations and the OpenClaw `personal_memory`
tool share it; there is no separate note file writer. Pack/space and audience
are bound on the server. Family reads require explicit household/normal labels.
Expired and forgotten notes are excluded, and voice retries cannot resurrect a
forgotten note. Notes are not copied into a second RAG index, so a correction or
forgetting takes effect on the next retrieval. A daily sweep deletes notes that
have been forgotten or expired for longer than `MEMORY_NOTE_RETENTION_DAYS`
(default 30; 0 keeps them).

Native action provenance follows `shared/agentActionProvenance.cjs`. The
OpenClaw adapter derives session origin from host context and configured jobs,
never tool arguments. Native outbound gates inspect that origin, and existing
gateway, mail audit and Nestor receipt projections retain it. Provenance grants
no authority and observes session origin rather than the causal source of an
individual model decision; Core remains the owner of business data.

Dated mail digests do not belong in notes. Core's mail journal
(`MailJournalEntry`, `mailJournalService`) keeps one owner-only entry per thread
or message: when it happened, who, a short summary and a reference to the
private evidence. Recording the same thread and message replaces its entry
unless `preserveExisting` is true and the previous digest is still readable.
A retry within retention can replace an expired digest before Mongo removes
it. Only one conditional delivery wins, even during concurrent retries.
Retention starts at the mail's date
(`MAIL_JOURNAL_RETENTION_DAYS`, default 365, zero disables expiry). Searches
exclude expired digests immediately, even before Mongo removes them.

The owner MCP tool `mail_journal` and OpenClaw's relay through
`/api/consumers/nestor/v1/mail-journal` use the same Core service. To open
a `mail_recall` link with `system: "mail_journal"`, pass its `id` as
`entryId` with `action: "search"`. All filters apply together. A missing
or expired digest returns an empty page. Continue a live search with the
same filters and `pagination.nextOffset` as `offset` until it is null.
Lasting facts from mail belong in notes. There is no household reader.

Sensitive identifiers (NIQ, NAS, REEE, account numbers named as such, and card
numbers that pass the Luhn check) never stay in a note or journal text when
`IDENTIFIER_VAULT_KEY` is set: `identifierVault` encrypts each value once
(AES-256-GCM) in `identifier_vault` and the text keeps `[coffre: label …1234]`.
Only owner notes and journal entries are sealed. Nestor's
`personal_identifier` tool lists labels anywhere the owner talks to him; the
OpenClaw plugin reveals a value only in the owner's Household session, which
stays on the local network. Core's consumer route itself trusts its unmarked
loopback callers, like the note route. The vault protects data at rest: a
revealed value stays in that conversation's history.

## Access and identity

AgentX is a single-household application on a trusted LAN. It has no user
accounts and is not multi-tenant. Several separate mechanisms decide what a
request can reach; none of them replaces another.

| Mechanism | What it decides | What it does not do |
|---|---|---|
| Runtime profile (`demo`/`full`, `shared/agentxRuntimeProfile.js`) | Which surfaces and APIs this installation serves | Authenticate anyone or restrict who reaches a served route |
| [Private LAN gateway](PARENTAL_ACCESS.md) | Which configured network clients can reach the gateway | Distinguish adults from children or verify a browser user |
| Specialized tokens (for example runtime bridges and external consumers) | Whether one integration's own routes accept a caller | Grant anything beyond those routes |
| Memory audiences (`memoryReadService.forAudience`, Memory Policy V2 labels) | Which memory an already-admitted caller's request reads, owner or household | Admit the caller; it is an information filter |
| Browser origin guard (`shared/browserOriginGuard.js`) | CORS for AgentX's own origins; refusal of state-changing requests a browser marks cross-site | Stop non-browser clients, or act as adult access or a firewall |
| User identity (`core/src/helpers/userHelpers.js`) | Uses the identity in response locals when supplied, otherwise `default` | Separate people's conversations, profiles or memory |

The example gateway binds to the configured interface and filters remote IPs.
Keep backend ports on loopback and limit gateway access to trusted devices.
A person using an allowed device can reach personal pages. A request without
browser headers cannot rely on browser-origin checks for isolation.

### Personal conversation backends

**The conversation scope, session engine and inference route are separate choices.**
Core owns the decision to use a limited local reply in
[`conversationContinuity.js`](../core/src/services/routing/conversationContinuity.js).
The [intent checks](../core/src/services/routing/conversationIntent.js) constrain
the current human request. An adapter supplies protocol translation and evidence
for work it actually owns. A new engine can use the shared HTTP contract without
implementing a fallback ladder. It needs a native observer to offer a distinct
follow-up during a running job. The original job and its receipt stay with that
observer. An engine change does not migrate a native session.

The local default follows Core's pinned route through `agentx-primary` or a
surface's configured task. A cloud specialist requires a separate explicit
delegation with its own scope, cost and result tracking. It is never an
automatic response to an unavailable local model. Family has its own backend,
task, child policy and read permissions regardless of the personal default.

`core/surfaces/household/conversation-executor.js` resolves `auto` to
configured OpenClaw or Core. Hermes and OpenCode require explicit configuration
and selection. The family lane has its own resolution. Personal OpenCode takes
the current text and maintains native history. Its turn path refuses attachments
and application events. Check [conversation paths](AGENTS_AND_VOICE.md#conversation-paths)
before moving a conversation between runtimes.

`HOUSEHOLD_OPENCODE_MODELS` supplies the allowed native choices. The first
valid entry is the default, even when offline. An unavailable selection fails
instead of silently choosing a replacement. Verify the native session and
outcome before retrying an interrupted turn.

## Surfaces

Core registers surfaces for the `full` profile only; `demo` keeps the
distributable chat/model/RAG/benchmark experience. Personal capabilities such as
finance (`/api/finance`, `/finance`) and photos (`/api/photos`) are in the demo exclusion list of
`shared/agentxRuntimeProfile.js`, and their daemons start in `full` only.

Core owns the common home (`/`, `/portal`, `/ecosystem`).
`shared/productSpaces.js` defines the browser destination catalogue;
`shared/productNavigation.js` applies profile filtering and configured service
authorities. `core/src/ui/productShell.js` renders the same EJS navigation in
static surfaces. The landing is a navigation surface. Hiding a
destination there cannot restrict direct access to the corresponding API.

- `core/surfaces/household`: Nestor, Family, Reader and
  animal-sound UI. Its HTTP and MCP handlers call Core capabilities and declare
  no session, audit, task or profile models of their own. The panel reads Core's
  basic health and ecosystem through the same in-process producers as the HTTP
  routes, with bounded independent deadlines and the existing fleet projection.
  An explicit `CORE_INTERNAL_URL` retains HTTP; mounts without native readers
  retain HTTP for each missing capability. A native read failure stays partial
  and does not select another Core. Basic health keeps Mongo readiness separate
  from Ollama details and fleet observations. Private briefing and desk reads
  similarly compose the canonical morning report and 24-hour budget producers.
  They retain the existing 60-second projection cache, in-flight coalescing,
  8-second deadlines and stale-on-error disclosure. Failed refreshes retain
  cached evidence with its error, so the existing projections still mark that
  source unavailable. Native cache entries are isolated by mount, domain,
  reader identity and the fixed read arguments; explicit HTTP destinations
  retain their URL-based cache. The morning report retains its digest without
  memory statements, and family-pinned devices cannot reach these private reads.
  The server derives a
  new session's agent from a personality's declared agent binding; a tone-only
  personality overlays the selected agent. A conflicting explicit agent or a
  later personality bound to another agent returns 400 with
  `VOICE_PERSONA_AGENT_MISMATCH`. Presentation never widens tools, memory access
  or permissions. Family keeps agent `family` with personality `nestor` or none,
  including when Nestor's catalog binding names `main`.
  `POST /api/voice-personas/private/sessions/:sessionId/persona` and the matching
  `/api/voice-personas/family/sessions/:sessionId/persona` route accept
  `{personaId, personaVersion?}` through the existing adult gateway access.
  Omitted versions select the latest active personality; inactive exact versions
  return 400 with `VOICE_PERSONA_INACTIVE`, and `personaId: null` clears the
  overlay. A turn in progress returns 409 with `VOICE_TURN_IN_PROGRESS`.
  Switches and turns share synchronous admission in the Core writer, so a turn
  cannot start during resolution or snapshot replacement. The write updates
  only the personality snapshot; later turns apply and record that snapshot.
  `HOUSEHOLD_PERSONA_VOICES` applies when the snapshot is selected and is resolved
  again for each server reply; a personality voice saved in the workshop takes precedence over
  that map. Changing or removing an instance override affects
  later speech; the frozen catalog voice supplies the default, and explicit
  session voice choices take precedence.
  Its Super Dad and
  Famille conversations dock Nestor's GraphysX voxel face (`avatar-dock.js`),
  driven by observable conversation state: phase, microphone and speech
  level, token rate, tool calls and a busy inference host. In Famille, an explicit
  camera button in conversation Settings → Regard caméra optionally directs the
  existing pointer gaze toward local movement (`avatar-motion.js`). Capture
  requests no audio, at most 320 × 240 and 5 fps;
  analysis uses 80 × 60 luminance differences, with exposure rejection, bounded
  smoothing and a calm return to center. This is movement attention, not human eye
  tracking, identification or emotion recognition. Frames stay transient in browser
  memory: no recording, upload or persistence. Camera setup and Stop live in the
  conversation settings; neither overlays the face or idle photos. Hiding the
  document/face, opening idle photos, leaving the page,
  disconnecting the camera or disposing the dock stops tracks; a late permission
  result is also released. Photos and hidden documents pause capture while keeping
  the explicit session choice. Returning to the visible avatar resumes only after
  a successful earlier capture and a fresh native `camera` permission query reports
  `granted`. A new prompt, denied/unsupported permission, or capture failure clears
  the choice without automatic retries. Stop, navigation and a new visit also clear
  it. Paused status in settings explicitly says the camera is off; returning from
  photos restores access to Settings and Stop.
  Refusal or
  missing media support leaves the normal avatar and voice available. The embed's
  existing non-bubbling window pointer input carries only synthetic screen
  coordinates; it neither moves the system pointer nor triggers clicks, wake or
  microphone activity. Its own rig owns easing and math-scene attention priority.
  The dock opens as
  an interactive scene: the face fills the screen, moves to the top right
  corner while the shown zones take the screen, and a tap on it opens the page
  with its menus and transcript; the fixed sizes remain as choices. A child's counting
  (to 100) or addition (to 20) question gets a look-only 3D picture in the
  page's Images zone: Core recognises it (`math-scene.js`), streams the
  picture, and answers with the exact result itself, without waiting for
  inference; the dock starts the picture on Nestor's first word and GraphysX's
  `<llmx-stage>` draws it. Its applied/rejected receipt is kept once on the
  family turn (`sceneReceipt`), re-derived from the recorded question.
  In the full-screen view of Famille and Super Dad, Nestor's standby screen reacts to household data
  without speaking (`nestor-ambient.js`, rules in `nestor-ambient-choice.js`). One read,
  `GET /api/family/ambient` (`family-ambient.js`), returns the Environment Canada current
  conditions, a computed sun elevation, the next naked-eye ISS pass and the operations
  watch's finding counts with the ecosystem machines they name; never coordinates or
  alert text. Each part is cached briefly and becomes null when its owner fails. The sky
  behind the face follows the weather and the light. The temperature and conditions sit
  beside the date under the clock at all times, hidden when the reading is over three
  hours old; short notes under them rank a critical alert, the ISS and other alerts. The alert note is the owner's:
  Super Dad shows it as a link to the operations watch in Nerve Center, Famille never shows it
  (its silent visit stays). Super Dad also shows small live frames on wide screens
  (`nestor-frames.js`): model activity and GPU power from Nerve Center live activity and the
  heavy-work queue's own summary counts, each linking to its page; a failed or old read says so,
  and nothing is read while the frames are hidden or folded. Three minutes before a pass the
  sky becomes a horizon panorama with the predicted path and the station's real position
  while it passes. An alert naming a known machine opens a silent ecosystem tour to it,
  by day only and once per alert set and machine in six hours. A conversation, typed
  text or Escape removes the notes and moments; idle photos wait while a moment shows.
  After two quiet minutes, at most once per quarter hour, a silent Nestor task
  uses the shared [ArtX capability](ARTX.md) to choose sky, painting, weather or rest.
  Its portable skill guides the routed model; only a completed scene choice enables
  a painting. Core re-derives the browser's current and recent render receipts
  from issued source snapshots and supplies them to Famille's dialogue (Super Dad shows the sky
  without adding it to its turns), with planet
  directions, panorama orientation and screen positions. A selected task is not
  proof of display. Conversation invalidates pending choices while admitted
  inference settles through its native owner. By day, when Nestor chooses a
  picture, colour dabs fly from him onto an easel at his right,
  then the finished picture shows and fades. The snapshot lists only opaque identifiers
  (`family-paintings.js`): the family's own drawings first, then finished Atelier
  renders, all made from words alone (`imageService.listFinished` excludes retouches,
  parents and uploads), never asking for exact text and passing the family word filter.
  `GET /api/family/ambient/paintings/:id` serves a 720-pixel JPEG of a listed picture.
  After sunset the sky is the real one: `core/src/services/sky/nightSky.js` computes,
  without a dependency, where the Moon (with its phase), Venus, Mars, Jupiter, Saturn and
  about sixty bright stars stand above the home observer; the snapshot's `sky` holds
  altitudes and azimuths only. A clear night shows every listed star and five figures;
  dusk or clouds keep the Moon, the planets and the brightest stars; rain, snow and fog
  keep the weather's picture. The south-facing panorama turns when the Moon would sit
  behind Nestor's face, and a note names what is up tonight.
  A conversation reply has a spoken and a shown channel (`reply-channels.js`):
  the model puts screen content in `<show kind="…">` blocks, and Core also
  diverts code, tables, long lists, links, paths and key-like tokens. Only the
  spoken text is streamed as `delta`, stored as `replyText` and sent to browser
  TTS or native VoiX; blocks stream as `show` events to `display-board.js`
  and are kept on the turn as `display`. Personal Nestor selects one common
  content workspace; Family keeps its scoped boards. Analytics supplies a Core
  read of the exact summary response behind the selected period, separately
  from the untrusted browser display observation. Selection/read evidence stays
  on the canonical turn, never in a parallel conversation store. See
  [content presentation](CONTENT_PRESENTATION.md). Secrets are
  private-only, shown masked, and stored redacted. A `say_end` event follows
  the last spoken `delta`, before pictures are resolved and the turn is
  recorded, so the voice page says the reply's last clause without waiting for
  `done`; a consumer that ignores it still gets everything from `done`.
  An image block names a source and search words, never an address;
  `visuals.js` resolves it (SearXNG images, or the Data file index under a
  configured, mounted photo/media root), streams it to the page's Images zone and
  keeps the result on the turn. A picture the OpenClaw agent generated and cited
  as `MEDIA:<path>` becomes an image block relayed from the Nestor plugin's
  read-only gateway media route.
  A page block, private space only, names a catalogue ID and optional bounded
  Pipeline focus (`pipeline status=blocked task=812`). Core composes the shared
  product directory, contextual pages, runtime launchers and an instance's
  configured web services. The reply channels validate IDs; the board resolves
  addresses from the current catalogue for foreground and saved Main results.
  Same-origin product pages admit only self framing in their `view=screen`
  variant. External services retain their own framing and authentication rules,
  with a user-opened link and bounded conversation continuity during the visit.
  Visible same-origin headings are untrusted turn context; external tabs remain
  unreadable. See [the web guide contract](NESTOR_WEB_GUIDE.md).
  After each recorded turn a slower local model reviews the conversation in
  the background (`brain.js`, the router's `master_brain` lane): it proposes
  follow-up questions (the page's "Pistes"), revisions of shown content,
  corrections that the next turn carries as advisory notes beside its request, and
  at most one short remark the browser speaks only at a natural pause, unless
  the person chose quiet. It has no tools, saves nothing, keeps its latest
  review per conversation, and a new turn cancels it. The page reports whether
  the remark was spoken, only shown or withheld for quiet
  (`POST .../sessions/:id/brain/presentation`), and the next turn's advisory
  note says so instead of guessing. A reply that is a fixed safety sentence is
  recorded with `safetyReply`, and the reviewer is told it was chosen by a rule,
  so it never apologises for it.
  Safety rules (`persona-prompt.js`) ignore a negated "danger" ("pas de
  danger"). In Famille the bare word "danger", or "en danger" said of the
  addressee's thing ("ton micro est en danger"), goes to the model with a strict
  safety note and still asks for a parent's attention; a person in danger, the
  other immediate-danger words, self-harm and abuse keep the fixed reply.
  Kids Room and Lecture conversations carry the Nestor personality like
  Famille, and read replies through the same voice ladder
  (`persona-presentation.js`): the reading voice chosen on that browser, then
  Nestor's voice with its instance override, then his catalog voice.
- `core/surfaces/data-toolbox`: UI served by Core, consuming the optional
  Data process over HTTP. It is read-only except for editing a network device's
  record, requesting a network scan, publishing one MQTT message by hand,
  asking the storage collector to scan a configured source, storing the
  owner's duplicate-review decisions, generating or deleting a report in
  Data's own report store, editing IoT owner metadata and explicitly sending
  GPIO or reboot commands. Its IoT cards and graphs consume Data's registry,
  raw live rings and sampled history through Core's relay; Data owns MQTT.
  Collectors are host-native adapters under
  `integrations/data-collectors`; paths, network targets and supervisor
  placement are external configuration.

Core can also load explicitly configured local extension modules; see
[trusted extensions](TRUSTED_EXTENSIONS.md). Runtime bridges and the optional
printer evidence API live in `core/integrations` and are off by default.

## Decisions

Pipeline list/detail and Planning task references use Core's read-only
`agentx.pipeline-next-action/v1` projection. Queue reasons use the claim
predicates; worker freshness uses recorded heartbeats, never `updatedAt`.
Missing or stale heartbeats and expired automation leases request inspection
without proving worker death. Worker feedback, heartbeats or status calls naming a lease that
is no longer the task's active lease are refused (`TASK_LEASE_INACTIVE`). A
terminal feedback write stores a fingerprint of its exact request on the
attempt. An identical retry for that completed lease returns 200 with
`alreadyRecorded: true` and releases only a matching orphan automation slot;
changed requests and older attempts without this fingerprint remain refused.
The projection exposes no dependency content and grants no effect authority.
Task detail also carries `agentx.pipeline-evidence-references/v1`: per-attempt
references built from recorded values only. The one-shot launch request id
reaches the automated claim and is stored as `dispatchRequestId` on the lease
and attempt. Leases appear as one-way `lease-<16 hex>` fingerprints in the
projection and Core logs; the reference is never accepted as mutation authority.
Human task creation, list, detail and editor responses omit raw lease ids from active and
historical attempts. The next-task discovery read does likewise; the scoped
worker read and claim retain the exact id for mutations. Operator status,
feedback, cost-reconciliation and supersession responses also omit raw ids.
Every status change made through Core's pipeline and family/personal task paths
(create, claim, worker verdict, operator status, supersede, task preparation,
family check-in/approval/rollover/cancellation/reopen, personal completion) appends one
`agentx.pipeline-task-transition/v1` event to `transitions[]` in the same
single-document update, guarded on the previous `status` and `transitionSeq`.
The status and its event therefore commit together without a replica set; a
stale writer gets 409 `TASK_TRANSITION_CONFLICT`. An event holds `seq`, `at`,
`from`, `to`, `kind`, `actor` (`declared` as sent, `authenticated` always null
until Core authenticates pipeline callers, `channel` naming the write path),
`attempt`, a bounded `reason` and references (`taskRef`, `attemptRef`,
`leaseRef` fingerprint, `dispatchRequestId`, `supersededByRef`). The store keeps
the last 50 events; summaries read the last 20. `transitionLog.coverage` says
`none`, `partial` or `complete` with a `reason`. New family and personal tasks
use the same event guard and can report complete coverage.
Older documents are not back-filled, and the timeline shows only recorded events.
The event guard is added beside each caller's own filter, never over it.
`GET /api/pipeline/tasks/:id/diagnosis` and the bounded `GET /api/pipeline/diagnosis`
return `agentx.pipeline-task-diagnosis/v1`: a read-only classification of an
active task as `execution_observed`, `planned_wait`, `human_decision`,
`dependency`, `recovery_required` or `unknown`, with the owner of the next step,
the action and the missing evidence. An expired lease is `recovery_required`
and an absent or stale heartbeat is `unknown`; neither is reported as a stopped
worker. Only those two categories carry an escalation key, derived from durable
task state so repeated reads of one episode return the same key. The diagnosis
applies no repair; `observedVersion` pins status, `transitionSeq`, owner,
heartbeat and lease expiry so a future repair can compare-and-set against it.
It does not consult runtime recovery: a task status is not evidence of a GPU
operation's outcome. Private lanes (family, personal, household, secretary,
idea drops) keep their own workflow: they are classified `human_lane` before any
owner or heartbeat rule, and the list scans only the engineering scope.
The existing full-profile alert sweep also scans engineering tasks in bounded
pages. It records one durable Alert per escalation key; an operator acknowledges
or resolves it. The scan never resolves an alert from an absent diagnosis,
because concurrent scans can observe different task states. A unique index
prevents duplicate records even after acknowledgment or resolution. Diagnosis
GETs remain read-only; the alert feed carries no task title, private lane
content or raw automation lease ID.
An operator may pass the complete diagnosis `observedVersion` as `expected` to
`POST /api/pipeline/tasks/:id/status`. Core compares it with the current task
and guards the atomic write on status, transition, owner, heartbeat, attempt
count and exact lease identity/expiry. A mismatch returns 409 without changing
the task; calls without `expected` retain their existing behavior.

Task plans are versioned as `agentx.pipeline-task-plan/v1` revisions in
`planRevisions[]` with a monotonic `planRevision` counter (last 10 kept). Task
preparation records its plan as a revision; other callers use
`POST /api/pipeline/tasks/:id/plan` with `expectedRevision` (409
`PLAN_REVISION_CONFLICT` otherwise). A revision stores mode (`plan` or
`research`), declared author and write path, bounded text and steps, the
automation scope and its fingerprint, the task basis (title, spec, service)
and a revision fingerprint. The API refuses plans over 8,000 characters;
preparation shortens model output and marks it `truncated`. An optional
decision (`POST .../plan/decision`: `approved` or `changes_requested`, signed)
names the exact revision and fingerprint and is stored inside that revision,
so a newer revision starts undecided and never inherits it. Decisions on an
older revision, another fingerprint, a changed scope or a changed task request
get 409. Requesting changes on a queued, unleased task moves it to `blocked`
with its transition event. Plans, their text and their approval grant no
execution authority (`executionAuthority: 'none'`): automation intent and the
explicit one-shot launch stay the only start path, and PR gates and worker
receipt fingerprints are unchanged.
Each automated claim records the current plan revision and fingerprint on its
attempt when a plan exists. The claim compares the revision again in its atomic
task update, so a concurrent plan change prevents a stale attempt and releases
its reserved slot. An attempt without a plan remains valid; the binding does
not approve the plan or change launch authority.

A task keeps the files it produced in `pipeline_task_deliverables`
(`pipelineTaskDeliverableService`), separate from conversation attachments: a
deliverable is keyed by `pipelineId`, optional worker `attempt` and name, never
by a conversation. `POST /api/pipeline/tasks/:id/deliverables` takes
`{name, dataUrl, sha256, by, attempt?, leaseId?}`, applies the same byte checks and 2 MiB
cap as attachments, and stores nothing when the declared SHA-256 differs from
the bytes (422 `DELIVERABLE_HASH_MISMATCH`). Core derives owner (the task) and
scope (`engineering` or `private` lane, from the worker scope rule) from the
task; a worker file must name an existing attempt of a worker-scope task and
present that attempt's active, unexpired lease and assignee. An atomic task
write grants a numbered deposit permit before the file is stored; terminal
feedback that wins first prevents the permit. Deposits without an attempt are
refused for automated tasks because pipeline callers lack a distinct operator
identity. Core stores only the permit number and lease fingerprint in the
deliverable receipt, never the raw lease ID. Manual tasks have no automation
lease and retain the existing declared
`operator_api` upload path; pipeline callers still have no authenticated
operator identity. A retry of the same file is idempotent and a different file under the same name is
409 `DELIVERABLE_CONFLICT`; a task keeps at most 20. Each read returns an
`agentx.pipeline-task-deliverable-receipt/v1` that keeps `storage` (written to
Core's MongoDB), `availability` (`available` after a recomputed digest,
`present_unverified` in listings, `missing`, `corrupt`) and `externalDelivery`
(`none`: Core sends no deliverable to a third party) apart, with
`memory.status: not_indexed`. Download (`.../deliverables/:did/download`)
serves only bytes whose digest matches, as an attachment; an id from another
task is 404. Deliverables live as long as their task; there is no expiry or
deletion path yet.

The local coding worker uses a fresh repository clone on its task branch,
with a shell and test tools inside Bubblewrap. The runner keeps credentials
outside that sandbox, commits completed work and opens a draft pull request.
Interrupted work stays committed locally for continuation. Core admits model
calls; only proven admission refusals wait and retry. Review and normal PR CI
are the acceptance gate. The disabled-by-default
[autonomous correction loop](CODING_AUTONOMY.md) keeps selection, explicit task
scope, cumulative budgets and linked executions in Core. Its runner handles one
leased turn, journals publication before effects and reconciles lost responses
without relaunch. Exact-commit GitHub observations produce bounded corrections
or ready-for-human-review; native model completion and capacity release remain
separate gates. See [the coding worker](../integrations/coding/README.md).

Manual private reports reuse the native worker, Core claim and inference
journals with read-only source and a private per-request output directory.
`PipelineReportRun` freezes the filename, budget and optional parent request and
digest. New journals use `executionVersion: 1` with a partial unique index on
task/claim, leaving legacy journals unchanged. Proven native completion permits
either a candidate for review or an archived partial file with a blocked task.
Deliverable provenance binds the exact request, claim, source and specification;
clients cannot supply that internal provenance through a file upload. Explicit
continuation verifies a prior terminal checkpoint's bytes and unchanged scope
before restoration. Lost stop/publication replies replay the frozen intent under
the same identity. Acceptance binds an independent reviewer's complete-scope
confirmation to the current candidate and its verified digest. Core and native
scripts must be installed together for the continuation and partial-stop
protocol; old receipts retain their existing reconciliation path.

Nerve Center reads `live.gpuHealth` from the existing host-preference endpoint;
HTTP reachability stays separate from pin GPU residency. Benchmark's bounded
`GET /api/profiler/recovery` projects existing HostProfile journals without
coordination credentials or runtime mutations. Host/dashboard browser reads
also replace raw journals with the capability-free recovery projection.
See [operational screens](OPERATOR_UI.md) for user-facing states and actions.

- [ADR 0001: one canonical repository](adr/0001-one-repository.md)
- [ADR 0002: reuse existing memory classification](adr/0002-memory-access.md)
- [ADR 0003: ingested content is data, never authority](adr/0003-ingested-content.md)
