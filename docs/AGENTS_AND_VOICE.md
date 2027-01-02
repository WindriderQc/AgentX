# Agents, personalities and voice

This reference explains the current boundaries and the evidence needed to
qualify voice changes. [Architecture](ARCHITECTURE.md) describes implementation;
[operations](OPERATIONS.md) describes configuration and replay commands;
[status](STATUS.md#open) links the outstanding work. Instance measurements,
replay disagreements, transcripts and deployment receipts stay outside Git.

## Personal OpenCode conversations

In **New conversation → Settings → Who answers**, select **OpenCode**, choose a model
and optionally name the thread. Core retains the model on the personal conversation.
Recent reopens the same native thread. Desktop clients connected to the same
OpenCode server can identify it by its Nestor title and short conversation suffix.
A Desktop model change must be reconciled before sending another Nestor turn.

OpenCode receives typed text or a voice transcript. After the answer arrives,
Core speaks the prose and ordinary list items in order, including on recovery
after a lost response. Code blocks, commands, patches and explicit screen
blocks stay on screen. If no prose remains, Core gives a short screen cue.
Strict local mode excludes this transport.
Select a compatible engine for attachments. Check the saved conversation
after a lost reply. Core reserves the browser turn with the native journal.
Repeating its identity reads the original outcome. Changed input conflicts.
Before a new dispatch, Core reconciles the prior native result into its
original turn. An ambiguous outcome stays pending until the native owner can
confirm it. Legacy journals without a canonical turn cannot reconstruct
missing history automatically.

Configure the server URL and credential with `HOUSEHOLD_OPENCODE_URL` and
`HOUSEHOLD_OPENCODE_PASSWORD`. List allowed native provider/model references in
`HOUSEHOLD_OPENCODE_MODELS`, separated by commas, with the default first.
Unavailable models remain visible. The Core gateway accepts a pinned reference
of the form `agentx-primary@<resolved-model>` or `agentx-host/<key>@<resolved-model>`
and verifies the current pin on dispatch. Older Nestor sessions without a recorded
choice adopt the instance default on their next native turn.

## Separate choices

| Concept | Responsibility | What a change means |
|---|---|---|
| Core capability | Conversations, inference, memory/RAG, tools/tasks, attachments and events | Shared application behavior |
| Surface and space | Interface, domain contract and access boundary | Personal or family interaction under its existing permissions |
| Agent | Its own native session, tools, memory scope and model policy | A different worker, with its own execution evidence |
| Personality (persona) | Versioned name, tone and preferred voice over an agent | A different presentation, without widening permissions |
| Mode | Instructions for the current kind of work | A different working style on the selected agent |
| Voice | Requested synthesis provider and voice, with surface-specific fallback | How the reply is spoken |

Nestor is the personal assistant; Household is the family surface. Personalities
remain first-class choices, separate from modes. Specialists can share compute
while keeping independent sessions and tool permissions. External harnesses
provide execution adapters; Core owns the business records and memory APIs.

## Personality selection and attribution

Household's catalog is versioned. A personality with an `agentId` binds a new
session to that agent; a tone-only personality overlays the selected agent.
Conflicting agent/personality selections fail with `VOICE_PERSONA_AGENT_MISMATCH`.
Family keeps its `family` agent and the Nestor personality or no personality.

The checked-in Secretary personality binds to `secretary`, and Comptable binds
to `comptable`; selecting either for a new native conversation selects that
specialist. Jarvis and Nestor's alternate styles have no `agentId` binding.
Their `styleOf` metadata groups them with a member on the Team page; it does not
change the conversation's agent or authorize specialist tools. On direct Core
inference, a specialist's name still does not provide its native tool loop.

An adult-authorized session request can change its personality with
`POST /api/voice-personas/{private|family}/sessions/:sessionId/persona` and
`{personaId, personaVersion?}`. Omitting the version selects the latest active
one; inactive exact versions are refused. `personaId: null` clears it. The
change preserves the agent and access boundary, rejects an in-flight turn with
409, and applies to subsequent turns. Historical turn snapshots stay intact.

Agent Ops (`/agent-ops`) has a Team editor for the displayed name, personality
text and avatar presentation; voice editing links to the Voice workshop. It can create an identity bound to an
agent or another style for a member. These changes create active `PromptConfig`
versions; they do not edit the native agent's workspace files or runtime policy.
An instance-edited generated personality stops being regenerated by its source
until it is reset to the published default. Existing sessions retain their
selected identity snapshot until explicitly switched; direct addressed-member
turns resolve that member's active personality.

The personal conversation and its full-screen avatar offer an **Agent** menu.
Selecting a specialist opens a separate native conversation through OpenClaw.
Selecting Nestor again resumes his previous retained conversation when it was
open in this tab. The menu is available between turns and preserves unsent
drafts. With the microphone open, “Nestor, passe-moi Secrétaire” and
“Bonne nuit, Secrétaire” use the same handoff and return path. The browser
handles complete commands locally, using the names in the Agent menu.
Agent Ops offers a **Cloud** avatar style whose light responds to playback.
It takes its tint from the selected personality.

Family keeps the 3D face and camera controls on software WebGL, using
the mobile detail level and drawing the full portrait at one third of
each dimension before scaling it to fit. The browser checks the renderer
locally and does not save or send its name. Other Family displays can
switch to the same setting for the rest of the visit if six of the last
eight 50 ms updates take at least 150 ms during voice use. The counter
resets when the portrait is hidden, the slideshow covers it, camera
tracking is active, voice is idle or the clock skips five seconds.

Each Household turn distinguishes:

- `speaker {agentId, personaId, personaVersion, name}`: who presents the reply;
- `performedBy [{agentId, runId}]`: workers supported by observed run evidence;
- `voice {provider, voice}`: the requested speech choice;
- `deliveredBy`: delivery evidence where available.

Without native execution evidence, `performedBy` retains the session agent with
a null run id; this does not establish a native execution.

A requested voice does not prove that this voice was heard. A presenting
personality does not prove that its agent executed every part of the work.
Turn attribution does not establish multiple speakers or a continuing specialist
handoff within one reply. Native clients retain their adapters; a shared speech
boundary does not establish a single catalog or selection interface everywhere.

With `HOUSEHOLD_TEAM_MEMBERS` configured, an owner-addressed personal turn can
run in the named specialist's native session and use its presentation voice.
A request to Nestor to consult someone stays with Nestor, who can ask the
installed specialist when the request calls for it.
The next turn returns to the conversation's agent with that exchange as
reference data. Family turns do not take this route. Speaking again while the
specialist works leaves it running: the conversation's agent answers the new
turn and the specialist's reply is said at the next pause; only a stop cancels
it. This implemented handoff still needs device acceptance; within-reply
speaker segments are not implemented.

## Authoring and reviewing personality

Use concrete behavioral instructions and a few short examples rather than a
biography or broad promises such as "always be professional". Keep each source
focused on its responsibility:

| Source | What belongs there |
|---|---|
| Native `SOUL.md` | Voice, stance, directness, humor and examples of conversational behavior |
| Native `AGENTS.md` | Scope, operating rules, evidence requirements and action authority |
| Native `IDENTITY.md` | Stable agent name and role |
| Native `USER.md` | Observed user preferences, maintained under the instance's ownership rules |
| Household personality | Versioned presentation overlay, composed with the agent and surface contracts |

This division is authoring guidance, not a promise that every runtime injects
each file. AgentX's direct inference composes its Core pack and catalog prompts;
OpenClaw owns native workspace injection. Verify the installed runtime's ordinary,
delegated and scheduled session paths before moving a required instruction out
of a file. Do not assume a delegated worker receives `SOUL.md`.

A useful personality contract says to:

- Answer first and omit canned praise or ceremonial offers.
- Recommend an option with its decisive reason; name missing evidence and what
  would change the recommendation.
- Challenge a material weakness respectfully and offer a better next move;
  accept a sound proposal without manufacturing objections.
- Be brief by default, while expanding for explicit detail requests or when
  understanding a consequential result requires it.
- Use natural humor when it fits the audience; never require jokes or swearing.
- Match the surface. Family uses playful, simple explanations and gentle humor;
  its presentation replaces adult temperament on both conversation backends.
  An instance can supply its wording in the [family style file](../core/surfaces/household/family-style.txt).

Presentation never widens permissions or turns an intended action into a
completed one. Keep execution claims tied to actual receipts. A personality
selection supplies no new authorization.

Review changes in the source that owns them: checked-in definitions for shared
defaults, the Team editor for instance overrides, and the instance's maintained
sources for native workspace files. Avoid editing generated copies separately.
Keep changes versioned and compare old and proposed replies on greetings,
detailed requests, sound and weak proposals, missing evidence, failed actions,
user corrections and family questions. Evaluate accuracy and scope separately
from conversational preference, including supported fallback models and surfaces.
Private examples and evaluation records stay outside Git.

## Conversation paths

Household sessions keep the backend chosen at creation. Core's `agentx` path
uses admitted inference; `openclaw` uses the native agent conversation bridge.
An optional `HOUSEHOLD_FAMILY_CONVERSATION_BACKEND` chooses the backend for new
child-safe sessions without moving existing history between engines.

Direct Core inference offers the tools selected by `HOUSEHOLD_FAMILY_TOOLS`
from the [Family registry](../core/surfaces/household/family-tools.js).
In Playground Chat, **Configuration AgentX → Outils et services → Outils de la
conversation Famille** opens the parent’s tool switches. A saved change applies
to subsequent Family turns on the Core engine, in voice and text. Turning a
tool on allows Core to offer it if the installation and turn permit it. Turning
it off removes its schema and prevents calls to it for those turns. The same
preferences are available in the parent console. The Light preset retains the
selected tools. Core executes calls and returns their results and receipts. With `source_read`
granted, the local Family model can request the current conditions, forecast
or alerts. An instance can also set `HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT=true`
to attach a dated weather excerpt to each eligible local Family turn. Data
can keep the bulletin warm while the screen is closed with
`LIVEDATA_EC_WEATHER_PREPARE_ENABLED=true`, background jobs and the live weather feed.
With that context and `source_read`, a simple spoken request for current local
weather can use a fresh prepared observation directly. The spoken reply,
transcript and history share the same conditions. Forecasts and mixed questions
keep their normal conversation path.
With `family_cards_read`, the local model can request published plant cards
or Kids Room chores in eligible sessions. Checking a chore in is not one of its
tools: when someone plainly says a chore is finished, Core checks it in before
the model runs and replies from the receipt (ARCHITECTURE.md, Kids Room
board). Web results are untrusted references
with URLs. Network reads use the existing collector inventory and its timestamps.

The optional `family_inbox_capture` grant lets the local Family model choose
whether to save an explicitly requested idea or reminder for parent review.
The tool takes only a kind. Core binds the current utterance and its stable
browser turn ID, and a retry returns the existing item’s state. The item stays
in the parent inbox until reviewed. Only the parent can promote it. A reminder
in this inbox has no scheduled alarm. In an equipped turn, skipping the tool
leaves the inbox untouched. Family and memory context preferences must allow
it. Reader, ephemeral sessions and native engines do not receive this tool.
Qualify the model’s handling of a request, a paraphrase and a withdrawal before
enabling this grant on an instance.

Personal Nestor can consult current Family notes on an authorized owner
runtime when the instance enables `HOUSEHOLD_PERSONAL_FAMILY_MEMORY_READ`.
It requests `personal_memory` with action `search_family` and a query.
A result carries the family space and the original note's provenance.
Personal searches and edits continue to address the personal notebook. Family
and Reader recall notes in the family space. Each conversation keeps its own
transcript.

Full-screen Nestor shows the observed reply model as a badge in the top right
corner and distinguishes Big Brain, the limited guardian relay and other model
fallbacks by name and colour; nothing shows before a turn. A tap opens the detail.
Super Dad and Family go straight to the answer during a guardian handoff.
The guardian mentions its limitations only when they affect the request.
The Family transcript shows
“Gardien actif” under the latest reply when Core confirms a completed relay.
When a new note falls outside the visible part of the conversation, the browser
brings it into view once without changing focus. For an image reservation, the note follows the drawing card’s verified
preparation, generation, saving and final checks in that conversation.
The note switches to “Réponse du Gardien” when tracking ends or a new turn
starts. Reopened replies show only that attribution. The note stays outside
the spoken and copied answer.

A verified activity is relevant when it blocks a request, or when someone
asks “Que fait Big Brain ?”
The local Family relay answers that question from Core without inference.
When verified maintenance prevents a spoken Family reply and no relay
can answer, Core asks the listener to try again. This automatic notice
uses the selected language or, in bilingual mode, `HOUSEHOLD_DEFAULT_LANGUAGE`
(French by default). A misheard turn cannot switch the notice language.
Until a model receipt arrives, the badge shows that confirmation is pending. Completed
replies are labelled as the last reply. Personal pending requests use the existing
work projection, with stale and uncertain states retained, and their count shows on
the badge; Famille has no such projection and never lists an empty one. Camera consent stays in Settings; neither
its controls nor execution status cover the photo slideshow. An already open
page needs a reload to use newly deployed scripts.

Core supplies the family routines, captures and math picture. Spoken Core
turns use the configurable `HOUSEHOLD_VOICE_TASK` (default
  `voice_persona_chat`), except LLMx scenes. Typed turns keep their pack's task.
The two routes can resolve different host pins and models; inspect the effective
routing snapshot instead of inferring Family's model from personal Main.

An instance can bind `HOUSEHOLD_SPOKEN_HOST` and `HOUSEHOLD_THINKER_HOST` to
Core host keys. With `agentx-primary` as the spoken host, ordinary microphone
turns use Core's principal pin. When conversation continuity is enabled,
`HOUSEHOLD_SPOKEN_RELAY_HOST` can select one of its approved resident hosts
for the guardian. This restriction also applies to local Family microphone
dialogue when the kitchen timer or another local tool bypasses the short
spoken decision. If the configured guardian is unavailable, Core gives a
status instead of silently using another host. Typed dialogue keeps the
general continuity policy. Each new turn checks the principal again.
An instance can opt in to early personal voice handoff with
`HOUSEHOLD_HERMES_VOICE_PRIORITY=true` (off by default). It requires explicit
native input, conversation relay, a configured spoken guardian and an eligible
streaming personal Hermes turn. Core checks current principal inference
activity before native submission and again before the guardian call. The
probe never generates an answer on the principal. Personal tour and inventory questions covered by the verified narration
policy stay on Hermes. When an existing run already owns the session, the
tool-free follow-up cannot reuse its figures. Unconfirmed network and
Pipeline counts get the same spoken and written fallback. A new subject without
positive evidence of contention follows the ordinary Hermes path.

With local layout, Core also checks the authenticated Hermes API's live
active run count in parallel with routing. This covers an occupied resident
between model calls. A positive count indicates activity, not the identity
or status of any particular conversation. No session key or utterance goes
to the health endpoint. The count check has a 160 ms deadline. A failed
read or an invalid count supplies no evidence. If the GPU is quiet, Core
must confirm resident activity again before handing a new topic to the
guardian. The reason is `hermes_active`. This check cannot authorize
actions, override same-session reconciliation or replay a refused turn.

Under the same voice priority opt-in, an initial short French list dictation
in explicit-input local layout can request \`model_options.reasoning.enabled=false\`
for this run. The voice instructions, model and context stay unchanged. This
heuristic looks for a display verb and a comma-separated list. Questions,
common transformation requests, page turns and later turns keep the default.
Hermes can ignore the option. A slow prompt evaluation can still dominate
the first turn. Reconciliation checks the frozen request body and marker
even if the runtime switch has since changed.

The guardian must already be resident at its approved pin and context and
accept idle-only admission. It receives the current utterance and fixed voice
presentation guidance without tools. With local layout on, no pin and the
personal history preference enabled, Core checks up to 32 recent voice
exchanges from this active personal session and mode. The read has a 120 ms
deadline. Missing evidence, interruption, a tool receipt, attachments, a partial
card or an unsupported display ends the window. At most two whole exchanges
reach the local model. The selector can retrieve an older list by title and
prefer a later correction at the requested position. It can also find a
spoken correction by shared subject terms on explicit recall. Short implicit
follow-ups can use the latest user correction for a named topic. For two
corrected topics, “et l’autre ?” uses the other correction and the last
focused exchange. Without a unique focus, Core can ask which topic the
speaker means. A verified answer to that question can select the corrected
topic. A new-topic marker stops retrieval of earlier turns. Matching uses
words in user turns, so similar labels and indirect paraphrases remain
ambiguous. Core creates no stored summary. The selected pair or pairs must fit the local model together.
A list or table comes from the stored answer. A browser observation can
only label the selected card after a source, revision and content match.

After a verified relay answer, a recognized reference such as “le deuxième”
can stay on that guardian even if the principal has just become available.
Core attributes this path to `relay_followup`. If an ordinal points to several
candidate lists, Core can ask which list the speaker means before model
dispatch. A verified clarification retains the original ordinal for the next
reply. That question has Core attribution and no action receipt. References,
changes and subject matches are heuristic. Similar titles, corrections outside
the window and unrecognized references can still leave the wrong value in scope.
Hermes never receives this local dialogue or selection. Disabling history
or pinning the view removes the extra context. The answer is attributed
to the relay. A busy guardian yields a limited status.
An uncertain dispatch cannot trigger a second attempt. Every new turn checks
again. This does not preempt an in-flight generation or reserve future
capacity. Contention beginning after the check can still delay native speech.
Unset the switch to restore the ordinary path.

In local Family and private Practical conversations the spoken model answers
from the scoped short context or requests a
consultation. It receives no tools. The second host's pin takes the original
request, selected context and permitted tools. The accepted turn owns both
calls. A new utterance can detach an ongoing consultation before its reply
starts. Its saved answer can play at the next pause in the same session. An
explicit stop cancels outstanding work. Full readings bypass the short reply.
Model limits and interrupted streams are recorded as incomplete turns.
Personal native sessions and an explicitly selected engine keep their chosen
runtime. New personal microphone sessions use the local route by default
when both hosts are configured.

Family's `/api/voice-personas/family/screen-pages` catalogue exposes the existing
ecosystem tour, the read-only `kids-tasks` view and instance-selected `earth`,
`iss` and `math-lab` views. Add the instance-selected destinations to
`config/screen-services.json` with `family: true`. For Math Lab use an
HTTPS frame ending in `/math-lab.html` with `"level": "numbers"`. Core adds the
fixed level query; configured URLs still may not include queries. On local
Family turns, the model receives the scoped `family_open_view` tool with the
registered Math Lab, Earth and ecosystem view IDs. Core offers Forge only when the
current speaker explicitly asks the browser to open that editor. A drawing
keeps its conversation open even if the model also selects Forge. The tool
accepts no URL. Core records the selection separately from the browser
confirmation. On a completed Forge handoff, the browser stops its capture
after the spoken reply and switches to
the existing Family editor. Forge opens the editor without moving a project
or creating one. A simple calculation can still use the inline math scene.
HTTPS frames retain Nestor, Settings and the mic, with an explicit return
button. The ecosystem accepts the existing play itinerary for named scenes.
On local Family voice turns, a visible selected card supplies a short screen
summary. The model can call `family_read_screen` for the selected item, a field
of the displayed content, or changes since the preceding turn in the same
conversation. Core binds the card and checks its read receipt. Disabling
history also disables the comparison. Screen reads are read-only and carry no
authority to open a page or run an action.

Core builds the local Family tool catalogue from the installation, saved
preferences and turn bindings. The ordinary loop allows two tool rounds with
up to three calls per round. The turn records which calls were observed and
what each receipt establishes. [Tool access](SHARED_AGENT_CAPABILITIES.md)

The selected-component context comes from the current, versioned GraphysX
display observation, not live inventory. ISS passes and network devices keep
their native source dates. Loading a frame does not prove its scene or data
rendered. Private pages and DiskX file reports remain blocked in Family.
These foreground views do not enable the Hermes-only companion.

Family follow-ups receive the most recent deterministic math picture in the
existing bounded Core history, on both conversation backends. Core recomputes
the picture from that recorded turn and supplies its matching browser receipt
as historical reference: applied, rejected or unconfirmed. This does not select
the current screen or prove that a child saw the picture. Browser receipt text
and owner screen content are not included.

On streamed Family voice follow-ups through Hermes with retained history,
Core completes any explicit save, then reads notes and approved documents in
sequence. The native run can open during those reads. It receives the same
user text and single-use binding as before. The authenticated local provider
waits for the complete selection before generation, checks cancellation and
uses the original context order, scope and source limits. A failed Family
note read retains the unavailable warning. A failure assembling the selection
stops generation. The deferred path excludes consultations, work items,
attachments and ephemeral sessions. First turns, typed messages and personal
sessions finish recall before dispatch.

The fast personal voice lane with a single `delegate` tool is an **offline
qualification definition**, not an enabled production conversation route. Its
rule delegates actions, live checks and memory changes instead of promising to
check, reporting unverified status or refusing work the full agent can do.
The replay supplies up to four previous exchanges, clipped to 600 characters
per side, so a confirmation can be interpreted in context.

## Prompt reuse and routing

Household puts stable pack, memory, mode, personality, surface and reply-channel
contracts in system/native instructions. Variable selected notes, approved
knowledge, routines, receipts, language and reviewer/team context accompany the
current request as labelled reference data. Core stores the submitted user text,
not those injected reference blocks, as the canonical transcript.

Direct history uses bounded turn blocks. Personal history advances less often;
family and reader windows still slide each turn. Native agent history can retain
reference blocks and consume more context. Personality/mode changes and LLMx
scene instructions can change the prefix.

Stable instructions support reuse; they do not establish a cache hit. History
reconstruction can differ from the previous wire request, another caller can
occupy the same model, and runner/options changes can cause preparation work.
Measure native prompt evaluation and first-token time before claiming a gain.
Streaming improves when speech can start, but does not remove prompt preparation.

The router's snapshot cache shares refreshes and defaults to 5 seconds fresh
and 300 seconds retention from the build; both windows are configurable.
Configuration and pin/preference changes invalidate it. Exact-artifact routing
does not use stale views. Live
admission, workload claims and runtime coordination remain authoritative; a
cached routing snapshot is not permission to dispatch.

## Voice workshop

Workshop → Voice workshop (`/voice-lab`) brings microphone/STT tests, full TTS
previews, replay, measurements and advanced listening preferences into one place.
Its studio view follows capture, recognition, conversation and playback; STT-only
tests mark the conversation step outside the test. The signal history plots
observed microphone levels, while detailed receipts expand on demand. Playback
scheduling, completion and interruption remain distinct. TTS example text follows
the selected test language, including natural speech and number presets. The
French number preset includes a negative temperature and wind speed. The
English shortcut selects English for that test without saving a conversation
preference. Custom text is a separate in-memory draft per language while the
workshop is open. Selecting a preset replaces only that language’s draft; no
translation, storage or synthesis request runs on a language change.
Empty or whitespace-only text cannot start a TTS preview. If speech formatting
leaves no readable segment, the adapter refuses before closing capture or
opening playback. A failed STT capture shows an unavailable recognition state
and keeps its excerpt reviewable; words and duration from the previous success
are not attributed to it. A/B results belong to their excerpt and clear when it
expires, is erased or is replaced, and when capture resumes.
Playback controls stay disabled at rest. Stop replay affects only the playing
excerpt and retains it for another listen; resuming capture is explicit. Stop
reading cancels the current TTS preparation or playback. In attached diagnostics,
the voice control interrupts the conversation's speech while Main work continues.
Nestor opens that same component on its current conversation; Reading
opens it on its learning loop; Playground docks it, non-modal, beside its chat. Attached diagnostics keep that loop and its scope,
so opening them does not request another microphone. Their resume action resumes
the real conversation. Standalone tests create no business conversation, call no
brain or tools and perform no warmup on page load. Listening starts explicitly
and continues until Pause.

Replay remains browser RAM only: at most twenty seconds, erased after two
minutes, Pause or page exit. The explicit A/B action transcribes the same
unexpired raw excerpt twice with the chosen languages; it does not change a model
or VAD. Expected text is an unsaved diagnostic draft, not model training. Native
request IDs, declared processing times and actual playback receipts remain
separate from acoustic acceptance; missing phases stay absent.

Capture thresholds and timing preferences live per browser and per personal,
family, reading or Playground scope. Reference values remain unchanged until saved;
new microphone openings read them. Existing language/voice preference keys keep
their owners. Nestor presentation preferences are shared by personal and family
Nestor on that browser, which the workshop discloses. A separate personality
voice edit uses the existing PromptConfig owner and applies beyond one browser.
Service model/VAD settings are a read-only, whitelisted projection; changing them
still requires operator delivery. Device acceptance and the persona diagnostic
page live under `/voice-lab/devices` and `/voice-lab/personas`, with redirects
from their older URLs. The historical Surface receipt keeps its existing owner.

An explicitly chosen microphone stays selected when device discovery no longer
finds it. The workshop marks it unavailable; saving other settings preserves
that choice. Capture explains how to reconnect it or deliberately choose and
save another microphone (including the system default), then Resume. It never
retries a failed selection with a different microphone automatically.

## Playground voice

Playground's Voice button runs the same browser loop over the ordinary
Playground turn: the selected routing mode, host, exact model, persona and
growing history apply unchanged, and the transcribed text and the reply persist
like typed turns. It is hands-free: the loop detects the end of each sentence
and listens again after each reply until Pause. Spoken turns use the chat model. RAG and web search default to off. The
explicit source switch applies the chat controls to speech and allows a selected
OpenClaw agent to answer. Direct voice turns with a persona request a short
spoken answer followed by complete screen details. Persona None and native
agent turns keep their own instructions.

Playground, Personal and Family share Core's reply parser. When a screen
block opens, the browser can speak the preceding summary while the block is
still arriving. Playground streams the written answer to chat and sends the
spoken parts to the voice player. Explicit readings include the requested
details. Audio is never kept. Speaking over a reply stops its stream and
records a stopped turn.
Wake words do not apply. The persona's catalog voice speaks unless a
Playground voice is chosen in the workshop. Language, voice and capture stay
specific to Playground. **Interrompre en parlant**, below the chat microphone,
changes the interruption preference shared with Family and Personal in this
browser. The diagnostics button opens the workshop beside the chat, so
capture, recognition, reply and speech timings are read next to the context
counter. Voice stays hidden without a secure context or Core's voice scripts.

### Comparing a spoken follow-up

Open the comparison bench at `/playground#chatBench`. Use Playground to test
the selected model, instructions and chat sources. To test Family, open
**Voice profiles**, select **Family conversation** and open the conversation from the bench. Family then handles
the microphone, session history, context and allowed tools through its own
routes. Family's normal journal and tool actions apply. Voice settings refer
to the selected profile on this browser.

Playground, Household conversations and the standalone voice workshop send
their local STT and streaming TTS requests through the same browser transport.
The turn keeps the recognition mode and the speech provider or voice when the
service supplies that evidence. Opening a profile from the bench leaves the
microphone off. The bench pauses an active Playground microphone before the
transfer. The two tabs exchange bounded timing, equipment and execution
metadata for the linked test. Transcripts and tool results stay with their
conversation. The reply kind identifies acknowledgments and service notices
so that a short acknowledgment need not count as an answer.

For a repeatable comparison, introduce a fictional name, ask an unrelated
question, then refer back to the name without repeating it. Check the words
recognized and the answer along with the delay. Compare equivalent routes,
model settings, history and tools. A fast reply that loses the reference
does not pass the conversation check.

The voice loop marks when the speech endpoint was detected and how much
silence it waited. Its end-of-speech to first reply signal includes that
silence and the player's estimated output latency. Timings require the
corresponding browser callbacks. A microphone recording of the speaker is
needed to verify when the reply was audible in the room. The request-to-text
measurement helps isolate conversation latency. The STT processing time and
the wait for TTS response headers identify different parts of the same turn.

## Configuration owners and consumers

Voice settings keep their existing owners. Reusing the speech service alone
does not import a personality, browser preferences or a conversation policy.

| Choice | Canonical owner and application |
|---|---|
| Personality voice | Core's versioned `PromptConfig`, authored through Team and the Voice workshop. `persona-catalog.js` resolves the saved voice, the optional `HOUSEHOLD_PERSONA_VOICES` instance map and the shared catalog. Existing sessions retain their selected personality snapshot; server speech refreshes the instance map for each reply. |
| Explicit language, voice and capture choices | Browser storage, through the shared voice settings and presentation modules. Personal, family and reading capture scopes stay distinct; personal and family Nestor share presentation preferences on that browser. Clearing an explicit voice restores personality inheritance. |
| Recognition model and speech-service defaults | The speech service's external configuration and saved `/config` speech choices. `/api/voix/settings` exposes only a read-only projection of startup settings. Per-request synthesis choices and the service's `native_defaults` option are distinct contracts. |
| Speech upstream availability | Core uses `VOIX_BASE_URL`, optional general backup `VOIX_FALLBACK_URL` and optional recognition-only backup `VOIX_STT_FALLBACK_URL`. This selects a speech peer; it does not select a conversation model or grant browser speech fallback. |
| Conversation and reviewer models | Core routing and the selected native runtime's model policy. A voice choice does not change models, tools, memory, admission or fallback policy. |

Generic language profiles and the speech service's default voices are defaults
for their own callers, not additional personality catalogs. A consumer that
uses a Core personality resolves and sends its requested provider, language and
voice; a direct speech client does not acquire that personality implicitly.
Private service addresses, runtime configuration and installed voice assignments
remain instance data.

| Consumer | Shared behavior and boundary |
|---|---|
| Nestor and Family browser conversations | Core's shared capture/conversation loop, personality presentation, `/api/voix` transport and browser speech ladder. OpenClaw or Hermes supplies native execution when selected; the page still owns capture and playback. |
| Kids Room and Lecture | The shared loop and Nestor presentation, with their reading language/voice preferences and existing family contracts. |
| Hermes dashboard voice plugin | Reuses the Core Nestor catalog, personal browser preferences, `/api/voix` and speech ladder. Its half-duplex capture pauses during playback; the native terminal owns the chat and execution. The terminal's own `/voice` feature is a separate native audio path. See [the adapter](../integrations/hermes/dashboard-voice/README.md). |
| Telegram and other native channels | Their installed runtime owns channel capture, playback and voice configuration. This repository does not establish their installed STT/TTS providers or cloud policy. Calling VoiX `/v1` directly does not traverse Core's `/api/voix` proxy or the browser loop: Core's backup transport, personality inheritance, Stop handling and browser ladder are not implied. Qualify the actual adapter and configuration separately. |
| Direct speech-service clients | VoiX performs stateless transcription or synthesis with the supplied request choices and service defaults. It owns no microphone, conversation or playback. Its optional controls endpoint is distinct from ordinary transcription. See [the service contract](../integrations/voix/README.md). |

Browser speech fallback, Core's backup speech peer and a conversation-model
fallback are separate mechanisms. Sharing one of them does not enable the
others. The browser ladder below describes presentation only; it does not
authorize a reduced-capability conversation brain.

A distinct `VOIX_STT_FALLBACK_URL` takes precedence over the general backup
only for POST `/v1/audio/transcriptions` and `/v1/audio/transcriptions/controls`.
An empty value preserves the general routing policy. No health, warmup,
synthesis, catalog, player or session requests target this recognition peer.
Core tries the primary directly with an eight-second ceiling on that attempt.
A transport error, timeout or HTTP 502, 503 or 504 sends the same request body
to the peer once with the normal request timeout. Caller cancellation and 4xx
responses end the request. Only recognition is retried, never a conversation turn.

While recognition uses the peer, the Core instance checks the primary
`/health` in the background every 15 seconds, even when the room is silent.
Activity shares the same probe. Two consecutive successful checks with
recognition available stop the timer and restore the primary for new requests.
A transcription already on the peer finishes there. A GPU-only primary may
report recognition unavailable until its next successful decode. After two
consecutive checks confirming that GPU backoff expired and no retry is running,
Core lets one incoming utterance try the primary. Other requests stay on the
peer until the normal two availability checks succeed. Health checks never
load a model or initiate transcription. Extension clients check
for recovery only on demand. `GET /api/voix/upstream` reports
`stt.active`, `stt.primaryHealthy`, `stt.checkedAt`
and `stt.recoveryProbes` when configured. A peer reply carries
`X-Voix-Upstream: stt-fallback`. Household shows the recognition notice until
a later recognition reply uses the primary, even if synthesis is already primary.

`GET /api/voix/quiet` returns `{ "contract": "agentx.voice-quiet/v1", "quiet": true }`
only after a full minute without a transcription, synthesis or Family session
turn POST on this Core process. Startup, open requests and recent disconnects
keep it false. No audio or caller information is returned. A background worker
on a shared terminal must also check local activity and native admission.
An unavailable or stale signal should block new work. The signal does not
detect speech before upload or interrupt an already admitted job.

Nerve Center's Diagnostics also reports when recent Core voice and reviewer
calls share a configured model and endpoint with a recorded one-slot limit.
The read reuses the host-preferences observation; it starts no probe or model
call and changes no route. It requires enabled review preferences, simple fixed
targets (or an explicit reviewer model/host pair), successful `core-observed`
receipts for both consumers in the same space under the current routing version,
and a fresh online host observation. Receipts and the operator's recorded
`process-environment` or `startup-log` slot observation must be within fifteen
minutes; the UI shows their times and window. The architecture-derived slot
hint alone, including `no_completion`, does not qualify that warning. Missing,
stale or native-channel evidence stays unknown. Different static targets alone
also leave runtime sharing unverified, without an absence-of-contention claim.
This diagnoses possible shared use, not measured latency or prompt-cache
loss; acoustic and native-runtime qualification remain separate.

## Shared speech behavior

Core owns the common browser capture/conversation/playback loop and server-side
VoiX transport, synthesis validation, deadlines and stream forwarding. Household
composes these with its session adapters. Native devices retain their
own capture and playback qualification.

Nonempty recognized speech, including short numbers, greetings and thanks,
remains conversation input after the normal wake and control checks. There is
no phrase blacklist: speech detection rejects audio without detected speech;
text alone does not establish an acoustic hallucination. Browser voice choices
inherit the current persona voice until a person explicitly selects an override;
clearing that override restores inheritance.

Speech health reports recognition routing availability separately from overall
service degradation. GPU backoff with CPU fallback disabled reports
`recognition.available: false`; it does not claim that CPU recognition is ready.
Reachability does not certify synthesis, loaded models or acoustic quality.

Standalone spoken controls (`stop`, `stop talking`, `arrête`, `arrête de parler`,
`arrête-toi`, `tais-toi`, `silence`, optionally addressed to Nestor) share complete
utterance examples across the browser and CPU detector. Mixed commands such as
“stop et lis la suite” retain their request text; the CPU detector also requires
its existing word-confidence threshold. Grammar coverage is separate from
recognizer/model and microphone qualification. A spoken Stop cuts playback;
already accepted Main work belongs to Core and continues independently. Task
cancellation is a distinct command and requires its own execution receipt.

Playground, Family and Personal voice conversations listen for spoken Stop by
default while answering. They use the same microphone and playback controller.
The chat switch applies immediately to an open conversation and syncs across
open tabs. An existing Household choice takes precedence. A browser with
only a saved Playground choice keeps that choice. Chrome must
confirm echo cancellation on the active microphone. When either condition
prevents listening, Playground explains it during playback. Its active voice
button pauses the sound and microphone immediately.

The two Stop detectors serve different inputs. The optional Vosk adapter checks
uploaded audio before Whisper and returns a structured `control: stop` without
starting general transcription. The browser accepts that control, and also
checks complete recognized text when ordinary transcription or an explicitly
enabled browser recognizer supplies it. The browser loop applies the playback
interruption; the speech service does not own a playing conversation. Both
detectors are checked against
[`shared/voice-control-examples.json`](../shared/voice-control-examples.json);
sharing these examples does not make acoustic confidence and text matching the
same measurement.

Wake mode requires an interjection before Nestor (Hey/Eille/Heille/Hé/Eh/Oh/Ah/Yo,
including known name transcriptions). The call starts the utterance. Up to two
short hesitations can precede it, as in “Euh… Hey Nestor”. A repeated interjection
or hesitation can interrupt the call, as in “Hey, hey, Nestor”. Repeated calls
at the start count as one wake. If French recognition writes “Et Nestor” for
“Hé Nestor”, the exact name must lead straight into a request such as
“est-ce que tu peux me montrer une photo ?” or “pourrais-tu avancer ?”.
“Et Nestor” alone stays in standby. A name alone, a quoted call or an ordinary
sentence that mentions the call leaves standby active. Once activated, the
conversation stays open until Pause or an explicit sleep request. There is
no inactivity expiry. Family defaults to wake mode, Personal to open listening.
The browser preserves single digits, thanks and goodbye. It ignores isolated
subtitle credits (ST-501, Radio-Canada or a French “Sous-titres par” credit
with two capitalized names) before holding audio or interrupting a turn.
The raw recognition remains available for microphone review. Questions and
corrections about a named credit remain ordinary speech.

Tool-discovery activity (`tool_search`, `tool_describe`, `agents_list`) stays
silent for 15 seconds. If discovery is still the current activity, its notice
appears on screen and is offered to voice playback at most once per turn and
once every five minutes across turns on the mounted conversation page. A new
activity, reply text, completion, failure or interruption cancels a pending
notice; repeated discovery events do not restart its delay. Other useful tool
and team handoff notices retain their existing immediate behavior.

The loop speaks clauses and prepares at most one ahead. Timed holding phrases
are off by default in the loop: elapsed time is not evidence
of delegated work. An adapter may opt in with `holdingDelayMs`; available text
drops a phrase that has not started. Nestor's conversation page opts in at five
seconds after the request, the same way for the personal and Family spaces: he
says one short neutral phrase per turn, which never claims work. `holdingYieldsToNotice` keeps it silent once a notice was
spoken; a real consultation is still announced after it. `say_end` flushes the last clause before a
Household turn's remaining completion work. One selected language applies throughout a turn, including notices
and holding phrases. Nestor and Family browser conversations default to Quebec
French (`fr`, browser locale `fr-CA`); English requires an explicit selection.
Kids Room and Lecture share a browser-local language choice in the Voice workshop,
sent to recognition, each reply request and playback. A pending reply keeps the
language captured for that turn; replay retains the reply's selected language.
Saved automatic choices become French, while explicit English choices remain.
The browser sends its current choice with each turn, including resumed sessions,
and Core places that language directive outside the reference-data block. The
choice does not change the installed native model or context. A locale label
does not certify the synthesizer's accent; listening qualification is separate.

Household's ladder tries the explicit browser choice, the personality's effective
voice, its declared catalog fallback if present, an optional recording of the
exact Family maintenance notice, then the device voice. A voice
saved through Team outranks `HOUSEHOLD_PERSONA_VOICES`; that instance map otherwise
overrides the catalog default. Duplicate choices are skipped.
A rejected synthesis response advances to the next voice; a request exception
skips remaining server voices.

An installation can supply one WAV per supported language in Household's
public `sounds/` directory before Core starts. Use `noticeFile(language, text)`
in `maintenance-speech.js` with the matching `familyHandoff.maintenanceMessages`
entry. Only synthesize the supplied stock sentences. Never store personal audio
there. The Family page preloads each available file (up to 512 KiB) into memory
and uses it only for the exact text and language. Missing, stale or unavailable
files leave the usual device fallback in place. No recording is bundled.

A failure before audio is scheduled permits one clause retry, at most once per
turn, starting below the failed voice. A partially scheduled clause is terminal;
it is never repeated automatically. Explicit replay remains available. Invalid
requests and access refusals do not advance to another voice. Interruption cancels
playback and does not initiate fallback.
Exhausting a ladder can leave text unspoken while the complete result stays visible.

Kids Room and Lecture use the same hands-free conversation loop. Enable voice
once to grant microphone access, then address Nestor with Hey/Eille/Oh/Ah/Yo before
its name. Bare Nestor does not activate it; after activation short replies continue
until Pause. Pause or leaving the page closes capture. Stop interrupts speech,
including speech still being prepared. An already sent learning request may
settle and show its complete answer; a new request waits for that same request.
Packs, learning modes and family scopes remain owned by the page and Core.
Typed turns while listening use the same loop and do not schedule a second playback.
Screen blocks and complete replay text are retained on learning pages.

Conversation, jokes, stories and explanations stay fully spoken regardless of
length. Prose streams without waiting for a presentation threshold. A requested
long document or list uses a self-contained spoken summary and complete screen
blocks; a screen pointer alone is not an answer. Native Main results use the same
channels through derived speech, display and full-reading views, leaving the
canonical answer and delivery identity unchanged. Explicit reading and Listen
replay include all requested content in ordered synthesis segments, including
text blocks, table cells and fenced code. Secrets remain excluded from speech.
A completed summary is a presented result, not proof of complete reading.

Markdown web references in spoken prose become link cards, with the label as
their title and the complete URL retained. Streaming holds an unfinished label
or target so Markdown and addresses do not leak into speech. Explicit link
blocks also render Markdown labels as links; Famille retains its configured
plain-text or clickable-link setting. Fenced code stays literal.

The shared speech cleanup removes display markup while preserving prose and
emergency phone numbers; stored text stays unchanged. This contract needs
resource-line qualification: removing links or table-shaped lines can omit
information needed in the spoken reply.

### French numbers and measurements

Core prepares the same French wording for file synthesis, streaming and
browser speech. It reads a signed value such as \`−12,5 °C\` as « moins douze
virgule cinq degrés Celsius ». Either decimal separator works. Each fractional
digit is spoken, so \`0.05 mm\` keeps the zero after the decimal point. Common
symbols for distance, speed, mass, time, volume, temperature, pressure,
electricity and percentages expand with French agreement.

This conversion covers up to six whole-number digits and preserves identifiers
with leading zeros. A lone \`- 5 kg\` is a negative measurement. In a Markdown
list the dash followed by a space is a bullet, so write \`- -5 kg\` or use the
mathematical minus sign \`−\` for a negative item. The written answer retains
its original notation.

### Family waiting reactions

A Family voice turn on the AgentX engine may say one short fixed phrase before
its reply. It is off unless the instance sets
`HOUSEHOLD_FAMILY_WAITING_REACTIONS` to `on`; `observe` classifies and records
without saying anything. Unlike a timed holding phrase, a reaction answers what
the person said and is not evidence of work: its wording never reports work,
promises an outcome or gives Nestor feelings.

Core compares the embedding of the turn's words with the example phrases of
`core/surfaces/household/waiting-reactions.json`, through its own `embeddings`
route, while the turn's context is prepared. A category needs a minimum score
and a margin over the next one; categories without reactions (sensitive words,
action requests, greetings) stay silent. The choice has a 300 ms deadline and is
never retried; the example vectors are rebuilt when the embedding model
changes, and no reaction is offered until they exist. A turn the Family safety
check flags, or a typed, ephemeral, relayed, attached, read-aloud, picture,
page or work turn, never asks for one. A conversation gets at most one reaction
per 30 seconds and never the same phrase twice in a row.

The chosen phrase travels in the turn stream as a `reaction` event. The browser
loop gives it the holding phrase's slot and protections: reply text or a
service notice that arrives first replaces it, a late voice drops it, and its
words join echo rejection. Its line appears in the transcript, as an automatic
activity line, only once it is said. The model receives one sentence at the end
of the turn's selected context naming what was said; the stable prefix does not
change. The canonical turn keeps `waitingReaction` (mode, status, category,
score, margin, phrase, decision time) and no additional words heard;
`voiceTimings.holdingPhrase` and `holdingEnd` record when it played, and
`firstAudio` still names the reply. The shipped thresholds are starting values:
calibrate them in `observe` mode on real turns before turning the feature on.

## Requirements for a good spoken conversation

These are the product's acceptance targets. An instance qualifies them on its
own devices with the evidence listed in the next section; its measurements stay
outside Git.

**Experience, on real spoken turns**

| Requirement | Target |
|---|---|
| End of the person's speech to first reply audio, full native agent | median at most 3 s, 95th percentile at most 5 s |
| Same, direct Core lane (Family) | median at most 2 s |
| First turn of a conversation, against the turns that follow | at most 0.3 s slower |
| Silence without any signal while a reply is prepared | never more than 3 s |
| Turns the person interrupts | fewer than 10 % |
| Turns ended while the person was still speaking | fewer than 3 % (not measured yet) |
| Recognition on the owner's reference phrases | no worse than the qualified error rate |
| Spoken language and voice | one language per turn; the selected voice, or an audible fallback within 1 s |

The end of speech includes the endpoint's trailing silence (`silenceMs`), which
the timeline's marks do not.

**Resources the voice needs**

- The speech host keeps engines warmed on their configured devices. GPU
  recognition needs video-memory headroom beside resident language models and
  other CUDA consumers. CPU synthesis such as Pocket TTS needs CPU and RAM
  capacity; it does not require a second synthesis model in video memory.
  Qualify simultaneous use without changing installed residency or contexts.
- The spoken lane's model is resident and fully in video memory on the host
  configured for it. `voice_persona_chat` stays on that host: it never follows
  its model to another host, the speech host included. Another caller on the
  same model evicts its single prompt cache slot; either keep that lane for
  speech during use, or measure the evictions.
- Inference hosts run the same model runtime version. A version that adds a
  fixed load phase to each call shows in `loadMs`.

**Evidence and change**

- Every spoken turn records its timeline, its server phases and its model
  phases. A change to the voice path is kept only with a measurement before and
  after on comparable turns.
- A speech engine that fails during a turn follows the surface's declared
  fallback policy. Qualify transcription and synthesis separately on the
  configured peers. A recognition-only backup cannot provide synthesis or
  serve the audio player on a fresh page.

## Recovery on an unattended conversation page

The personal and family conversation pages remember an explicit microphone Pause
per space in this browser. Existing permission alone does not override that
choice after reload or when opening saved history. A deliberate Start/Resume
changes the choice back to on. Automatic opening still requires an already
granted permission; recovery never requests a new microphone stream.

These pages opt into bounded capture recovery. An over-budget continuous sound
is discarded without sending a partial conversation turn. Its sample buffers
are released, and the existing authorized stream waits for a contiguous quiet
interval using the configured threshold and ordinary end-silence duration.
No audio history, speculative recognition or repeated capture allocation grows
while this gate is waiting. Typing and playback transitions do not bypass it.
The interface reports this state, and Pause always closes the stream.

A transient recognition transport failure can rearm fresh listening on that same
stream after a bounded delay, at most twice until a successful recognition or
explicit Resume. It never replays the failed audio, creates another session or
resends a conversation request. An offline page waits for its online event;
there is no polling or transcription loop. Further failures retain the existing
explicit replay/resume path. Permission/device failures and response failures
still stop visibly and require a person to Resume; an uncertain request is never
retried automatically. Pause, teardown and a new session cancel pending recovery.

These states have French instructions on French conversation pages. Capture
limits, VAD settings, wake/open mode, fallback consent and camera behavior are
unchanged. Synthetic contracts do not establish acoustic accuracy or real-device
recovery; those remain part of device acceptance.

### Wake to the first conversation reply

On the normal Family and Personal voice pages, an addressed wake and question
in one utterance produces `voiceTimings.wake.mode=joined`. A wake on its own,
including a wake from the photo frame, binds to the next spoken question with
`mode=separate`. This duration includes the user's pause and question. Ordinary
follow-ups keep their existing turn timings. Pause, sleep, a new wake or device
recovery clears the old association. A wake without a question creates no turn.
The conversation pages also answer an isolated “Hey Nestor” with their short
spoken acknowledgement in open listening mode. The next question continues in
the same session. Both listening modes handle local controls before sending
an ordinary utterance to the selected agent.

A final wake by itself closes the idle photo frame. A wake followed by a
question in the same recording also closes the frame immediately, even when the
voice loop waits for a correction. “Hey Nestor, recule” and “Hey Nestor, avance”
still navigate the photos locally. Recognition previews cannot close the frame.

**Voice help / Aide vocale** in the conversation toolbar, the full-screen
question mark and “Hey Nestor, aide vocale” open the command list. Say
“Hey Nestor, ferme l’aide” or press Escape to close it. The list distinguishes
listening controls, the photo frame and the current illustration. Personal
also shows its screen commands, saved shortcuts and available agent handoffs.
These actions use the transcript without requesting a model reply. Speech
recognition still runs and an action may use a service such as image storage.

Say “Dors Nestor”, “Bonne nuit Nestor”, “Bye-bye Nestor”, “Ciao Nestor” or
“Au revoir Nestor” as a complete utterance to return to standby. The name may
come first (“Nestor, bonne nuit”), a short opener or a closing “merci” may
surround the farewell, and the name is accepted in the spellings recognition
writes after “Hey”. Both “Chao” and “Tchao” count as “Ciao”. French listening
also accepts the complete transcription “Dao Nestor” and the joined forms
“Dornistor” and “Dormistor” with no extra words. Automatic listening uses
the session’s default language for this rule. “Don Nestor” and “Donnestor”
can represent a person's name and leave the current listening state intact.
The microphone stays on and “Hey Nestor” resumes the conversation. This also
works from open listening without changing the saved preference.
Use Pause to turn the microphone off.
A longer question containing a farewell remains a normal request.

The origin is the browser's detection of sustained speech in the utterance
later recognized as the wake. It follows the microphone's onset threshold.
`onsetToRecognitionMs` measures when the browser accepted that transcript.
`onsetToEndpointMs` ends at the question's capture decision. For a separate
wake, `onsetToAckSignalScheduledMs` records the first nonzero acknowledgement
frame if the player reports it. Each offset uses the same page clock.

The history and journal expose `voiceTimings.wakeReply.ms` for an ordinary
conversation reply with both observations: `onsetToEndpointMs + firstSignalOutput`.
The player estimates the first nonzero output of the answer on the device.
Greetings, wake acknowledgements, wait notices, separate work acknowledgements
and guardian relays cannot supply this estimate. A client waiting for an
original request may read a receipt aloud. That receipt preserves the original
turn’s playback evidence. Missing onset or output, and
unclassified turns, retain a status without a duration. A listener is needed
to establish the first word heard and whether it answered the question.

`boundary.reason` reports `silence`, `soft_tail_limit` or `transient_tail_limit`. The field `sinceFullLevelMs`
counts samples since speech last crossed the onset threshold. `silenceMs`
counts consecutive samples since the last detected speech, including softer
syllables. With pulsing noise those two durations can diverge.

## Recognition while the person speaks

After speech starts, the browser also listens for quieter syllables above the
recent room noise. A softer ending after a pause can supersede an early
transcription before the request reaches the conversation. After the last
block at the onset level, quieter sound may extend capture by up to one
extra silence window. This bounds the delay in a room with pulsing noise.

During progressive recognition, after a pause of at least 160 ms, a short
impact above the threshold still invalidates the previous transcript. A new
run of speech lasting 80 ms (or the configured shorter onset) resets the
silence window. A transient cutoff requires at least 120 ms of quiet at
the end. The whole clip stays available for recognition. For this boundary,
`sinceSustainedMs` measures the time since the last sustained sound.

Family shows a provisional caption for an addressed or open conversation
as local recognition returns. This text is never submitted to Core as a
message. Only the final recognition can wake Nestor or execute a command.

Family reports `voiceTimings.transcriptTiming` when the browser observed a
speech onset for the recorded utterance. All offsets here start at that
detector event, including on a follow-up after a separate wake word.
`onsetToDraftMs` ends at the first provisional caption written to the page.
It stays absent if none was observed. `onsetToEndpointMs` ends at the origin
of the turn timeline. `onsetToFinalMs` ends after inserting the final user
message, including any time spent resolving the turn. The browser sends
only durations. These events establish DOM updates. Screen paint and
the acoustic boundaries of the spoken words remain unmeasured.

During playback, the echo check compares recognized words with clauses that
have reached the player. A short fragment such as “le train ou le bateau” can
match playback verbatim. A correction such as “le bateau, pas le train” remains
a user turn. Across five or more words, the comparison tolerates a hesitation
or a plural determiner heard as “les” when the other words match in order.

Local progressive recognition offers up to eight whole-prefix snapshots per
utterance. Rolling previews occur at least two seconds apart in the first
15 seconds. Pauses of 200 ms also spend this budget. After 15 seconds only
one more pause may use the remaining budget, through 45 seconds. The browser
checks the limits before copying samples, regardless of decoder speed.

While waiting for a wake word, Family skips rolling previews when pause
previews are available. It waits for 200 ms of silence before requesting
the first preview. If speech resumes, one more preview may start after
500 ms of silence. This can delay the first provisional caption during
uninterrupted speech. Other surfaces can still preview at two seconds
before the first pause. Open follow-ups use the ordinary budget. Every utterance retains the complete recording up to
the upload ceiling. If no preview covers the last word, the browser sends
the full recording at the configured end of turn (one second by default).

During an active French Family exchange in bilingual mode, the browser
can check a short preview against the full recording once. This applies
after activation or after an answer in open listening. It skips standby,
interruptions, pending repairs, explicit language choices and Personal
listening. The preview must cover the final speech and last at most two
seconds. The second request uses local French transcription with a
1.2-second deadline. It cannot start browser dictation.

* A weak English detection can yield to a short French follow-up such as
  “Et après ?” or “Et le lendemain ?”. Recognizable questions, controls,
  spoken numbers such as “forty-two” and complete English answers such
  as “sure” or “not yet” keep their first transcription without a retry.
  A follow-up check cannot introduce a command.
* If a French preview contains only the name, standby requires a separate
  full transcription of the verb followed by the name. A bare or repeated
  name never counts as the command.

The result used by the conversation supplies the recognition identifier,
mode and byte counts. On a timeout, failure or inconclusive result, the
preview stands. Pausing cancels the check. The
[paired evaluation](AUTORESEARCH.md#compare-paired-french-transcriptions)
measures changes in word errors. Check standby decisions separately on
the same recordings with both versions of the control parser.

For normal French Family listening with the default 1,000 ms pause, an
existing local preview of the **current silent pause** can adjust the end
of speech. Certain short information questions can end after 650 ms of
continuous silence once recognition has returned. In an active French
Family exchange, this includes complete follow-ups such as “Et après ?”
or “Et le lendemain ?”. This shorter wait needs a single confident French
segment of at most two seconds, a recognized question form and a final
question mark. It uses the same preview as the full wait. In open listening
this rule starts only after the first answer. With a wake word it applies
after activation. A bare conjunction keeps the existing pause rules.

An unfinished phrase or
trailing hesitation such as “euh…” can wait up to 1,400 ms. A short
location fragment like “C’était au parc.” gets the same margin because
recognition may finish a partial word and insert a period. This may also
delay a genuinely complete short statement by 400 ms. The soft tail
allowance grows by at most 400 ms. Resumed speech invalidates the hint and
the transcript together. After a pause of at least 400 ms followed by more
speech, the same utterance keeps at least the normal silence target.

The decision uses no additional recognition request. It never runs an
action from a draft. An unaddressed voice in standby, a wake alone,
a pending correction, interruption during playback, Personal listening
and non-default end-silence settings keep their existing behavior. A speaker
can still continue after a seemingly complete question. Set a longer fixed
pause in the voice settings if that happens often. The timings show the
actual silence measured in audio frames, including rounding.

Only one speculative HTTP recognition runs, with the latest pending snapshot
replacing older waiting audio. Resumed speech invalidates its coverage without
starting a parallel replacement decoder. A snapshot is reusable only if it
covers the final detected speech; its text never starts a conversation or tool
before turn completion. Failures fall through to the complete recording. Stop
and interruption detection retain their separate control path. Ending capture
cancels active and waiting speculation.

Core logs a `VoiX transcription burst` summary when a 60-second window
starting on the first nonempty upload reaches 12 uploads or 16 MiB. These
are upload counts, including previews reused at the end of a turn. The
browser's `X-AgentX-Recognition` label is a diagnostic hint only. Unknown
and missing labels count as `other`. The independent Family device count
covers requests bearing the Family restriction. No audio, words, raw
labels or device identifiers enter the summary. It never changes
admission, the quiet signal or failover.

The speech worker releases each generated prefix immediately and retains only
forty milliseconds for its final fade, rather than waiting for the next complete
model chunk. Lead-in protection, final silence, complete sample totals and native
cancellation remain part of the audio contract.

## Measure the path that the person experiences

| Evidence | Measures | Limitation |
|---|---|---|
| `InferenceLog.durationMs` | Core wall clock, including routing and queueing | Not acoustic response time |
| `loadMs`, `promptEvalMs`, `evalMs` | Native Ollama phases converted to milliseconds | Absent when the provider/path does not report them |
| `firstTokenMs` | Dispatch to the first streamed content, thinking or tool-call frame | Not necessarily visible reply text or audible speech |
| `admissionWaitMs`, `hostGateWaitMs`, `retry` | Waits before Ollama received the call: runtime admission, Core's host gate, and retries with their backoff | Absent on rows recorded before they existed; Ollama's internal queue is not reported separately |
| `promptPrefix.divergence` | First structural change between observed agent calls on the same host/model | Hashes/counts, not token-level cache evidence; unobserved callers can interfere |
| Household `voiceTimings` | Browser endpoint decision to transcription, request, reply text, holding and playback requested (`firstAudio`, legacy name); first frame scheduled and first non-silent frame scheduled are separate player callbacks. Also the trailing silence waited (`silenceMs`), clip length (`audioMs`) and service recognition time (`sttServer`) | A nonzero sample distinguishes a signal frame from padding; it does not identify speech. Marks start after trailing silence and do not attest acoustic output |
| Household `serverTimings` | From the turn request: context prepared, answer back; for a native agent run, gateway accepted, run created, generation or tool started, stream ended, final answer read | Server clock only; a deterministic reply has none, the direct lane has no run steps |
| Household `phaseEvidence` | Qualifies the existing canonical turn timelines: input channel, selected backend, observed execution source, reported provider/model/run identity, conversation reply, work acknowledgment or explicit guardian relay | A selected backend does not attest native execution. A conversation reply or acknowledgment is not a verified business result or acoustic evidence |
| Device acceptance | Actual capture, interruption, reconnect and audible reply | Must be checked on the intended device |

`firstFrameScheduled` is the first successful player scheduling callback;
`firstSignalScheduled` is the first such PCM frame containing a nonzero sample.
Silent padding can establish the former without the latter. A browser speech
engine's start event provides scheduling evidence only, because its PCM is not
available to this player. None of these marks proves a first audible word.

Household also records `voiceTimings.playbackCounts` on the same turn in
history and the journal. Each reply segment contributes to `replySegments`
once when the player schedules its first nonzero PCM frame. Service notices
contribute separately to `noticeSegments`. The first reply signal sends a
snapshot. Use the final receipt for totals, including interrupted turns.
Silent padding, synthesis attempts, wake acknowledgments, holding phrases,
sound clips and the browser speech engine contribute no signal count.
The block stays absent on older receipts and when no such signal is observed.

`repeatedReplySegments` counts each consecutive identical reply segment after
the first. The browser compares the text sent for synthesis after collapsing
whitespace, preserving case and punctuation. At least five space-separated
words containing letters or digits are required. A shorter segment, another
reply or a service notice breaks the sequence. Only counters leave this
comparison, with no text or fingerprint. Each category tracks at most 4,096
segments per turn. A repeat can be intentional. Zero repeats cannot exclude
audio replay within one segment, a repeated sequence of different segments
or sound from another tab or device.

Unreported phases stay absent rather than becoming zero. Prefix observations
apply to instrumented OpenClaw/Hermes calls; they are not universal direct-lane
traces. Household persists timing by the browser's turn id within its session.

New completed Household turns retain `phaseEvidence` in that same audit and
response. `consumer: household` identifies the composing surface, with its pack;
it is not an authenticated caller or proof of a native runtime's installed tools.
`inputChannel` is browser-reported and describes the submitted request: reading a typed answer aloud does
not make it microphone capture. The selected backend and Core-observed execution
source remain separate. Provider, model and run ID come only from returned
metadata as runtime-declared identity, including on the direct lane; aliases remain
aliases, and missing identity stays absent. Only bounded identity tags are kept;
connection URLs, objects and credential-shaped values are excluded. Historical and early-cancelled turns
without that evidence receive no inferred qualification.

`serverTimings.agent.firstDelta` retains the native client's first text delta
forwarded to the presentation parser when reported by the explicit streaming
relay. It can contain a routing prefix before visible reply text; it is separate
from the browser's `voiceTimings.firstDelta`. Generation events, reasoning, tool
events and first-token timings do not substitute for either observation.

Hermes measures `agent.accepted` when its run ID arrives. On Family turns
`agent.generating` marks the first nonblank text from the local provider.
`agent.firstDelta` marks the first nonblank reply fragment forwarded from
the native message stream. Confirmed interim commentary, a suffix available
only in the final receipt and replay of an earlier receipt cannot establish
that mark. Compare like turns using `voiceTimings.firstDelta` minus
`voiceTimings.requestSent` after checking that the browser received an
actual reply delta. Report `serverTimings.prepared` separately. It marks
dispatch readiness. On an overlapping Family turn, local selection may
still be in progress at that point.

The outer server marks start at the turn request, agent marks at the native
request, and voice marks at the browser's endpoint decision. Server and agent
offsets are Core-observed on the Core clock; voice offsets are browser-reported
on the browser-local clock. These origins are labelled in `phaseEvidence.clocks`;
they are definitions for available marks, not evidence that missing phases ran.
No cross-origin or remote-clock subtraction establishes an end-to-end delay.

`responseKind: conversation_reply` is the normal Nestor response. An explicit
guardian disposition qualifies a `guardian_relay`; it does not select a guardian
or change routing. A `core.conversation-works` response is a
`work_acknowledgment`, including when it announces a ready result. Its work ID
links to the existing canonical acceptance, verified result and delivery events.
The journal labels its first words and playback request as acknowledgment or
relay evidence. Work acceptance, verified result, display, scheduled playback
and completed playback retain their separate work/delivery receipts. Neither
that announcement nor browser scheduling proves the result was heard. Reposting
browser timings updates only those timings; it creates no new work or playback.

The browser also records first speakable clause, speech request dispatch, speech
response headers, first response bytes and an estimated first nonzero output
sample. The estimate includes in-frame silence, playback speed, queued audio and
browser-reported base/output latency. These are browser observations, not isolated
GPU durations or acoustic arrival. Missing values remain unknown. The workflow
view separates these intervals and includes endpoint silence in the reply estimate;
holding announcements never complete that timer. Browser timing uses a monotonic
clock when available.

When the recognizer reports it, Household also keeps `voiceTimings.recognition`
on that same canonical turn: the native request ID, requested/decoded languages
and their source, upload/VAD durations (including VAD padding), lock wait and
processing durations, numerical decoder diagnostics, early/complete mode and
submitted/full-capture byte counts. Log and receipts restores these after reload.
Core accepts only bounded scalar fields; audio, prompts, additional transcript
copies, model paths and arbitrary upstream data are excluded. The existing
ephemeral audio replay keeps its own lifetime. These browser-reported diagnostics
correlate a turn with speech-service lifecycle logs; they do not authenticate the
recognizer or establish word accuracy. Missing evidence stays absent, including
on older services and browser recognition fallback.

For a performance comparison, keep model, routed task, context/options, voice,
device and admission conditions comparable. Separate consecutive warm turns
from cold starts, pauses and competing callers. Report sample counts, missing
phase coverage, interruptions/failures and medians plus a tail percentile.
Measure first **reply** audio separately from holding audio, and do not add
unmeasured STT or playback assumptions to a server duration as a measured total.

Offline delegation qualification goes through Core admission and a pinned model,
waits for busy admission and never repeats an uncertain dispatched request.
Reports require a new private directory outside every Git checkout. The gate is
at most 5% missed delegations and 15% unnecessary delegations. Recorded tool use
is a weak label: review disagreement examples against what the request actually
required before authorizing the production lane.

Code/tests, containers, deployment and real-device acceptance remain separate.
A passing unit suite does not qualify microphones, mobile permissions, LAN
access, backup speech readiness or French Canadian speech quality.

## Implementation entry points

- [Household personality catalog](../core/surfaces/household/personas.json)
- [Versioned personality authoring](../core/src/services/personaCatalog.js)
- [Agent/personality binding](../core/surfaces/household/persona-selection.js)
- [Native conversation instructions](../core/surfaces/household/conversation-agent.js)
- [Family temperament](../core/surfaces/household/family-context.js)
- [Browser personality/voice presentation](../core/surfaces/household/public/persona-presentation.js)
- [Offline delegation definition](../core/surfaces/household/voice-lane.js)
- [Offline replay](../core/scripts/voice-lane-replay.js)
- [Shared browser voice](../core/public/js/voice/)
- [Shared voice services](../core/src/services/voice/)
- [Routing snapshot cache](../core/src/services/routing/routingSnapshotCache.js)

Long requested readings use lossless ordered synthesis segments and remain
interruptible. Normal long replies keep their full screen content with a brief
spoken introduction; an explicit reading request overrides short spoken guidance
and list summarization. Screen blocks and spoken projection are not silently
clipped. Household accepts spoken reply records up to 50,000 UTF-16 units and
refuses an oversized record explicitly; other surface turn bounds remain intact.
Core synthesis similarly rejects requests beyond its 50,000-unit boundary rather
than shortening them. Browser segmentation keeps each request within 4,000 units.

Microphone captures that do not submit a Core request are kept apart from the
conversation turns in the workflow view. Stop, activation, empty transcription
and rejected ambient speech have their own local labels; they never invent a
Guardian/Main run. Work polling continues during result playback. Audio frame
scheduling and nonzero-signal scheduling are distinct browser observations.

Pocket workers declare the language of their loaded model in health. A French
worker is not advertised or dispatched as English; missing language evidence is
unavailable rather than guessed. Household can use an explicitly matching English
browser voice through its existing final fallback. For either supported language,
the picker prefers installed voices. It prioritizes those labelled Natural,
Neural, Enhanced, Premium or Piper, then the exact locale within the preferred
group. A basic installed voice remains available if it is the only local option.
When no local voice matches, a matching network voice remains
eligible only if the caller allows it. Voice discovery waits briefly
for Chrome and cancellation also cancels that wait. Fluency and speaker delivery
still require device acceptance. Deploy the speech service and worker together
before relying on these capabilities in a new Core build.


### Sound playback and spoken repairs

On a personal AgentX or Hermes turn with a browser clip player, Core can select a
recording directly for a short command naming one animal. Other phrasings
leave the choice to the model through the shared `get_sound` tool. The model
can look up a clip without playing it. Only a successful playback request
bound to the current turn can attach a clip through the tool. This grant
does not include the other Family tools.

A local Family or Reader turn can use `get_sound` when the instance enables
it and the client advertises clip playback. The model chooses whether to ask
for a recording. Core verifies that the catalog file exists and binds at most
one selection to that turn. The browser finishes the spoken reply, plays the
verified clip, then resumes listening. Its playback events record what played.
A retry with the same browser turn ID can recover the saved conversation.
Direct sound buttons continue to play the selected recording.

Family idea, reminder and memory writes require a direct request. Matching accepts
spoken forms such as “Tu peux-tu me rappeler de prendre mes mitaines?” and keeps the
original wording in the record. A quoted or negated command stays in the conversation.
The assistant may confirm a reminder was saved for parent review once that write
succeeds. Scheduling a notification requires its own evidence.

Explicit spoken corrections can group up to four fragments (800 characters)
after 700 ms of quiet. Ordinary yes/no replies keep their immediate path. Speech
suspends the quiet timer; after five seconds the text-only correction is carried
for at most 30 seconds rather than dispatched over speech. Pause, Stop, session
changes and capture/STT recovery clear pending repairs. Contextual repairs can
reference one bounded subject (800 characters) from the same Family session's
last eight turns within two minutes; the normal dialogue window stays bounded.

Browser timing receipts distinguish `completed`, `user_paused`, `interrupted`
and `playback_error`, retain a bounded stop reason, and record clip request,
scheduling and end observations. Legacy `failed` receipts remain readable.
A browser scheduling observation does not establish acoustic arrival. Pause
remains immediate and the persisted microphone-off choice survives reload.


### Family pages, clock and speech projection

Family page requests use the configured family catalogue and the person's
explicit request. A short unfulfilled request can be continued by an affirmative
reply in the same session within two minutes. Negated requests, narrative
mentions and unrelated topics cannot select a page. Unknown destinations never
fall back to the ecosystem tour. Page identities and labels come from the
catalogue; compound requests retain inference for the additional content.
Screen opening is distinguished from physical home control while preserving
all other child safety flags and the existing authorization boundaries.

`kids-tasks` opens the read-only `/kid` page beside Nestor or Famille for
direct questions about the children's schedule, including a request for a
list. Core opens the page on these turns before inference, including when
personal Hermes is in explicit-input mode. The Family menu also offers
**Tâches des enfants**. The task document reads only
existing profile and chore GET endpoints, asks the person to choose a profile,
and creates no conversation or microphone stream. Changing profiles clears
previous tasks and invalidates pending reads. The embedded page clears the
profile when the board is closed or covered by the full-screen avatar or idle
photos. Tomorrow uses the server's household calendar day. Partial
lists remain labelled; future recurring occurrences are not invented. This UI
adds no new grant and is not a new server authorization boundary for existing
Family APIs.

Each Family turn receives a dated clock observation in the existing planning
timezone, with the canonical household fallback and explicit UTC offset. French
speech projects supported date/time notation into words without changing the
stored reply or calendar values; filenames, paths, codes and URLs stay exact.
The echo comparison uses the projected spoken text. Family name and voice stay
selected while the adult temperament is omitted from its instructions. The
catalogue can play available clips; no missing-sound acquisition queue is added.
These text and browser checks do not establish acoustic acceptance or repair an
unproven truncation of the final phonemes.
