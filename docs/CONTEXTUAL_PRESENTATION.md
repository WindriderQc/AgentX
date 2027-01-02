# Local collaboration alongside Hermes

Hermes remains the principal conversation and keeps its native tools.
**Affichage contextuel** starts unchecked on each browser visit. In active,
retained personal Hermes conversations using Main (or no explicit agent)
with automatic context intake enabled, the switch starts the local collaborator
and the contextual illustration sampler. The collaborator chooses catalogue views, lists and notes, reads
sourced internal excerpts and can present a proposal for human review.
`HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY=true` skips this intake for Hermes.
Family, ephemeral and LLMx sessions use their own conversation paths.
[Native input policy](HERMES_CONVERSATION.md#send-only-the-current-household-input-to-native-engines)

```mermaid
flowchart LR
  Person <--> Hermes
  Hermes <--> Core[Core tools and canonical conversation]
  Core --> Local[Local contextual collaborator]
  Local --> Workspace[Selected content and 3D workspace]
  Memory[Existing Core memory search] --> Local
  Workspace -->|Validated current observation| Local
  Local -->|Sourced context read| Hermes
  Person -->|Select, pin, review in owning UI| Workspace
```

## Explicit-input layout

The diagram above describes enriched conversations. With
`HOUSEHOLD_NATIVE_EXPLICIT_INPUT_ONLY=true`, the same opt-in switch
enables a separate deterministic path for retained Main personal Hermes
voice turns only. The full collaborator, memory research, image sampler
and Hermes context reader receive no layout data. The protected-sources
local-only policy keeps the switch disabled. Eligible voice turns use a
fixed instruction to preserve supplied facts, apply only stated corrections,
respect limits and keep requested speech brief. This adds no second model
call or browser context. A model can still omit facts or add unsupported
details. Verify the spoken answer and the displayed content separately.

When a table card contains both prose and pipe tables, the browser renders
the surrounding text in order and preserves ambiguous input as plain text.
A pair of cards alone does not establish that the first contains a real
table. Check visible cells, intervening text and remaining list items.

1. The household turn handler binds the companion to the session and turn.
   Local input from the request is limited to eligibility, pin state and
   an explicit vertical arrangement cue such as “en dessous”.
2. On completion, Core checks the written source, revision, order and cards.
   The companion keeps bounded metadata and content fingerprints in memory.
   It groups two to six native text, list or table cards. A structural change
   or explicit stacking request schedules one decision on the next event
   loop turn. Otherwise a deterministic refresh suffices until three changed
   deliveries. A 30-second alternative is exercised only by the offline test.
   No periodic job, model, new text, domain action or persistence is involved.
3. The browser shows verified cards first. It accepts a proposal for at most
   3.5 seconds when the visible turn, session, revision, order, interaction
   and viewport still permit it. Manual selection and pinning win. A failed
   delivery marks the retained view stale. Disabling the switch restores
   native grouping and keeps the receipt checks.
4. The existing private companion GET accepts optional query parameters
   `id`, `revision` and `ordinal` (one-based). A valid current browser
   observation must match one unique committed flat bullet list. The returned
   reference identifies the source turn, block and position only. Missing,
   ambiguous, partial or obsolete evidence resolves to null. A domain reader
   must independently check any fact or action. No automatic “second one”
   resolution is added to the native prompt.

### Callers and regression coverage

| Component | Owner and verification |
| --- | --- |
| Native cards | Reply channels, written capture, household reply overview, content layouts and browser board. See `reply-overview.test.js` and `nestorContentJourney.cjs`. |
| Local layout | Persona turn publication, presentation companion, private observations and browser controller. See `local-layout.test.js`, `household-companion.test.js` and `node core/tests/browser/nestorLocalLayout.cjs`. |
| Enriched collaborator | Existing conversation inference task, memory search and contextual illustrations have separate controls and tests. Its six-decision cap is an upper bound. |
| OpenUI | Experiment review is an offline comparison. The product shell also consumes OpenUI layout metadata. Keep those dependencies and their tests separate from native layout decisions. |
| Specialist visuals | ArtX, GraphysX and image workshop retain their owning renderers. This path neither starts renders nor changes avatar audio timing. |

To roll back the layout change in a development branch, revert the offline
study that imports it first, then revert the layout commit. The transport
diagnostic remains independent. No data migration is required.

## Conversation and research

The collaborator receives the current request, public reply deltas, bounded
user/assistant history, the validated selected display and actual research
excerpts. It never receives the principal's system, guardian or execution
instructions as advisory data. Hidden reasoning, raw tool output and secret
blocks do not enter this channel. Models, task routes, pins and context-window
settings remain under the existing Core runtime authority.

The existing owner memory-search capability supplies up to three actual document
excerpts, with document/chunk identifiers, source, title, excerpt hash and an
observation time. It retains current-fact filtering, configured relevance floors
and native embedding admission. Missing source identity is rejected; identical
excerpts are deduplicated. No model-named filesystem path is opened and no web
research is duplicated. Hermes retains its own web tools.

Research runs independently of the principal and of visual decisions. Each turn
allows one initial read and at most one refinement for an exactly selected
entity; ambiguous scene candidates do not fan out into searches. Pending, empty,
unavailable and limited research remain explicit. Superseded reads settle through
their native owner and their old result is ignored.

The owner-only `collaboration_context` MCP tool reads one eligible session and
optionally an exact current turn. It returns selected context, sourced excerpts,
freshness and a prepared review, without starting research or inference. This
tool is absent from the shared and family memory buses. Core tells the principal
its session/turn reference in the ordinary selected context. Hermes can pull
new material during its native tool loop; the next ordinary turn also carries
its current selected context. One completed previous-request research result
remains in an explicitly labelled, expiring inbox so a follow-up can read it
while new research is pending. It is never inserted into the new visual decision
as current-topic evidence. This does not inject text into tokens a provider
has already generated or force Hermes to wait for research.

## Visual decisions and human priority

Visual decisions use the existing local conversation inference task, with native
admission and a structured JSON output schema. Core additionally checks exact
supporting quotes, catalogue identifiers, focus grammar, allowed fields and
inert block types. A relevant view can be selected without an explicit display
command. An already useful screen stays in place; no useful grounded information
means no new content. Native evidence choices are exact excerpts supplied by Core; a model does not
retype a quotation from memory. An explicitly empty display stays distinct from
unknown selection. A published valid proposal remains deliverable for its current
turn while reply deltas coalesce, including after a keep decision; a new user
turn or human pause invalidates it immediately. Readiness and the decision
compute phase are separate. Structural validity does not itself establish semantic
relevance: a real-model pilot must receive that separately.

A validated catalogue page remains useful when its optional native focus is
unsupported: Core omits that focus and displays the general view with an explicit
limit. Unknown fields, URLs and unvalidated pages still fail. A requested or
omitted focus never substitutes for the component's actual post-render receipt.
Use the registered `kids-tasks` page for the children's chores. The page reads
the household schedule with an explicit profile selection.

There is one decision inference in flight and one latest pending frame per
session. Deltas coalesce; six calls per turn, 32 active contexts and a five-minute
inactivity TTL bound the work. A superseded admitted inference is allowed to
settle; its old output cannot replace the current topic. Principal progress never
awaits it. GET polling invokes no model. Unavailable local work leaves the
conversation usable and is shown explicitly.

Manual selection, closing, pinning and explicit principal displays pause automatic
replacement. Gestures inside the current same-origin 3D frame also take priority.
Pinning keeps that visual priority across turns while research and current
observations remain available. Deletion, browser reset and expiry drop the
advisory state; a restart resumes no work. Advisory excerpts are volatile Core
context, not another transcript, personal memory or task registry.

### Contextual illustrations

The image frame has its own sampler under the same switch. Core reads a
configurable window of six to eight completed user and assistant exchanges
from the current conversation. A local decision returns `keep` or a new
topic and scene. Core validates the shape and bounds of the proposal before
submitting a render through the existing Image Workshop. The browser polls
for that operation alongside the card suggestion. The principal turn can
finish while the image runs.

**Réglages des images** controls the prompt, exchange count, interval and
resolution. The selected prompt asks for a scene without private details.
The owning image operation provides the render and restoration receipts.
ArtX standby painting uses a separate path that animates an existing picture.
[Local images](LOCAL_IMAGES.md) · [ArtX](ARTX.md)

## Live display and 3D

The browser publishes only the selected presentation through the existing
`presentationEvidence` validator, bound to session, turn and a monotonic client
sequence. Old turns and repeated sequences cannot replace current context.
External frames expose no arbitrary DOM text, fields or control capability.
The actual component's post-render observation remains distinct from a requested
focus and from verified domain state.

The ecosystem view exposes a typed presentation-only control over its existing
`play` grammar. The collaborator can change its tour/node focus in the retained
frame without reloading it. Core uses the rendered GraphysX observation for the
result, not the request acknowledgement. This is view control, not arbitrary
scene code, live inventory verification or terminal/network execution. New
views use the same typed control and observation boundary.

## Proposals and effects

A `review` card contains a proposed plan and a validated owning catalogue UI.
It states that no send, delete or change has occurred. **Vérifier dans l’outil**
opens that interface only after a human click; the person acts through its
existing controls, concurrency checks and receipts. The collaborator has no
effect tools, credentials, execution grant or arbitrary navigation URL. A plan
never becomes a successful action receipt merely because it is displayed.

## Validation

CPU checks cover coalescing, stale frames and research, bounded sources and
budgets, source identity, expiry, pin/research independence and inert review
validation. HTTP/Mongo tests compose the actual Hermes turn handler, current
observation route and owner context reader with synthetic native transport.
Browser fixtures use the production workspace, controller and actual GraphysX
embed with synthetic decisions. They exercise retained-frame focus, sourced
context reads, user gestures, stale updates, manual/primary priority, failure,
review navigation and mobile presentation.

```bash
node --test core/surfaces/household/test/presentation-companion.test.js \
  core/surfaces/household/test/presentation-collaboration.test.js
npm test --prefix core -- --runInBand --runTestsByPath \
  tests/integration/household-companion.test.js \
  tests/integration/household-hermes.test.js tests/unit/mcpOwnerTools.test.js
GRAPHYSX_CHECKOUT=/path/to/built/GraphysX-Web \
COMPANION_REPORT_DIR=/path/outside/git \
node core/tests/browser/contextualCompanionJourney.cjs
```

Native acceptance is separate: queue it with every inference/embedding host it
can use, preserve the exact dispatch and release receipts, then verify cloud
principal identity, local decisions, actual sourced excerpts and context-tool
execution, rendered 3D focus, current-topic lists, human priority and a review
without domain effects. An unrelated suggestion fails acceptance. Do not replay
an uncertain request or claim latency, microphone/audio or device reception from
CPU fixtures.
