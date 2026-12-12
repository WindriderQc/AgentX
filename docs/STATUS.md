# Status

AgentX is one active repository with optional profiles and capabilities.
Core, Benchmark and RAG run together; Data is optional. Application ports bind
to loopback. Family devices use the LAN HTTPS [private gateway without a human code](PARENTAL_ACCESS.md),
one address where Benchmark answers under `/benchmark` and RAG under `/rag`.
The runtime baseline is Node.js 24 with Express, MongoDB, Qdrant, Ollama and Docker.
Instance configuration, data and deployment receipts remain outside Git.

## Available capabilities

- **Phone media workbench.** DiskX links `/diskx/phone`: resumable Android USB
  import, existing Media receipts, previews, persistent review choices and
  explicitly selected phone cleanup. Clickable media, a modal viewer, comparison
  of up to four takes, page filters and folded descriptions clarify review.
  Exact duplicates, frame suggestions and actual frame selection have separate
  labels; indexed videos play through Core. Core freezes the selection, rechecks
  backup and source bytes, and receives exact native deletion results. Unknown
  dispatches stay fenced rather than replayed. Native cleanup is separately
  enabled; source and simulated browser checks remain distinct from deployment
  and real-device deletion acceptance. Interrupted imports expose the source
  failure alongside verified progress; native transfers respect the WPD
  driver's buffer size without relaxing byte/source verification. See
  [photo import](PHOTO_IMPORT.md). `/diskx/photos` groups completed image
  proposals across imports with global search, quality/review/frame filters,
  collection counts, comparison across pages and explicit review/frame choices.
  Browsing retains the durable photo pause and starts no processing. See
  [photo processing](PHOTO_PROCESSING.md).

  The native receiver can read Data inventory directly without the Core web
  process; bounded retries cover temporary read-only inventory outages.
  Windows headless file transport closes unused input and bounds child
  lifetimes, keeping uncertain effects on the same import identity.
  Optional receipt-driven processing creates deduplicated gallery references,
  links Immich metadata, queues vision proposals and preserves owner corrections.
  Reviewed album membership adds selected imports to the existing photo frame.
  Source/mock/browser checks remain distinct from installation and live indexing.
  See [phone processing](PHOTO_PROCESSING.md).

- **Living sources.** Personal and family conversations share an audience-bound
  source directory and dated weather context. Native reads reuse producer records,
  with explicit freshness, coverage and pagination. Mail and finance remain private;
  shared AgentX reads cover service reachability only. Installation and runtime
  acceptance remain separate. See [living sources](LIVING_SOURCES.md).

- **Nestor ArtX.** Personal and family standby screens supply their current and recent
  render receipts to the dialogue, using Core’s source snapshots and the
  renderer’s panorama geometry. A silent routed Nestor task chooses a scene
  after two quiet minutes, at most once per fifteen minutes. Shared ArtX tools
  and a portable skill distinguish selection, reported visibility and unavailable
  observations. Its fixed panorama shares collision-aware labels and body
  occlusions with Core, draws the computed daytime Sun/Moon, and discloses old
  weather. Workshop's ArtX lab previews the production painter with explicit
  simulated inputs and no model or live display effects. Source/browser checks
  remain separate from physical reception. See [ArtX](ARTX.md) for qualification
  and process-local limits.

- **Coding work in Studio and Nestor.** DSH and OpenCode adapters expose native
  worker conversations with read-only progress and independent human
  continuations, using the retained worker logs and separate repository copies.
  Core's bounded dossier reader supplies complete specifications and feedback
  through Nestor's existing `pipeline_tasks` tool. Task state, execution
  authority, review and deployment retain their native owners. Instance
  installation and human acceptance require separate evidence. OpenCode's native
  tool and test events feed the same sanitized progress; report save passes bind
  evidence to the exact original invocation and Core settlement.

- **Personal agenda.** `/dad/calendar` presents up to 50 primary-calendar events
  in the instance time zone, with explicit partial coverage and a Core read
  reference for Nestor's selected view. Family-pinned devices retain their
  existing access boundary. The shared `personal_calendar` tool creates Google Calendar
  events and actual reminders, once or repeating, through the host's existing
  native Google authorization. Google owns series and popup delivery; stable
  request identities reconcile creation. Edits, moves, cancellation, explicit
  occurrence/series scope, guest changes and self-only RSVP share the same tool.
  Google ETags fence concurrent edits; Core action receipts fence uncertain
  replays. Guest effects require explicit intent and exact recipients.
  Existing Core personal tasks accept
  repeating schedules and advance once on occurrence completion. Runtime grants
  and device notification acceptance remain separate. See
  [personal calendar](PERSONAL_CALENDAR.md).

- **Content presentation.** Household retains an ordered, versioned complete
  written answer on its canonical turn independently of speech. The live page,
  resumed history and parent journal render this source with explicit partial
  status; speech keeps its source revision. Personal Nestor selects pages, Markdown, lists,
  tables, code and images in one content workspace with retained navigation,
  copy, expansion and closure. Analytics' inference overview provides a bounded,
  dated Core read of the same summary response and selected window. Its live
  runtime and GPU sections carry independent short-lived Core references to
  their displayed data, with explicit collector freshness and unavailable reads. Current
  browser selection, display observation and Core data remain distinct; their
  evidence stays on the canonical turn. Shared MCP and an optional owner-only
  OpenClaw adapter expose the reader. A configured owner ecosystem tour refreshes
  every mapped Core host/service state automatically; selection is independent
  of refresh. Its after-render receipt binds the same Core observation for Nestor,
  with explicit stale/unavailable evidence. An owner instance may supply a reviewed private composition with its own nodes, relationships, workflows and dates; Core binds that same composition and canonical selected node for Nestor. Invalid configured composition refuses instead of falling back to history. Family keeps the static tour.
  CPU/browser contracts are separate from
  installed runtime and physical-device acceptance. See
  [content presentation](CONTENT_PRESENTATION.md).

- **Energy observability.** `/energy` is a read-only shared-meter timeline backed
  by Data's existing MQTT IoT history. Instances opt in with
  `ENERGY_IOT_DEVICE_ID`; measured energy stays separate from confidence-labelled
  inference and automation estimates.

- **Automations.** `/automations` is the shared catalogue and calendar for native
  AgentX host jobs, Core backups and OpenClaw cron jobs, including native core
  functions. Identity comes from the owning scheduler; Cluster Schedule mirrors
  are excluded from executable counts. Retired mirrors have a separate archive.
  Each source reports freshness independently; unavailable sources retain bounded
  cached evidence and disable controls. Cadence, pause/resume, explicit execution,
  durable receipts and Windows inventory remain available for host jobs. OpenClaw
  and backup controls continue in their native owning screens. Its Calendar view reuses Cluster Schedule for tasks, hosts, continuous services,
  GPU capacity, measured use, placement and Core's heavy-work queue; there is no
  parallel agenda. Old schedule and host-job URLs redirect to this hub. Agent Ops keeps agent evidence and
  documentation-only obligations. See [operational jobs](OPERATIONS_JOBS.md).

- **Household daily use.** The parent view filters tasks by child, review, date
  and text, shows recorded deadlines for the next seven days, and edits open
  routines against their stored revision. Date-only deadlines use the household
  day. Nestor, its day page and the family shopping page (`/panel/shopping`) share
  the Core shopping list; purchases are checked on parent pages. Local space navigation,
  conversation starters and a character count support desktop and mobile use.
  My day opens on owner actions, with complete search, date filters and a
  revision-checked title/date editor. Separate views group mail findings by
  exchange and retain technical follow-ups and Secretary reading. Human
  acceptance chooses the personal action wording and deadline; dismissed
  proposals keep their sources and can be restored. Focus and spoken briefings
  use accepted actions, with counts taken before display pagination. Secretary
  source pages carry conservative quote-boundary context across continuation
  windows; container headers do not attribute quotations or attachments.
  Existing source text, page identities and reading receipts remain valid.

- **Heavy work.** Core stores one-off requests from operator/coding sessions,
  resource-aware planned windows, dispatch identities and executor receipts.
  The Automations Calendar view edits slots and shows estimated versus actual status. The
  operator CLI explicitly launches existing Benchmark plans and Profiler host
  queues, and tracks custom coding checks through explicit operator receipts.
  Accepted images queue before GPU work and start once within a bounded window.
  Operator and Nestor reads share complete automatic/action-required phase
  counts, responsible next actions and independent reservation counts through
  the [work lifecycle contract](WORK_LIFECYCLE.md).
  Nestor can propose/read/cancel unstarted work and read durable result alerts;
  LeadX queues preparation and approved Benchmark starts through the same entrance.
  Confirmed migration preserves legacy QUEUE.md as an archive. Code tests are
  separate from instance migration and live qualification. See
  [heavy work](HEAVY_WORK_QUEUE.md), tracked in
  [#566](https://github.com/WindriderQc/AgentX/issues/566).

- **Engineering intake.** New generic Pipeline/TODO requests start as proposals.
  The task dossier records acceptance, clarification, deferral or a reason not
  to pursue the need, separately from execution and budgets. Acceptance is bound
  to the reviewed request text; changed content requires review. Existing work
  keeps its native policy without invented history, and native reviewed source
  promotions retain their acceptance. See [work lifecycle](WORK_LIFECYCLE.md).

- **Work relationships.** Pipeline links qualified issue/conversation reports and
  related engineering tasks with scoped reasons and retained history. Exact
  lookup identifies shared work; replay-safe report admission records one
  proposal per stable report/scope identity. Native PR observations remain
  separate from task closure, installation and final acceptance. The owner MCP
  read shares Core's contract. No external status synchronization or public
  export occurs. See [work references](WORK_RELATIONSHIPS.md).

- **Work authority.** Pipeline and owner MCP distinguish declared roles from
  native executors and expose current scope, cumulative native budgets and
  unresolved requests. Revocation blocks new delegated effects while retaining
  original receipts and observation; partial stops retain unconfirmed children.
  Private-LAN access has no authenticated human principal or independent-person
  review guarantee. See [work authority](WORK_AUTHORITY.md).

- **Execution sources.** Playground and the existing inference contract select local
  Ollama or OpenClaw, with distinct model and native agent modes. Provider
  credentials and catalogues belong to OpenClaw. Model receipts attest supplied
  context, no native memory or agent prompt, zero tool executions and one native
  invocation. Benchmark model and agent cohorts remain distinct; historical
  results keep their original provenance. See [execution sources](EXECUTION_SOURCES.md).
- **Nestor page visits.** The personal conversation displays product pages
  and configured instance web services from one validated directory, including
  saved native Main results. Same-origin pages share bounded visible headings;
  external links retain service authentication and a bounded background visit.
  [Behavior and verification](NESTOR_WEB_GUIDE.md). Physical background microphone
  behavior and external service content access require separate qualification.
- **Human access.** Private LAN HTTPS entries open human pages/APIs directly,
  without an account, code or adult cookie. Native credentials and business
  boundaries remain separate. A device pinned to Famille reaches only family
  pages; "Nestor superDad" and the owner's secret phrase, heard by Core's
  speech proxy, open full access on it for a few minutes
  ([family-pinned devices](PARENTAL_ACCESS.md#family-pinned-devices-and-owner-unlock)).
  [Voice ID](VOICE_ID.md) is a design proposal only; this repository change
  does not establish deployment or device acceptance.

- **Surfaces.** The full profile serves Nestor (`/dad`), Household (`/panel`),
  Reader (`/lecture`), animal sounds (`/kids/sounds`) and the
  Data Toolbox (`/data-toolbox`), read-only except editing a network device's
  record, requesting a network scan from the active collector, publishing
  an MQTT message by hand, asking the storage collector for a scan,
  storing the owner's duplicate-review decisions (intent only: no file is deleted),
  generating or deleting a report, editing an IoT device's display name, location
  and notes, and explicitly sending a GPIO or reboot command. The IoT controls also save and
  assign versioned profiles, save daily timers, explicitly publish either to
  compatible firmware and reconcile uncertain publications against fresh
  device reports. Daily execution belongs to the device. Its IoT tab shows
  device cards, raw live graphs and sampled history; Système links directly to it.
  It also shows storage growth and Data's
  activity log. DiskX (`/diskx`) draws the indexed disks and the latest Janitor
  duplicate report in GraphysX's 3D city, presentation only, and Nestor links
  to it with the report's counts. `POST /api/graphysx/propose` turns a sentence
  from the GraphysX AgentX Center into validated world commands from the
  vocabulary GraphysX publishes (`GRAPHYSX_VOCABULARY_URL`); the page holds them
  as a proposal for a human decision and Core applies nothing. `/graphysx` serves
  that Center on Core's origin (the GraphysX build at `GRAPHYSX_CENTER_URL`,
  framed, with its relayed `<graphysx-center>` host module), and Nestor's tool
  `propose_world_change` pushes a composed proposal into the open page as an
  inert card from `Nestor · Core`, reporting whether the page showed it; the
  page reports the person's decision back and `world_proposal_status` reads
  it (accepted at which revision, discarded, stale, rejected). The `demo` profile keeps chat,
  model discovery, RAG and Benchmark. Core owns one common home at `/`,
  `/portal` and `/ecosystem`; full-profile navigation groups Personnel, Famille
  and Atelier, with Système as the secondary menu. Household and Data
  use the same navigation catalogue as Core, Benchmark and RAG. Every served
  page is reachable from navigation or a contextual link; a shared test fails
  when a page has no link or a menu entry has no page.
- **Core ownership.** Conversations, selected notes, tasks, attachments and
  memory reads have one owner each, in Core. Surfaces and native harnesses
  (OpenClaw, VoiX, Data collectors, usage and memory-review tasks) call those
  capabilities. Core also owns user-confirmed conversation points; personal
  Nestor uses their editor and continuation context. Optional local
  drafts disclose coverage and require confirmation; concurrent edits refuse
  rather than overwrite. Exports and erasure cover the saved point. Core also
  persists independent optional-context and performance preferences for
  Playground, personal Nestor and Famille. Their shared editor explains
  resource effects, offers presets and requires an explicit save; Famille
  controls live in the parental space.
- **Screen capture.** Playground captures one screen, window or tab after a
  browser consent click. Personal Nestor can request the same flow through the
  owner `screen_capture` tool: its card leaves a preview in the composer, and
  the person sends it with a message. Core owns the request receipt and scoped
  attachment. Family and ephemeral conversations exclude this flow. Source
  tests and synthetic Chromium checks are separate from installed native-agent
  and real-device acceptance. See [attachments](api/NESTOR_ATTACHMENTS.md).
- **Optional Hermes conversation.** Personal Nestor can use Hermes behind the existing local voice and reactive avatar. Core keeps dispatch identity, transcript and terminal receipts; native cancellation and uncertain results remain fenced. Family and LLMx exclude this backend. See [Hermes conversation](HERMES_CONVERSATION.md).
- **Nestor guardian and brain.** Optional personal voice work commits the human
  request before inference. New native requests reach complete Main first; the
  guardian relays only while another verified Main request is busy. Main keeps its
  installed tools, memory, specialists and approval contracts while the guardian
  stays available. Both share canonical Core context; Main can refresh it while
  working. Ordinary dialogue receives a real guardian response while Main runs;
  its tool work remains exclusively with Main. Adequate replies receive Main
  review without duplicate speech.
  Legacy read mode uses an isolated worker for bounded task reads and review.
  Conservative mailbox and current public-information
  reads receive an immediate saved-request acknowledgment and use isolated native
  Main web research with durable tool admission limits or Main/Secretary consultation
  while the guardian remains available. Core retains results through reconnect, fences
  uncertain dispatches and separates display, playback start and completion.
  Personal review, task workers and native consultations receive the complete
  canonical conversation separately from selected memory, including recorded
  tool evidence. Oversized context refuses rather than dropping older turns.
  Exact pause/resume/cancel controls apply before native admission. Personal task
  capture supports read-only recovery by its original UUID after a lost reply.
  These paths do not require a patched OpenClaw. The separate native-question
  bridge remains unavailable without its advertised conditional-resolution
  capability; native approvals retain their runtime interfaces.
  The feature defaults off; text, Open, specialists and Famille keep their
  existing contracts. See [conversation work](NESTOR_CONVERSATION_WORK.md).
- **Conversation recovery.** Playground retains accepted requests and response
  bytes in Core. Owners can download refused or interrupted exchanges without
  sending the request again. Completed retries replay the saved response;
  unknown outcomes do not start another inference. Conversation erasure also
  removes associated recovery content and rejects late writes across workers.
  Canonical transcript pages and complete payload chunks keep histories beyond
  one BSON document readable and exportable. Current-content search preserves
  owner filters, phrases and conversation-wide exclusions. Atomic root writes
  retain session counters, message identities and conditional review predicates;
  stale writers and missing content refuse explicitly.
  Optional [answer tables](ANSWER_BLOCKS.md) persist through the existing history
  route and restore in Playground with a complete text version. The passive
  table contract does not yet include an automatic model-output adapter.
  Ordinary Ollama calls preserve complete input and disable context shifting;
  an unqualified runtime refuses before inference. Benchmark/Profiler keep
  their intentional probes under validated workload ownership.
- **Memory.** Selected notes, an owner-only mail journal and an encrypted
  identifier vault live in Core. Nestor, the mail assistant and external agents
  on `/mcp` share the same owner notes; sensitive identifiers leave note and
  journal text for the vault when its key is set. Agents file Markdown notes
  into the owner's vault inbox when the instance names one.
  Reviewed notes and RAG memory documents retain fact validity separately from
  recording time and keep candidate provenance through reads and reindexing.
  Historical source assertions have a separate review at `/dad/history`: source
  dates, event dates, attribution and revision-fenced decisions stay explicit.
  [Sourced timeline contexts](PERSONAL_HISTORY_CONTEXT.md) retain partial dates,
  periods, age windows, exact quoted document/media/ledger/testimony provenance,
  proposed relations and media bindings on those same assertions. Stable imports
  preserve native decisions; owner corrections have a separate context revision.
  Source reads verify their text hashes; importing or editing confirms no claim.
  Native preservation checks on a selected Gmail source compare its exact
  original, recorded attachments and MIME decoding on two distinct machines.
  Core retains a revalidatable receipt on the same assertion; erasure clears it.
  Missing or changed copies remain blocked, with no cleanup authority. See
  [native preservation](SECRETARY_DOSSIER_REVIEW.md#native-preservation-of-a-selected-source).
  A bounded restoration scope composes retained checks for every exact selected
  source, freshly rechecks both copies and fences all selected Core documents
  after the native calls. The v5 reconciliation report checks complete selected
  coverage and refreshes Core/archive pins after restoration; global semantic,
  storage and mailbox approval gaps remain. See
  [selected restoration scope](SECRETARY_DOSSIER_REVIEW.md#complete-selected-restoration-scope).
  An explicit [current review-file graph restoration](SECRETARY_REVIEW_PACKET_RESTORATION.md)
  also qualifies current metadata, page receipts, declared extractions, cached
  compound members and value lanes. Its distinct native v3 receipts compose in
  optional v9 reconciliation, with matching local graph and final Core/archive
  fences; Core/index restoration and global acceptance remain separate.
  An optional restoration check copies that selected native file set into
  private temporary storage, reopens and verifies its bytes and MIME, and removes
  it before returning evidence. The same receipt retains each copy's file-set
  hashes; this does not qualify the whole archive or authorize mailbox effects.
  A read-only native decision fingerprint also binds one committed entry's
  decisions, context and pending source-review intents. The optional retention
  reconciliation consumer rechecks these selected documents without claiming
  an atomic batch, complete discovery or cleanup acceptance. See
  [native decision state](SECRETARY_DOSSIER_REVIEW.md#native-state-of-a-selected-historical-decision).
  Exact-message discovery also observes primary and related mail references
  across source systems within explicit record/byte bounds. Its optional v3
  reconciliation detects linked open actions missing from an earlier Gmail
  export, without claiming archive completeness or atomic acceptance. See
  [message discovery](SECRETARY_DOSSIER_REVIEW.md#native-discovery-for-an-exact-mail-message).
  Native recorded finding inventory also relates the exact archived review's
  finding IDs and unresolved thread questions to current Core decisions.
  Its optional v4 report keeps missing references, open actions and pending
  reviews visible, without semantic acceptance or mailbox authority. See
  [recorded findings](SECRETARY_DOSSIER_REVIEW.md#recorded-findings-and-current-core-decisions).
  A [global selected decision observation](SECRETARY_GLOBAL_DECISIONS.md)
  composes two complete finding passes for 1–20 exact messages and fences all
  selected Core members after the native reads. Optional v8 reconciliation
  detects earlier-member changes during later work; all global acceptance and
  approval gaps remain, without decision writes or mailbox effects.
  Optional v6 reconciliation also observes already linked current owner souvenirs,
  their source/context binding and native fingerprints. Missing or stale links
  stay held; owner corrections and unlinked assertions remain untouched. A
  [global linked-souvenir observation](SECRETARY_GLOBAL_DOWNSTREAM.md) adds two
  complete downstream passes and a final joined Core/note fence for the selected
  set. Optional v10 reconciliation binds this graph to the verified per-message
  scopes, without global acceptance, restoration, indexing or mailbox effects. It
  creates no memory and establishes no semantic, atomic or mailbox acceptance.
  A [native review evidence manifest](SECRETARY_REVIEW_MANIFEST.md) consolidates
  current decision, souvenir, review-restoration and live-mailbox proofs, then
  applies a final common joined Core/note fence. Optional v11 reconciliation
  binds the canonical manifest and final local archive checks; native acceptance
  gaps still block every cleanup candidate and no approval is retained.
  [Selected Core record restoration](SECRETARY_CORE_RESTORATION.md) qualifies
  complete current documents and Mongo index definitions in private temporary
  collections through the existing Core queries. Optional v12 reconciliation
  fences the full source after copying and keeps every native acceptance gap;
  no canonical restore, recall-index qualification or mailbox effect follows.
  An [exact-manifest human confirmation](SECRETARY_MANIFEST_CONFIRMATION.md)
  binds the native review and full Core restoration proofs on the existing LAN
  surface. Its durable opaque receipt, immutable browser journal and original-id
  recovery confer no authenticated identity, new permission or cleanup authority.
  A separate [native currency observation](SECRETARY_CONFIRMATION_CURRENT.md)
  binds that original human receipt to current complete evidence. Optional
  private v13 reconciliation checks two agreeing observations after v11/v12,
  without new consent, source changes or mailbox authority.
  Optional [recorded-decision acceptance](SECRETARY_DECISION_ACCEPTANCE.md)
  evaluates the complete selected scope under that current human binding:
  actions, deliveries and invoices require explicit closure or dismissal;
  retained information requires a dated decision and current existing links.
  Private v14 reconciliation removes only its decision-reconciliation gap when
  every selected message passes. Three other native gaps, exit code 2 and the
  cleanup block remain.
  [Selected storage observations](SECRETARY_STORAGE_EVIDENCE.md) bind current
  review-file restorations to kernel-reported whole-device identities through
  source descriptors. Two complete selected passes and a final Core/privacy
  fence protect the metadata-only observation. Unknown topologies and shared
  device identities remain held; no physical-independence acceptance follows.
  A separate [selected preservation contract](SECRETARY_PRESERVATION_ACCEPTANCE.md)
  binds the current human-confirmed manifest, full Core roundtrip and matching
  storage observations. It requires distinct machines and disjoint whole-device
  unions across the entire selection; ambiguities remain held. Private v15
  removes only the accepted preservation/decision gaps for that scope. Semantic
  acceptance and mailbox approval still block cleanup, with exit code 2 and no
  execution authority.
  A separate [explicit human semantic review](SECRETARY_HUMAN_SEMANTIC_REVIEW.md)
  delivers pinned original, attachment and recorded-analysis bytes, then retains
  the human's distinct judgment on that exact selection. Its current native
  observation can remove only the semantic gap after full revalidation; the
  original inspection receipt, automatic qualification and mailbox authorization
  keep their separate purposes. An explicit owner decision can separately bind the
  reversible Trash action to the individual messages in that current manifest.
  The v17 review report rechecks the binding and keeps cleanup execution blocked.
  See [linked souvenirs](SECRETARY_DOSSIER_REVIEW.md#current-linked-souvenirs-in-historical-reconciliation).
  Retaining an action keeps it open; source review creates neither a personal
  commitment nor selected memory unless the owner keeps an assertion as a
  souvenir: a permanent owner note with its event date, people, places and
  sources, recalled by Nestor with that date, those people and the number of
  archived sources, and forgotten together with its source.
  The owner's people registry (`/dad/people`) gathers the people of person
  and important mail and of contact cards; Core proposes merges on a shared
  address or phone (a shared full name is only a suggestion), and only the
  owner merges, with undo. A person shows their exchanges and the souvenirs
  that name them.
  Nestor's private owner tool `mail_recall` searches, by meaning, a private
  corpus of person and important mail, read attachments, souvenirs and people,
  with date, people and source. It lives in its own RAG collection that only
  Core can reach; `/mcp`, Family and children never do, and forgotten items
  leave it. An
  assertion consolidated from several messages names its people and places and
  cites up to 19 sources; its souvenir keeps them all. The native archive reader verifies pinned
  originals independently of Gmail. Instance import, process qualification and
  evidence-gated mailbox cleanup are tracked in
  [#795](https://github.com/WindriderQc/AgentX/issues/795).
- **Voice.** Household uses Core's browser conversation engine, VoiX
  transport, synthesis validation, stream relay and spoken-text cleanup. Native
  voice replies use the same speech boundary; physical device adapters retain
  their own capture and playback. The loop keeps one language per turn, prepares
  clauses ahead and permits one bounded retry after a speech stream failure.
  Local early recognition overlaps microphone capture through bounded whole-prefix
  snapshots, with one active recognizer and only the latest waiting audio. Only
  coverage of the final detected speech permits reuse. Pocket speech releases
  generated prefixes while retaining a forty-millisecond final fade window.
  Browser timings separate first clause, speech dispatch/headers, response bytes
  and an output estimate including queued silence and reported device latency;
  these observations do not establish acoustic arrival.
  Household flushes its final clause before turn completion and persists browser
  voice timings.
  Timed holding phrases are off by default. Conversation and explanations stay
  fully spoken; documents use a useful spoken summary and complete screen text.
  Voice choices are request-scoped; Stop or disconnect cancels upstream speech
  synthesis without starting a backup request. VoiX bounds recognition before
  upload parsing and executor submission, with separate admission for CPU Stop;
  abandoned native work keeps its place until it actually ends. See
  [agents and voice](AGENTS_AND_VOICE.md). Workshop → Voice workshop centralizes
  explicit STT/TTS tests, bounded replay, advanced listening preferences and device
  acceptance. Conversation pages keep daily controls and open the same diagnostic
  component on their current loop. Playground's Voice button speaks over the
  ordinary Playground turn with its selected model, host and persona, keeps no
  audio and docks the workshop's live flow beside the chat
  ([Playground voice](AGENTS_AND_VOICE.md#playground-voice)). Test results and
  physical acceptance remain distinct.
- **Personalities.** Household versions personalities separately from modes and
  binds them to agents on the server. An adult-authorized session can switch its
  personality between turns while keeping its agent and permissions. Turns
  distinguish the presenting speaker, observed performing agents and requested
  voice; a requested voice does not establish what the device heard.
- **Conversation paths.** Household keeps stable contracts in system/native
  instructions and variable context beside the current request. Canonical user
  text stays unchanged. Selected history messages retain their full text;
  the pack API declares the recent block window and its maximum message count.
  New family sessions can opt into direct Core inference;
  existing sessions keep their backend. Direct inference composes Core's family
  features but has no native tool loop. The personal fast lane's delegation
  definition and conversation replay are available for offline qualification;
  the production lane remains gated.
- **Local images.** An optional full-profile studio creates and edits images
  through a local ComfyUI worker. Core retains operation identities, GPU recovery
  fences and verified archived output. The private native tool returns a
  pending operation and studio link. Household delivers this Core receipt even
  when the conversation model refuses or switches to a fallback. Operation
  cards show preparation and the completed image in Nestor/Famille and recover
  accepted requests when a conversation resumes. Family drawings use a bounded
  quick preset after inference, with no private native tools. The atelier opens
  the selected operation with its brief and seed and can reuse its image as a
  reference. Operation observation never creates another image. Profiles and physical GPU placement require
  instance qualification; see [local images](LOCAL_IMAGES.md).
  An optional Qwen 2.1 Turbo recipe uses the checkpoint's eight-step schedule
  for creation and edits at Qwen's configured formats. It retains a versioned
  archived graph/export; full-size Qwen originals remain usable as parents.
  Atelier also embeds the optional Hermes imageX specialist: conversation,
  editable prompt proposals, operational console, routing facts and read-only
  profile documents. Core retains the conversations and verifies proposal links
  on generated images. Atelier preserves working briefs up to 32,000 UTF-16 units
  for Hermes preparation; the final render prompt, including explicit constraints,
  stays within 8,000. Oversized input remains visible and refuses instead of being
  cut on paste. Applying a proposal precedes explicit local generation;
  the specialist's text consultation receives no reference image bytes.
  A browser editor adds exact, editable text over verified originals, with PNG,
  standalone SVG and portable JSON exports. Reopening a project checks its
  embedded image and preserves the archived source; editing starts no GPU work.
  A **Textes dans l’image** checkbox controls no-text instructions, single-pass
  lettering or a text-free render followed by prefilled editable layers. Hermes
  recommends a method and placements in a reviewed proposal; Core preserves
  supplied exact labels. Placement is checked manually on the rendered image.
  Explicit brief constraints survive Hermes rewriting and remain in accepted
  requests, drafts and recipe exports. A browser composition sketch joins as an
  ordinary reference. Verified parent/result comparison includes a manual,
  exportable checklist. CPU composition replaces only chosen rectangles and
  verifies the exported PNG's decoded pixels outside them against the parent.
- **Pipeline.** List, dossier and Planning references share Core's read-only
  next-action projection. **Needs attention** pages the engineering and
  private-lane queues separately, with an exact total or an explicit lower
  bound. An expired automation lease reads as worker state unknown, and Core
  refuses late input naming it. The dossier shows recorded attempt references,
  status transitions, versioned plans and task deliverables with integrity
  checks. Attempt timing reports coverage for observed phases, including the
  model-call waits of each attempt; startup is not yet measured. A read-only diagnosis explains stalled
  tasks and gives a stable escalation key without repairing them. See
  [operational screens](OPERATOR_UI.md).
  **Run one task** hands a queued, unowned, non-private `agentx-coding` ticket
  to the local coding worker: a fresh clone on its own branch, a shell and the tests inside a
  sandbox without network (its one way out is the model route), then a draft
  pull request. **Follow and decide** has a coding-worker monitor with the exact
  task and launch request, observation age and a dossier link. Its attempt is
  shown only when the loaded dossier proves the request binding. The optional
  native Studio sidebar bundle links to this same monitor. Pipeline shows the host
  heartbeat separately from useful source or test progress, remaining budgets,
  test outcomes and the stop checkpoint.
  An OpenCode executor's native conversations are readable from this monitor,
  bound to the original task, request and invocation. Native tool arguments and
  results update without observation inference. An exited invocation supports
  an idempotent independent Git copy and native history import into the human
  runtime, with a provenance notice and collision-free message identities.
  Source state and the original Core task stay unchanged. See
  [OpenCode migration](OPENCODE_MIGRATION.md) for configuration, synthetic
  qualification and installed acceptance limits.
  A controlled stop preserves source changes locally without an automatic retry;
  an inactive host without a terminal receipt stays unknown and blocks new work.
  Manual private reports keep source read-only, archive verified partial files
  on controlled stops and support explicit continuation of the same scope and
  source from a digest-bound checkpoint. Lost outcomes reconcile the original
  request without relaunch; candidate acceptance requires independent review and
  explicit complete-scope confirmation. Archive selections agree across status
  cards and board, with unknown or incomplete count evidence labelled explicitly.
  Review of that pull request and its CI is
  the gate; nothing merges or deploys by itself. See
  [the coding worker](../integrations/coding/README.md). The disabled-by-default
  [correction loop](CODING_AUTONOMY.md) records explicit engineering scope,
  linked executions, cumulative budgets and manual interventions. Core observes
  exact-head CI and resumes the same task/PR through native claims; uncertain
  publication/model outcomes remain fenced. Its code-step planner can submit a
  durable dependency graph to Core: independent non-overlapping steps run in
  isolated worktrees on other registered DSH or OpenCode executors, while the
  root adopts tested one-commit bundles in order, performs final verification
  and publishes the same single task PR. The dossier retains executor, harness,
  budget, test, commit, wait/failure and assembly evidence. Green CI ends at
  human review.
- **Planning.** The page is a frozen historical reference. Its idea inbox is
  live: Nestor and family captures wait there until the parent reviews them.
  Coding workers receive bounded context from linked Planning objectives;
  private item content stays out, while omitted links appear by reference only.
- **Inference health.** Nerve Center shows per-host watchdog success counts and
  the last probe or skip reason. Unusable, skipped and control-plane-only probes
  leave resident worker health unknown; only a completed resident inference
  establishes it. These counters cover the current Core process.
- **Retrieval input.** Reranking passes complete passages to Core. Embedding
  inputs are sent whole or refused: the provider declares its character limit,
  Core requests native context refusal, and ingestion does not index a partial
  document after an embedding or chunk-limit failure. Batch results account
  for refused documents individually. Nerve Center → Embeddings changes the
  model RAG documents use through a queued full rebuild into a new collection;
  search keeps the serving collection until the rebuild switches, and a failed
  or cancelled rebuild keeps it.
- **Team.** Agent Ops (`/agent-ops`) projects who does what and whether it
  runs from read-only runtime evidence, when the instance provides it. Its Team
  tab shows each agent with the persona that presents it, edits a member's
  displayed name, voice, avatar colour and personality text, and creates an
  identity or another style for an agent. In Super Dad the owner can address a
  configured team member by name. Family prompts place the child temperament
  after the selected adult personality on both native and Core inference paths;
  this is verified by composition tests, not installed-runtime conversation tests.
- **Routing.** Light tasks may carry an instance-configured fallback ladder;
  every other task stays on its model. The OpenClaw conversation provider can
  borrow that ladder when the instance opts in; it is off by default. A bounded
  snapshot cache shares routing refreshes while live admission and claims remain
  authoritative. Inference logs expose reported native phases and instrumented
  agent prefix divergence, without treating missing data as zero or a stable
  prefix as proof of a cache hit.
- **Nerve Center.** Inference hosts are registered from the Nerve Center
  without a count limit; the configuration file only bootstraps the first.
  Each host is GPU- or CPU-resident, so one machine can run a GPU brain and a
  CPU brain side by side, and pin checks and alerts follow that residency.
  Resident pin sets are edited with verified add, update and rollback, with an
  optional CPU thread count per pin. Hosts show observed request concurrency,
  and Ollama reachability stays separate from GPU residency. An optional private
  physical GPU map excludes conflicting Core admissions through different
  endpoints on the same device, preserving CPU endpoint
  separation and durable recovery fences across mapping changes. A Configuration
  section shows each setting's state per service, and the operations watch
  card shows the latest report and edits the watch's switch, interval and
  language.
- **Benchmark.** Prompts span eight categories, listed once in
  `shared/benchmarkCategories.js`; the agent category scores background agent
  work (triage, review, diagnosis, watch reports, tool use) against planted
  findings. A leaderboard rank is authoritative only when every judge
  behind it holds a recorded qualification for the row's exact artifact, runtime,
  context, scoring settings, scorer version and current reference set; otherwise
  it is provisional and says why. Old verdicts without a complete saved judge
  contract remain provisional. Complete accuracy calibrations may qualify their
  explicit settings; partial case selections remain diagnostic.
  Candidate output requests above the declared 50000-token limit are refused;
  API and stored configuration share the same timeout limits. Batches can set
  `execution_config.early_stop_enabled: false` for complete prompt coverage.
  A scorer change re-opens only the grades it affects: the others are carried over to the new
  version, in the leaderboard and the coverage matrix alike.
  The leaderboard shows all recorded test series in scope. Each series ranks its
  models under the same recorded conditions. A model measured alone shows its
  score. Results from separate batches accumulate within their quality cohort.
  Adding a catalog prompt preserves existing prompt matches. Editing it reopens
  only its measurements. Each row reports its prompt coverage within its series. Each
  result carries a qualification card. The Profiler shows runtime continuity and, after a
  profile, a pin context proposal that Core applies with a speed check and
  rollback. A manual pinned-context fit request uses Core's queue and native
  Profiler restoration, keeps its bounded residency receipt separate from
  qualification and preserves the pin on failure. It profiles and benchmarks CPU-resident hosts too, and leaderboard
  rows show their host's residency. `./agentx action` and the OpenClaw
  maintenance plugin prepare, start and read a bounded batch (one model, one
  registered local host, chosen categories): a start names a prepared plan,
  passes the runtime approval hook in the plugin and is never sent twice.
  Preflight refuses a candidate window that no profile verifies; the action
  then plans that model at its verified context, as the coverage job does. Its
  tests use a stand-in for Benchmark; an installed OpenClaw runtime and a
  messaging channel have not exercised the approval.
- **Finance.** A personal ledger in Core accepts only statements that reconcile
  to the cent. The Wallet Beefer page (`/finance`), deterministic alerts and
  the `comptable` agent's tools read it. See [finance](FINANCE.md).
- **Photos.** Core answers photo questions (smart search, people, places,
  OCR text, thumbnails) from a separate Immich server through `/api/photos`,
  with the only Immich key. Tested against a mocked Immich. See [photos](PHOTOS.md).
- **Data.** A native GPU collector samples `nvidia-smi` into Data; the Nerve
  Center and the Profiler label stale or missing samples as such.
  A read-only storage assessment projects existing configured-source capacity
  and SHA-256 copy observations, with dated evidence, incomplete coverage and
  arithmetic placement compatibility. Optional explicit policy adds explained
  reserve deficits, backup-evidence verification advice and conditional copy
  candidates with reserve/growth, freshness, allowed-volume and declared-domain
  checks. Missing inputs remain visible; independent backup coverage and final
  destination suitability remain unknown. Core's existing storage summary
  carries a bounded view. No scan or filesystem action runs on this read.
  Advisory storage triage records the metadata sample it receives, including
  action and file-entry coverage. Maintenance JSON reports retain all received
  proposals; their Markdown overview names the displayed subset.
- **Alerts.** A native operations relay posts selected Core alerts to a
  Telegram forum topic and records the delivery in Core. Its configured quiet
  hours defer noncritical alerts; resolution notices report when a delivered
  alert clears. An opt-in operations watch turns what the rules currently
  flag into one short model-written report, as background work for a
  CPU-resident host. An opt-in network watch raises one alert per unknown
  device, with a suggested name.

## Open

Issues hold the current work and remaining acceptance:

| Area | Tracking |
|---|---|
| Work intake, issue/task relationships and attributable authority | [#1011](https://github.com/WindriderQc/AgentX/issues/1011) |
| Screen/window capture: real-device and native Nestor tool acceptance | [#2](https://github.com/WindriderQc/AgentX/issues/2) |
| Real-device acceptance for phone, microphone and voice | [#3](https://github.com/WindriderQc/AgentX/issues/3) |
| Principal model selection and DSH Studio qualification | [#734](https://github.com/WindriderQc/AgentX/issues/734) |
| Qualify benchmark judges against human references | [#6](https://github.com/WindriderQc/AgentX/issues/6) |
| Evaluate dedicated collections for family and personal tasks | [#7](https://github.com/WindriderQc/AgentX/issues/7) |
| Bounded maintenance actions through Core | [#8](https://github.com/WindriderQc/AgentX/issues/8) |
| Measure spoken-turn latency by observed phase | [#9](https://github.com/WindriderQc/AgentX/issues/9) |
| Build an explicitly reviewed household RAG corpus | [#10](https://github.com/WindriderQc/AgentX/issues/10) |
| Characterize CPU spill for models exceeding GPU memory | [#11](https://github.com/WindriderQc/AgentX/issues/11) |
| Bounded capability milestones for an additional Nestor persona | [#14](https://github.com/WindriderQc/AgentX/issues/14) |
| Complete finance capability and legacy retirement | [#15](https://github.com/WindriderQc/AgentX/issues/15) |
| Qualify a reproducible thinking-mode benchmark campaign | [#16](https://github.com/WindriderQc/AgentX/issues/16) |
| Optional visual math stage for Household | [#18](https://github.com/WindriderQc/AgentX/issues/18) |
| Apply context proposals with co-resident model evidence | [#19](https://github.com/WindriderQc/AgentX/issues/19) |
| Nestor reviewer context and measured voice impact | [#20](https://github.com/WindriderQc/AgentX/issues/20) |
| Explicitly reviewed household document promotion to RAG | [#21](https://github.com/WindriderQc/AgentX/issues/21) |
| Verified local mail archive and safe provider cleanup | [#23](https://github.com/WindriderQc/AgentX/issues/23) |
| Nestor private knowledge across sources | [#24](https://github.com/WindriderQc/AgentX/issues/24) |
| Instance inventory and storage placement tooling | [#25](https://github.com/WindriderQc/AgentX/issues/25) |
| Household photo metadata and staged visual retrieval | [#26](https://github.com/WindriderQc/AgentX/issues/26) |
| Qualify French Canadian speech recognition | [#28](https://github.com/WindriderQc/AgentX/issues/28) |
| Local French Canadian voices and custom voice profiles | [#29](https://github.com/WindriderQc/AgentX/issues/29) |
| Specialist handoff acceptance and multi-speaker reply continuity | [#41](https://github.com/WindriderQc/AgentX/issues/41) |
| Qualify a small co-resident model beside the sequential 27B pin | [#60](https://github.com/WindriderQc/AgentX/issues/60) |
| Backup speech peer when the primary speech host is down | [#117](https://github.com/WindriderQc/AgentX/issues/117) |
| Secretary mailbox lifecycle: one full catch-up, then a steady service | [#130](https://github.com/WindriderQc/AgentX/issues/130) |
| Native agent job isolation and migration acceptance | [#131](https://github.com/WindriderQc/AgentX/issues/131) |
| Technical debt from the October audit | [#133](https://github.com/WindriderQc/AgentX/issues/133) |
| Action-ready personal morning brief with a stable task focus | [#176](https://github.com/WindriderQc/AgentX/issues/176) |
| Offline replay to qualify fast-lane delegation decisions | [#262](https://github.com/WindriderQc/AgentX/issues/262) |
| Fast streaming voice lane with delegation to the native agent | [#263](https://github.com/WindriderQc/AgentX/issues/263) |
| Shared voice loop follow-ups for Nestor | [#280](https://github.com/WindriderQc/AgentX/issues/280) |
| Explain the load phase and prompt prefix reuse on first-token time | [#282](https://github.com/WindriderQc/AgentX/issues/282) |
| Keep date-only personal task deadlines on the intended household day | [#287](https://github.com/WindriderQc/AgentX/issues/287) |
| Team page: one place to see and configure an agent's identity and runtime | [#291](https://github.com/WindriderQc/AgentX/issues/291) |
| Classify personal due-today lanes in the household timezone | [#292](https://github.com/WindriderQc/AgentX/issues/292) |
| Decide opt-in deployment after complete main CI | [#334](https://github.com/WindriderQc/AgentX/issues/334) |
| Coordinate speech and images on shared physical GPUs | [#342](https://github.com/WindriderQc/AgentX/issues/342) |

## What a green result means

Code/tests, containers, deployment and real-device acceptance are separate
claims. A passing suite or CI run does not establish the next one. Windows,
GPU and real-phone voice acceptance remain separate from a Linux CPU demo.
