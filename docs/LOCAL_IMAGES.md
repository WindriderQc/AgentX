# Local image generation and editing

The full profile serves `/images` and `/api/images`. Core owns the requests,
GPU reservation, recovery journal and archived results. ComfyUI executes a
server-owned workflow on a local worker. The service is disabled until an
external worker manifest and `IMAGE_ARCHIVE_DIR` are configured.

One request can create an image or edit up to two PNG/JPEG references. The
browser offers a prompt, qualified profiles, resolution, progress, cancellation
and the original output. Core decodes, checks, archives and hashes the output.
The Workshop unlocks the result only when the operation is complete, the
archive is present and the runtime is restored. The archive may be part of
the household photo library. Human studio access follows the deployment's
trusted LAN boundary. Native agents retain their separate permission policies.

The Workshop starts with the brief, format and recipe. A new brief uses the
instance's general `defaultProfile` unless a configured `creationProfile`
covers its format and it has no references. **Quick sketch** selects the quick profile exposed
by `GET /api/images/status` when available. **Default recipe** returns to the
configured choice. The displayed licence is information from the profile.
The shortcuts change no deployment settings or permissions. **Lettering** and
**Edit** jump to their controls. **Review** shows the format and number of
references and leads to the final check. Only explicit creation starts a render.

Size choices show aspect, dimensions and pixel cost. Generic presets include
1024 × 576, 576 × 1024 and 768 × 768 within the selected limits. The menu uses
the recipe's published presets when available. Switching recipes keeps the
exact dimensions if possible, then the named aspect ratio, then the first
valid preset. A change in dimensions is announced. Reopening a valid previous
format can also restore dimensions outside the preset list. When reference
framing applies, the first image supplies the framing and the preset supplies
the target area. The result reports actual pixels.

**Refine my brief** optionally prepares a proposal with Hermes. Its own
optional instruction is independent of an unsent advice message. The proposal
appears beside the brief; applying it changes the text without starting a render.
The final composed prompt can be read before creation. A ready brief can create
directly without consulting Hermes.

**Text in the image** is unchecked for a new brief. Core appends a no-text
instruction to the renderer prompt while retaining the visual brief. Enabling it
offers **Hermes advises**, **One pass** and **Two passes**, plus exact labels
and optional placement descriptions. Automatic mode requires a reviewed Hermes
proposal before rendering. The adjacent advice button submits the current brief,
recipe, format, constraints and lettering choices; it starts no image. Hermes
proposes essential labels and a method with reasons, preserving supplied label
identities, spelling and nonempty placements. Applying the proposal fills these
controls. Changes to lettering choices invalidate a stale proposal.

One pass asks the image model to draw the exact words; spelling still needs
review. Rendering uses scene instructions without document headings, numbered
constraint lists or end markers. Only the requested inscriptions are quoted as
visible writing. Lettering mode comes first in the renderer prompt, before the
visual description, so a dense brief's title requests do not establish the
mode before the no-text rule. Two passes withhold both the label strings and
their caption-placement directions from the renderer. A short wordless-scene
instruction replaces the repeated title, signature and cartouche requests;
placements belong to browser typography. The adjacent two-pass guidance asks
for a pictorial brief and keeps titles, captions and signatures in the exact
text controls. Before opening the planned layers, review the raw image and
reject a background that contains writing.
The structured constraints, label spelling and placements remain in the recipe;
the visible preview and counter use the exact new renderer prompt. This reduces
instruction lettering; generation still requires visual review.

Historical rendering envelopes remain readable and exportable without rewriting
their graph. Stable request identities use their original serialization, so a
pre-fix action replays its saved operation rather than rendering again. Planning
keeps its separate 32,000-unit envelope; every new render remains within 8,000
UTF-16 units including all added instructions.

**Invitation · Été à Québec** prepares a French scene with an open horizontal
band across the middle third. Select 16:9 for a wide card. Applying this
starter selects two passes and preserves any existing labels, including
hidden drafts, and exact-text constraints. With no such text, it offers
“Été à Québec — 14 h 30” as an editable title. Check the wording and
time before creation. Only the visual description and scene rules go to
the renderer.

On a two-pass result, expand **Compose** and inspect the raw
image for stray writing and available space. **Reject this background** sets
aside the planned placement for this selection without deleting the archive
or requesting another render. To proceed, choose **Background ready · place
exact text**. The editor verifies the original and opens the exact labels,
including protected text, as provisional layers. The sample invitation title
starts centered. Review placement and spelling before download.

The preview warns about possible clipping, contrast below 4.5:1 on solid
label backgrounds and signs of fallback fonts. Review transparent labels,
accented glyphs and line breaks visually. A font substitution check cannot
verify every glyph. Enter sets explicit line breaks shared by PNG, SVG and
the JSON project. Proofreading checks reset on edits and remain local to
the editor. Exports stay available with warnings. The browser handles
typography without inference. Hermes receives no rendered image. Manual
one- and two-pass preparation work when Hermes is unavailable.

The closed `textPolicy` snapshot contains version 1, enabled, strategy and labels
with id, text and placement. It allows 20 labels, 300 Unicode characters per
text, 240 per placement and 4,000 overall. `textPlan` adds the resolved strategy
and a bounded explanation. Core validates both; choices, exact labels and the
visual brief survive request identity, draft restoration, details and recipe
export. Disabled text conflicts with explicit exact-text constraints and asks
the user to enable text or remove those constraints.

Refinement preserves the explicitly selected recipe and dimensions. A proposal
that changes them is refused with a French explanation beside the brief; the
terminal state replaces the working message. **Retry the refinement** starts a new
consultation with the current brief and settings after a confirmed failure. A
renderable brief also offers a link to creation review. A long brief stays intact
and still needs a valid shortened proposal or an edit before rendering. Neither
recovery action automatically starts an image or repeats a model call.
After reloading, an empty draft can recover the failed consultation's original
brief and protected constraints from Core without inference. It does not recover
uploaded references or overwrite a nonempty draft; review settings and references
before retrying or rendering.

The secondary, collapsed **Advice and questions with imageX** panel retains chat,
operational events, routing facts and read-only profile files. Links from the
brief and historical collaboration receipts open it. Result text tools appear
with an archived image; JSON text projects can also reopen before a result exists.
Parent comparison and protected composition appear when the selected result has
a verified archived parent. The composition sketch stays with creation references.
Core retains the canonical `image-workshop` conversation and keeps gateway
credentials server-side. Advice sends text and current recipe evidence. The
explicit **Inspect selected references** action also resolves the displayed
ordered set through Core. AgentX checks vision support on the exact host
and model behind `agentx-primary` and runs one admitted, tool-free analysis
before Hermes advice. Hermes receives the verified analysis and source hashes.
The pixels remain on the local vision path. Image text is untrusted evidence.
Inspection availability requires a v2 reader and a pin that confirms vision.
Capacity is checked at admission. A successful text consultation alone cannot
confirm reference inspection.

The set contains at most two images, ordered parent, uploaded working copies,
then composition sketch. Uploads use one cached browser JPEG working copy for
both inspection and rendering; Core retains the original separately and records
both digests and the working-copy transformation. Working copies are scoped
conversation attachments, at most 2 MiB each; selected parents must belong to the
human Atelier library, be completed/restored and pass the verified archive read.
Inspection refuses more than 3 MiB in aggregate without resizing, dropping a
reference or shortening the draft. Text-only advice remains an explicit choice.

Core records the inspection request identity and session key before
analysis dispatch. The accepted turn and an absent-session-fence condition commit
atomically; dispatch and clearing match the exact saved owner, request and stage,
so concurrent Core acceptances and late responses cannot replace that fence.
Core validates the target, terminal answer and acknowledged release before
issuing a v2 receipt. Its request and run IDs match the correlation and work
item IDs in local inference telemetry. Old v1 evidence retains its original
source. Cancellation alone proves no native
termination or resource release. Lost responses and restarted in-flight analyses
remain unknown and fenced against another inspection in that conversation until
the native owner reconciles the saved identity. Retries with the same turn ID
observe the saved turn and never dispatch again. A new explicit text-only
consultation may proceed without clearing that fence. The console shows the
ordered input hashes, state and available native receipt, excluding raw pixels,
archive paths and tool payloads.
The existing session-turn read also returns `inspectionFence` with only its
state and valid request/turn IDs, or `null`. This canonical projection keeps Inspect
blocked after an unresolved turn leaves the 50-turn display window; the projection
neither clears the fence nor starts native work. Switching sessions resets the UI scope.

The proposal binds those ordered identities and actual input hashes across
reloads; replacing or reordering references, including equal-count replacements,
blocks application and associated generation before worker readiness. Render
receipts and exports retain the verified inspection provenance.
 Apply a proposal explicitly
before creating an image. A changed draft context blocks stale application.
Completed proposals can be attached to an image request by session/turn identity;
Core resolves that identity from its conversation store before any worker action.
Details and recipe exports retain this collaboration receipt and record prompt
or setting changes. Restarted text consultations are interrupted without inference
replay; native inspections retain their separate unknown-state fence. The manual creation path remains usable without Hermes. Installation and
protocol details are in [the Hermes adapter](../integrations/hermes/README.md).

**Constraints to keep in the brief** records explicit exact text, required
elements and composition/relationship instructions. Core validates a closed
`constraints: {version: 1, items: [{id, kind, text}]}` snapshot, with at most 20
items, 300 Unicode characters per item and 4,000 characters overall. Hermes can
rewrite the visual description; Core preserves the original constraints verbatim.
For two-pass lettering, exact-text entries stay in saved metadata and layers;
the renderer receives the other constraints and blank-area instructions. In
other modes Core appends the original constraints to the generation prompt.
The UI shows the initial brief and
the preserved block separately. Changed constraints invalidate stale proposals.
The brief and Hermes message fields retain pasted text in full, without an HTML
`maxlength` that silently truncates it. A counter remains visible above the
collapsed constraints. Hermes consultations accept up to 32,000 UTF-16 units
for the message and for the composed brief including constraints; longer text
is kept in the field and refused before creating a consultation. A brief above
the final 8,000-unit render budget disables creation while **Refine my brief**
remains available within the consultation budget. Hermes proposes a shorter
visual description with the constraints and lettering instructions included; applying
a valid proposal updates the counter and enables creation. When Hermes is
unavailable, the complete draft remains available for manual reduction.
The optional refinement instruction has the same 32,000-unit limit and retains
oversized pastes. It never consumes or clears a separate advice draft.
The composed generation prompt retains its existing 8,000 UTF-16 unit budget;
the untrimmed render input must also fit 8,000 units, so leading or trailing
spaces cannot produce a browser-valid request that Core refuses. Overflow is
refused without truncation. Request identity, draft restoration, details and recipe
exports retain the snapshot and visual prompt. This preserves the submitted
intent; visual compliance still requires examination.

The visible render counter includes both protected constraints and lettering
instructions, and reports their overhead plus the available description budget.
The complete rendering preview remains readable when over budget. Core supplies
Hermes with canonical per-strategy description limits for the current labels;
new labels or longer placements consume additional space. Gateway and Core
check the actual returned composition before application, without truncation.
Re-pasting the exact canonical preview does not duplicate its suffix. No-text
instructions also discourage captions in margins and writing on papers or
screens; they do not prove that a model will obey them.

The simulated browser journey uses the production EJS page, browser scripts,
image/expert HTTP routes and expert service with an in-memory conversation store,
a synthetic Hermes bridge and synthetic render responses. It exercises clipboard
pastes, independent preparation/application/render actions, archive tools and
unavailable Hermes on desktop and mobile, including widths from 320 to 1,440 px.
It also verifies recipe transitions, a lost creation response followed by a
reload, an interrupted progress read and both guide languages. The separate
Lab journey covers missing data, damaged entries, swaps and preview failures.
With Core dependencies installed, run the journeys with isolated Playwright tooling.

```bash
npm install --prefix /tmp/agentx-browser-tooling playwright@1.63.0
/tmp/agentx-browser-tooling/node_modules/.bin/playwright install chromium
export ATELIER_REPORT_DIR=/tmp/agentx-image-journey
export NODE_PATH=/tmp/agentx-browser-tooling/node_modules
npm run test:images:browser --prefix core
node core/tests/browser/imageReferenceInspectionJourney.cjs
node core/tests/browser/imageLabJourney.cjs
node core/tests/browser/imageLetteringJourney.cjs
```

Screenshots and the validation receipt stay outside Git. This check invokes no
model or GPU and does not attest deployment or acceptance on a physical phone.

**Composition sketch** creates a browser CPU guide with named rectangles,
relative placement and a chosen format. PNG export uses at most 1,536 pixels per
edge; portable `agentx.image-layout-guide/v1` JSON keeps up to 24 editable zones.
Joining the guide explicitly occupies one of the two reference slots, including
the parent. It then follows ordinary archived reference preparation and the
existing native image-operation queue identity. Changing the guide does not
replace its previously attached PNG until it is joined again. It is a visual
reference rather than a spatial restriction on the rendering model.

Nestor and Famille display conversation image cards with read-only progress,
verified output and a **Continuer dans l’atelier** link. The atelier restores
the selected operation's brief, seed and supported format/profile. **Attach
this image to edit it** selects the archived original as the first reference.
The browser sends `{parent: {operationId, sha256}}`. Core verifies the completed
operation, runtime restoration, original bytes and declared SHA. It applies the
smaller of the source recipe and family pixel limits and a maximum 8:1 ratio.
A verified 2400 × 1792 parent fits a 4,300,800-pixel source recipe in the
`qwen21` family. Raw uploads stay capped at 4,194,304 pixels. A conversation
parent must belong to the same surface, session, pack and scope. The trusted
LAN Workshop retains archive access.

The parent comes first, then uploaded files in selection order, then the
optional sketch. Two slots cover all three sources. Browser file uploads use
a JPEG working copy with a longest edge of at most 1,536 pixels. Conversion
drops transparency. The sketch uses PNG.
The original archive remains intact. A new model or prompt
does not guarantee preservation of the previous composition.

The workshop separates composing, inspecting a result and browsing the recent
library. Opening a library image changes only the preview. Reusing its brief
and attaching it as an editing reference are explicit, independent actions.
Conversation continuation links still restore the saved draft, with its origin
shown. A plain visit resumes a pending action in this tab first, then checks
for an active or uncertain operation or a failed archive. Otherwise it opens
with an empty preview.

The result panel's **Compose** editor places images and text over a
verified archived original in the browser. Select a completed image and choose
**Use this result as background** to start a project. Labels have editable wording,
position, size, alignment, text colour and an optional background. Positioning
uses the image's native dimensions, including when its preview is scaled.
This finishing step runs on the browser CPU and creates no generation request
or GPU reservation. The archived original and its ordinary download stay intact.

**Use a photo or reopen a project** also works without a generation. Choose
**Open a photo** for a local background, then **Add images** for up to eight
layers. These files stay in the browser. PNG keeps its transparency. JPEG
keeps the whole rectangle. A layer takes no generation reference slot. Drag
on the preview or use the nine placement buttons and arrow keys. Set width,
rotation, visibility, stacking order and lock. The layer selector returns to
text editing. Text sits above the image layers. Undo and redo apply only to
image layer edits in the open project and retain a bounded history.

PNG flattens the visible composition. SVG embeds visible images and editable
text. Keep SVG and JSON private because embedded originals can carry metadata.
**Save the JSON project** includes hidden layers. Text-only v1 files remain
readable. Layered projects use `agentx.image-text-project/v2` with embedded
PNG/JPEG bytes, SHA-256, dimensions, labels and placement data. Each new file
is limited to 8 MiB. All sources in v2, including the background and hidden
layers, must fit 24 MiB and 16 million decoded pixels together. **Reopen a
JSON project** checks sizes, dimensions and hashes before browser decoding.
Opening a project needs neither archive nor library access. An operation ID
in an imported file records provenance and grants no access.

**My visuals** at `/images#image-visual-library` explicitly saves an original
file or a verified result to this Core instance, independently of recent
creations. Anyone with access to the private Workshop can use this shared
library. It is outside Family mode and has no per-person accounts.
Choose a name, category and optional comma-separated aliases. Search ignores
case and accents. Select a saved visual to add a layer to the open project or
start a new background. If no project is open, a selected completed result
can serve as the background for the first layer. A new version, archive or
restore never rewrites the copies embedded in projects. Archive hides the
item from the active list and retains its bytes. **Archived only** shows it
for restoration. Saving the library item does not save a composition.

Core keeps immutable revisions in MongoDB (`image_visual_revisions`), including
the original bytes and metadata, an oriented PNG thumbnail up to 256 px,
and content digests. Back up this collection as private data. Each file
is a static PNG or JPEG up to 8 MiB, 8192 px per side and 16 million pixels.
The library reads only the latest metadata when listing. Changes that reuse
identical bytes point to a prior content revision. A duplicate import offers
the existing visual. Edits and archive changes bind to the expected revision.
On a lost write response keep the tab open and choose **Retry the same request**.
The request ID and original payload stay in that tab's memory until resolved.

The private `/api/images/visuals` route supports GET with `q`, `archived`,
`offset` and `limit`, POST to create, POST `/:id/versions` to revise and
POST `/:id/archive` to change visibility. GET `/:id/versions/:version/image`
and `/thumbnail` verify the stored digest before serving the selected bytes.
All responses use private, no-store caching. For a browser check with
Playwright and disposable MongoDB, run
`node core/tests/browser/imageVisualJourney.cjs` from the repository root.
It uses synthetic sources and makes no model requests.

### Share a sticker or a fixed background with Family

In **My visuals**, select an original and choose **Share with Family**. Enter
a separate name and optional aliases. Select **Sticker**, **Background** or
both. Review the actual copy on the grid, light or dark background and
confirm. Inspect the picture itself for sensitive information. No private
name or alias is prefilled. Workshop access follows the existing
[LAN access policy](PARENTAL_ACCESS.md). A Family device pin limits the
browser's access. It does not authenticate a parent.

On `/panel`, choose **Stickers & backgrounds** or decorate a finished
conversation drawing. Try “Add the club logo as a sticker” or “Use Lake as
the background”. Typed and transcribed placement commands are handled in
Core after the normal child safety checks. Matching uses only active copies
for the requested role. A unique match can be placed directly, multiple
matches require a tap, and a missing match opens the picker without naming
private items. When there is no active drawing, choose a shared background
first. The browser can place up to eight stickers and export a flat PNG.
Closing the dialog ends the edit. Future conversation edits use the original
drawing. No family copy becomes a model reference, ambient picture, photo
search result or attachment through this flow.

Editing or archiving a Workshop original leaves the published version in
place. **Update Family copy** compares the current and proposed images.
**Withdraw from Family** revokes future reads, including old thumbnails.
The dialog checks the current grants during editing, on resume, periodically
while visible, and before and after encoding a download. A stale project
cannot export its previous pixels. An unavailable connection hides previews
until the check succeeds. Withdrawal cannot recall files already downloaded.

The private `/api/images/visuals/:id/family` endpoint reads and changes the
share using an expected version and a stable request UUID. Source revisions
are explicit. Repeat an uncertain write with the same body. Private previews
and published copies use the same PNG conversion without source metadata,
including orientation correction and clearing RGB under fully transparent
pixels. The result must fit 8 MiB. Back up `family_visual_revisions` as
private data alongside the Workshop originals. Withdrawal retains revision
history. The Family reader at `/api/voice-personas/family/visuals` accepts
`?use=sticker` or `?use=background` and optional `q`. Its image and thumbnail
paths bind an opaque share ID, current version and authorized use. Responses
are private and non-cacheable.

Run `node core/tests/browser/familyVisualJourney.cjs` with Playwright and
disposable MongoDB to check sharing and withdrawal between an ordinary
Workshop browser and a pinned Family browser.

### Place named logos automatically in Family

Choose distinct names or nicknames for the **Sticker** copies. In the
Family browser, type or dictate “Draw a rink with Boréal vs Rive, with
Mont and Vague on the boards”. For other subjects try “Draw a castle
with the logos Mont and Vague”. To use the drawing already on screen,
try “Place the logos of Boréal and Rive on the ice and Mont and Vague
on the boards”. This last request does not start another render.

Core checks the original request against Family safety rules and matches
the named stickers before starting a drawing. Missing or ambiguous names
stop that request. The primary model qualifies the scene alone. The image
worker gets a composition brief with clear space for the logos. The live
browser receives an ordered list of share IDs, versions and roles alongside
the admitted drawing. The plan is absent from saved drawing history.

When the drawing is ready, **My collage** places up to two team logos on
the ice and four sponsor logos on the boards. The browser looks for clear
panels above a yellow kickplate. On a detected rink it checks a small
preview of the ice for open areas on each side. Dark or colourful objects
and strong edges block placement. The crests can shrink or sit at different
depths to avoid skaters. Their far edges narrow towards centre ice in both
the preview and the exported PNG. Sponsors remain upright.

The check uses colours and contrast, so a pale jersey can blend into the
ice. The editor flags uncertain positions if it cannot locate the boards
or find enough clear ice. Check the preview before downloading. Other
scenes support up to eight logos around the edges. Drag a logo to
reposition it. Moving or resizing a crest keeps its original angle. **Undo**
removes the initial group in one step. Download the PNG before closing.
**Open with logos** on the live card reapplies the initial layout if the
copies are still available. A new turn can prevent automatic opening.

Run `node core/tests/browser/familyLogoJourney.cjs` with Playwright and
disposable MongoDB to exercise typed requests, delayed receipts, editing
and desktop and mobile exports with a synthetic picture.

### Compare and review a result

**Compare with the parent original** reads and verifies both canonical archives
against the stored lineage, SHA and dimensions. It offers side-by-side views,
native-pixel zoom and synchronized scrolling. A sliding overlay is available
only when the dimensions agree; different formats keep their own proportions.
Saved brief constraints start as manual checklist items marked **À vérifier**.
Observations and notes can be exported and reopened as bounded
`agentx.image-review.v1` JSON bound to both operation IDs, hashes and dimensions.
They are manual judgements and do not constitute OCR or semantic validation.

**Keep the parent outside the chosen zones** selects up to 20 rectangles on
the verified parent. `POST /api/images/operations/:id/protected-composition`
reads only that completed operation and its recorded completed parent from
canonical archive receipts. It checks both expected hashes, dimensions and
record identity, copies the parent's decoded RGBA buffer and replaces pixels
only inside the rectangle union with the corresponding result pixels. The two
images must have identical dimensions and fit the 4,300,800-pixel output budget;
composition accepts JPEG and non-interlaced PNG, refusing interlaced PNG before
decoding because the installed codec's interlaced inflate has no output bound;
there is no implicit resizing. Core decodes the exported PNG again and compares
every RGBA value outside the union before returning the PNG and a
`agentx.protected-image-composition/v1` receipt with region coordinates, hashes
and selected/protected pixel counts. This guarantees the retained decoded pixel
values, including alpha, using the declared codec contract. It does not copy the
source file's encoded bytes or metadata. Composition is bounded, serialized CPU
work with no model, worker, GPU admission or archive write. Downloads keep the
composition and receipt locally; both archived originals remain intact.

Read-only `GET /api/images/workshop` reports configured workers in manifest
order with optional profile lists, component names, step counts and pixel
budgets. The first `worker` field remains for older readers. Use `workers` and
the selected profile to compute eligibility. The Workshop and guide show
declared filename precision separately from the configured loader type.
Neither proves the executed precision. `GET /api/images/operations/:id/details`
reports that operation's saved recipe and request, actual archived dimensions
and recorded total time. Historical recipes do not inherit the current profile's
step count. A different historical worker never inherits the current GPU label.

New reference operations retain `lineage.version: 1` and ordered source/worker
SHA descriptors. When a parent is chosen, they also retain its operation ID,
original SHA and dimensions. The parent comes first, followed by the uploaded reference. The
`decoded-pixels-to-png-v1` transformation identifies the existing metadata-free
PNG normalization; it is distinct from the archived original. Legacy worker
buffers may be removed after a known terminal outcome while these descriptors remain.
The details view links to the recorded parent, independently of current profiles.
Older operations without lineage remain without it. Parent identity, SHA and
transformation version participate in request identity: changing the parent
under an existing action key returns 409, including when two parents have the
same bytes. An exact replay returns the existing operation before reading the
parent archive or contacting a worker. This lineage does not constitute a full
recipe export or HQ/finish16 execution contract.

New reference operations archive both the source bytes received by Core and
the exact normalized PNG bytes prepared for the worker. A browser JPEG working
copy is the received source, not a claim to preserve the user's original file.
A parent may reuse its verified original archive receipt. Mongo stores a private
`referenceStorage.version: 1` with ordered source/worker receipts and dimensions,
linked to the retained lineage hashes, instead of image buffers. These receipts
and archive paths are excluded from ordinary queries and public details. They
survive known terminal outcomes and recovery alongside lineage and execution.

An identical replay returns before reference archive reads or writes. For a new
action, Core stores and reads back the references before contacting the worker.
The executor then reloads their actual persistent receipts, compares them with
the accepted reference contract and verifies source/worker hashes, dimensions,
order and PNG worker encoding before reservation, upload or submission. A missing,
corrupt or incoherent reference fails explicitly. A declared invalid storage
record never falls back to legacy buffers. Existing operations can still read
their valid legacy buffers; recovery observes the original job without reuploading
or renormalizing references.

The shared archive reader accepts canonical relative paths and bounded regular
files, checks size, MIME and SHA, rejects static symlinks beneath the configured
root and reads through a stable handle with identity checks before and after.
The configured root remains a trusted boundary and may be a filesystem alias.
Archive writes also refuse static symlinks in child directories, image files and
sidecars. This does not promise isolation against a hostile operator replacing
directories concurrently. Cancellation, offline refusal or an acceptance race
may leave legitimate content-addressed images and sidecars; this change adds no
garbage collection, shared-blob deletion, power-loss durability or complete export
contract. Reference decoding and request limits remain unchanged.

A profile may declare an optional `recipe: {"id": "studio-edit", "version": "1"}`
in the existing private worker manifest. This declaration contains exactly those
two strings, each 1–80 letters/digits or `._:-`, beginning with a letter/digit.
It names the current server-owned Klein/Qwen workflow; it supplies no nodes,
code, new parameters or weight provenance. It is distinct from a lab catalogue
record or graph hash, and proves no installed model digest or global recipe
immutability. Profiles without a declaration keep their existing behavior.

The workshop reports the declared identity and sends optional `recipeId` and
`recipeVersion` together. A partial or malformed pair is 400. For a new action,
an undeclared or mismatching expected recipe is 409 before reading a parent or
contacting a worker. The pair participates in request identity; changing it
under the same action key is 409. An identical accepted replay is returned
before comparison with the current declaration, so a v1 operation remains
observable after the profile moves to v2. Callers without the pair preserve
their previous request hashes and may use the current profile.
The existing checks still require that profile and requested dimensions to be
valid. An invalid recipe declaration makes the manifest unavailable, just as
an invalid profile does; declare versions as strings.

After reference uploads return their actual names, Core constructs the graph
once and awaits durable storage of `execution.version: 1`, builder ID/version,
the exact JSON and its `graphSha256` before submission. It submits that same
graph when dispatch proceeds. Snapshot persistence failure prevents submission.
Core also compares the returned stored graph and digest with the prepared SHA
before dispatch, refusing a missing or changed snapshot after an acknowledged
write. Existing restoration and quarantine contracts still apply. Execution snapshots
survive terminal reference-buffer removal and recovery. Width and height in
`execution.parameters` are the requested format; Qwen's effective resolution
and latent path are recorded in the graph, not inferred from those dimensions.

Details disclose only snapshot version, builder, graph SHA and the already
public width/height/seed/steps, plus the historical declared recipe identity.
They never expose the stored graph, additional brief copies or private manifest
properties. The digest label reads **Prepared graph (SHA-256)**. A local graph
and `dispatchStarted` intent do not prove backend receipt or execution. The
submission response and terminal operation state retain their existing meaning.
Older operations without execution or a declared recipe remain without them;
details never synthesize either from today's profile. Recipe/catalogue graph
SHA, submitted JSON SHA, uploaded-reference SHA and verified output SHA describe
different artifacts. No HQ, finish16 or complete recipe export is enabled here.

`/images/guide` follows the browser's French or English preference.
Use `?lang=fr` or `?lang=en` to switch languages. A responsive list follows
queue, preparation, computation, archiving and restoration. The guide reads
recipe and eligible hardware information from `GET /api/images/workshop`.
Only the accepted operation identifies its assigned worker.

`/images/labo` redirects to `/images/labo/`. Reviewed pages, scripts, styles,
images, evidence and frozen API data in `<IMAGE_ARCHIVE_DIR>/atelier-site`
take precedence over the built-in comparison page. Without an instance index
the English/French fallback reads the catalogue, lets the reader choose and
swap two entries within a group, and offers the source image when recorded.
It distinguishes an empty archive, an unavailable image and a failed catalogue
read. The receipt, workflow and original links refer to local Lab files only.
Live occupancy is separate from historical results. Browsing results and
prepared recipes starts no generation or reservation. Concrete fleet names,
campaign results and receipt paths stay outside the public repository.

To review without seeing the names first, open `/images/labo/#blind` directly
over HTTPS. The built-in Lab selects the first group with at least two
result entries. `#blind=2` selects the second group in the current catalogue.
That position can change when new lots arrive. Alternatively, choose two
results in the Lab and select **Blind review**. A starting reference cannot
participate. A custom instance index can provide a different interface.

The browser reads both local originals and computes their SHA-256 digests.
Duplicate files, unreadable images and conflicting archive hashes stop the
review. The reveal distinguishes a computed digest from a match against a
catalogue hash. Each review randomizes A and B. At 100% or 200%, scrolling
one image moves the other by the same proportion. Write an observation on
each side before picking A, B, a tie or rejecting both. The decision locks
both notes and reveals the identities and recorded times, when available.
Download the private `agentx.image-lab-vote.v1` JSON before leaving. It
contains the group ID, side mapping, original paths, digests, observations
and decision. The server receives no votes. Closing the review clears the
in-page vote.

New trial results reach the lab through the shared drive, not through a
development host: a session deposits a folder under
`<IMAGE_ARCHIVE_DIR>/atelier-tests/` with its images and a `lot.json` record
(schema `agentx-image-lot-record-v1`: per image the file, hash, dimensions,
brief, recipe, seed, timings, measurements, and the owner's words when given).
Each trial of each lot appears as a comparison at the next request.
Neither read endpoint initializes recovery, starts a worker or takes a GPU claim.
Each worker's optional external `presentation` object provides `hostLabel`,
`gpuLabel` and `vramGiB` as configured inventory. Profiles may provide
`presentation.description`. The Workshop infers no quality ranking from
a label or a step count. **Timing and memory** displays recorded phases and
resource scope from [resource receipts](#resource-receipts). It shows a
historical execution range only for at least three other completed, restored
results in the latest 30 Workshop operations with the same worker ID, profile
ID and actual dimensions. Differences in prompts, inputs, software and
resident state can affect the range.

## Configure a worker

Run a qualified ComfyUI version outside the AgentX checkout. The client uses
the v0.38.0 prompt identity, job-scoped cancellation, history and memory APIs.
Install only the model files the selected profile requires. Record their source
revision, digest and license in the private instance manifest or receipt.
Do not import unreviewed custom nodes or API nodes for this service.

Use a dedicated worker that only Core submits to. Disable API nodes and saved
prompt metadata. Keep it on loopback or a private container bridge reachable
by Core; do not publish the ComfyUI UI or submit prompts manually while Core
owns the worker. On hosts sharing RAM with other services, qualify the cache
and offload policy with those services present.

When the worker runs on another host than Core, it has to listen on that
host's LAN address. Pass `--allow-client <address>` for Core's source address
(repeat it for several): the supervisor then answers 403 to every other
caller, reads included. Without the option, every caller that reaches the bind
address is accepted, which is only suitable for loopback or a private bridge.

`integrations/local-images/worker.py` is a CPU supervisor for that installation.
Run it with the ComfyUI root, its virtual-environment Python, an external state
directory and the `/object_info` schema captured from the pinned installation.
The supervisor listens privately; its CUDA child listens only on loopback.
It starts that child for computation and `/free` waits for its process exit,
releasing the CUDA context as well as model allocations. This matters when a
small remaining CUDA reservation changes Ollama's full-GPU placement decision.
Terminal execution receipts survive child recreation; the adapter never replays
a submitted identity. Core still owns operation state, recovery and archiving.
`--vram-sample-ms` (default 1000, 0 disables, otherwise 200–60 000) sets how
often the supervisor samples its child's own device memory for the
[resource receipt](#resource-receipts).

Set `LOCAL_IMAGES_CONFIG` to the manifest path **inside Core**, and mount that
file read-only through the instance Compose override. Set `IMAGE_ARCHIVE_DIR`
to writable external storage. A minimal manifest is:

```json
{
  "workerUrl": "http://127.0.0.1:8188",
  "ollamaHosts": ["http://127.0.0.1:11434"],
  "defaultProfile": "klein",
  "conversationProfile": "klein",
  "timeoutMs": 900000,
  "drainMs": 60000,
  "profiles": {
    "klein": {
      "label": "FLUX.2 klein 4B",
      "family": "klein",
      "diffusion": "flux-2-klein-4b.safetensors",
      "encoder": "qwen_3_4b.safetensors",
      "vae": "flux2-vae.safetensors",
      "weightDtype": "fp8_e4m3fn",
      "steps": 4,
      "maxPixels": 1048576,
      "license": "Apache-2.0"
    }
  }
}
```

Container loopback is the container itself. Select a bridge or LAN address
when the worker is native on another host. Endpoints accept explicit private
IP addresses or localhost; public URLs and URL credentials are refused.
`conversationProfile` optionally selects a qualified `klein` profile with at
most eight steps. Otherwise the first such configured profile is selected.
Conversation drawings use a square of at most 1024 pixels per side, reduced
to the profile's pixel budget in multiples of 32. This preset needs local
quality/latency qualification; its presence is not a speed guarantee. Without
a quick profile, bounded conversation drawings are unavailable; family never
implicitly switches to the studio's quality default.
`ollamaHosts` must name **every managed endpoint consuming the image GPU**,
using the same endpoint identities as Core inference. The optional
[`AGENTX_RUNTIME_RESOURCES_JSON` map](OPERATIONS.md#physical-gpu-admission)
also fences Core consumers on configured physical GPU aliases. It does not
discover devices or stop games, voice workers or other unmanaged consumers.

### Several workers

A manifest may list `workers` instead of `workerUrl` and `ollamaHosts` (never
both). Each worker names its URL, the Ollama endpoints that share its GPU and,
optionally, the profiles it accepts. A worker without `profiles` accepts every
profile. Order is preference:

```json
{
  "workers": [
    { "id": "desk", "url": "http://192.168.1.20:8189",
      "ollamaHosts": ["http://192.168.1.20:11434"], "profiles": ["klein"],
      "minFreeVramRatio": 0.65, "releasedVramRatio": 0.7,
      "presentation": { "hostLabel": "Desk PC", "gpuLabel": "16 GB" } },
    { "id": "main", "url": "http://192.168.1.30:8188",
      "ollamaHosts": ["http://192.168.1.30:11434"] }
  ],
  "defaultProfile": "klein",
  "profiles": { "klein": { "...": "..." }, "quality": { "...": "..." } }
}
```

Core picks the worker when it accepts a request, before any reservation,
unload or submission. It tries the profile's workers in order and skips one
that is unreachable or lacks the profile's models, whose Ollama endpoint does
not answer, whose hosts other heavy work holds now (running, or reserved for
this moment), or whose card clearly lacks room even after unloading its own
Ollama residents. Another image in progress does not count as busy: a short
wait for the preferred worker is better than evicting another host's models.
When every worker is reachable but none is clearly free, the first reachable
one is kept. A request already reserved in the heavy-work queue stays on the
worker of the hosts it reserved, without fallback.

Once accepted, an operation is bound to its worker: queue hosts, GPU
reservation, unloads, restoration, recovery and archive retry all use that
worker only, and a refusal after acceptance is never retried elsewhere. Its
receipt carries the worker `id`. Each worker reserves only its own hosts, so
two workers may render at the same time.

`minFreeVramRatio` (default 0.75) is the free share of the card required
before generation; `releasedVramRatio` (default 0.85) is the free share
required once the worker has released its memory. Lower them only for a card
that also drives a desktop screen, after measuring what the desktop keeps. A
worker that must not take images for a while (a game, another workload that
owns the card) is simply stopped: an unreachable worker is skipped.

The `qwen21` family supports instance-selected Qwen-Image-2.1 diffusion and
encoder files (BF16 or qualified quantized weights), its own VAE, Euler/simple
sampling and lossless CPU prefix caching.
Its license is research/evaluation: label that profile explicitly. Enable
only the resolution and step budget qualified on the actual host. References
are decoded, bounded to an 8:1 aspect ratio, and their editing pixel budget is explicit; a large source photo
does not silently create a 12 MP render. The browser prepares smaller JPEG
copies for uploaded files; a chosen archived parent uses the verified original.
Qwen editing follows the first reference's framing at the
selected pixel budget, with a margin for its 32-pixel rounding.
It preserves the generated output at full
quality; upload originals remain the conversation attachment capability's job.

An optional Turbo profile uses the same `qwen21` size and reference handling,
with `sampling: "qwen21-turbo"` and exactly eight steps. Core uses the
[checkpoint's published sigmas](https://huggingface.co/Qwen/Qwen-Image-2.1-Turbo/blob/d65dbc9a7e8f6b5479e33dee6030eaab2a906509/model_index.json)
through `ManualSigmas`, Euler, CFG 1 and the existing CPU prefix cache. An
eight-step simple scheduler is not that recipe. Other sampling values or
incompatible families or step counts refuse configuration. After installing
the named files, merge this object into the external manifest's `profiles`.

```json
{
  "qwen-turbo": {
    "label": "Qwen 2.1 Turbo · Accéléré",
    "family": "qwen21",
    "sampling": "qwen21-turbo",
    "diffusion": "qwen_image_2.1_turbo_bf16.safetensors",
    "encoder": "qwen3vl_8b_bf16.safetensors",
    "vae": "qwen_image_2.1_vae_bf16.safetensors",
    "steps": 8,
    "maxPixels": 4300800,
    "recipe": { "id": "qwen21-turbo-bf16-8", "version": "1" },
    "license": "Qwen-Image-2.1 Turbo Research / Evaluation",
    "presentation": {
      "description": "Création et retouches en 8 étapes (BF16), jusqu’à 4,3 MP. Pour explorer plus vite ; vérifier les détails et les interactions."
    }
  }
}
```

This advertises a third choice through the existing Atelier selector, API and
image specialist; it does not change the default or the conversation drawing
profile. The configured labels and descriptions do not establish a quality
ranking. Checkpoints retain their own licensing terms. New Turbo operations
record workflow builder v2; their exports verify the frozen schedule and exact
archived graph. Existing Klein and classic Qwen graphs retain builder v1 and
their historical export contract.

A verified archived Qwen parent may use its recipe's full 4,300,800-pixel
envelope, so a 2400 × 1792 creation can be retouched without reducing its
original. Uploaded references retain their 4,194,304-pixel limit. Parent
references retain the original framing, ordered lineage and source/worker hashes.

### Optional creation profile

A deployment may qualify a text-only recipe on a separate worker. Configure
the worker's profile list and explicitly restrict older workers to their
existing profiles. A worker without a list accepts every declared profile.
Verify the component hashes, node catalogue and actual output for each
approved format before enabling the profile. The readiness check confirms
the advertised filenames and graph compatibility. It cannot verify the
contents of weights on disk.

The `flux3-distilled` family requires `creationOnly: true`, 16 steps, four
distinct safetensors basenames (`diffusion`, `encoder`, `captioner`, `vae`),
a declared recipe ID and version, a pixel ceiling and a nonempty
`qualifiedSizes` list of exact width and height pairs. Pin the creation
template's system instruction as `captionInstruction` and its UTF-8 SHA-256
as `captionInstructionSha256`. This instruction is part of the exported
graph. Keep secrets and private data out of it. The worker expands the
brief locally before sampling. The original input seed controls the image.

Leave `creationProfile` unset for manual selection. Set it to the profile ID
to opt in for new briefs and API requests that omit a profile. A parent,
uploaded image, sketch or unqualified creation size keeps the general
profile. The general profile must accept edits. Explicit selections stay
pinned and incompatible inputs are rejected. **Default recipe** resumes
automatic selection. Remove `creationProfile` and reload the Atelier to undo its default.

Independently, `familyCreationProfile` selects a creation profile qualified
at 1024 × 1024 for explicit new Family drawings by voice or keyboard. The
quick conversation preset is still required. It handles changes to a picture
and remains the default when this setting is absent. Private conversations
and illustrated mode keep their own presets.

With Family continuity enabled, a standalone text request such as “Dessine
une patinoire sur un lac gelé. Style affiche de voyage.” goes to the local
principal for a drawing description, including through the Family Hermes
provider. This path accepts a single description and an optional style
sentence up to 600 characters in total. Core offers no view selector for
this turn. Only a validated drawing block can request an image, and only
the image receipt confirms admission. Edits, references and mixed requests
keep the normal conversation context.

### Immediate admission

Server-side consumers can call `imageService.acceptOpportunistic(body,
{ workerId, conversation, signal })` to attempt an image on exactly one
configured worker. This policy is separate from normal drawing admission:
the caller chooses a deployment-qualified worker; this method does not establish
physical separation from the devices serving conversation. For admission,
the worker must answer, accept the selected profile, have verified free VRAM,
have an empty native image queue and have no Ollama residents on its declared
hosts, other than those its worker entry allows (`keepResidents` and
`immediateUnloadsResidents`, below). An unavailable queue observation also
refuses the attempt. Core never falls back to another worker for this policy.
The canonical Core queue must already exist; a missing queue is a refusal,
including when the instance has not completed its legacy queue migration.

An accepted attempt still uses Core's heavy-work queue, native workload
admission and original image identity. If another reservation wins after
preflight, Core cancels the original waiting queue entry and records the
image as cancelled. A later dispatcher cancels a retained waiting attempt
instead of starting it. Once dispatch may have occurred, uncertainty remains
bound to that original receipt; it never creates a replacement request.

Runtime admission makes one acquisition attempt without draining or waiting.
Under that native ownership, Core captures the exact resident snapshots again
and refuses before mutation if any resident appeared. By default no resident is
unloaded for this policy. A completed render still requires the existing
verification, worker memory release and runtime restoration receipts. The policy
and selected worker participate in request identity, so the same action cannot
be replayed with normal drawing admission or a different worker.

A worker may list `keepResidents`: Ollama model names, at most 8, that may stay
loaded during an immediate image, such as a small pinned embedding model that
leaves enough room. An immediate image never unloads them; restoration only
verifies that they are still exactly as captured. By default any other resident
refuses the attempt, so loading another model on that card (a text model for a
heavy phase) pauses immediate images without an error. A normal drawing still
unloads and restores every resident, listed or not.

A worker may instead set `"immediateUnloadsResidents": true` (default off, one
worker at a time). An immediate image on that worker then treats the residents
outside `keepResidents` as a normal drawing does: under the same reservation
Core records the exact snapshot, unloads them, observes that they left the
card, renders, releases worker memory and restores the original digests,
contexts, lifetime policy and GPU placement before it releases the host.
Preflight counts their memory as room; residents in `keepResidents` stay loaded
and give nothing back. A snapshot that is not exact refuses the attempt before
any unload.

```json
{ "id": "desk", "url": "http://192.168.1.20:8189", "ollamaHosts": ["http://192.168.1.20:11434"],
  "keepResidents": ["<embedding model>"], "immediateUnloadsResidents": true }
```

The rest of the immediate policy is unchanged with the opt-in: one named
worker, no fallback, one acquisition attempt without draining or waiting, and
refusal when other heavy work holds the host or when the queue or the worker's
memory cannot be observed. A worker without the setting behaves as described
above, so enabling it on one worker never unloads another worker's models.

Restoration follows every immediate image; nothing stays unloaded until a later
request. While the image holds the reservation, Core refuses inference on that
worker's Ollama hosts, as it does during a normal drawing. A resident is
therefore away from the card for the whole unload, render and reload of each
image. With the illustrated mode's interval close to the render time, a text
model on that worker spends most of an illustrated conversation unloaded or
reloading: enable the setting only where that model is not needed promptly
during such conversations. An unload or restoration that cannot be verified
leaves the operation `unknown` and the host fenced until the same explicit
recovery as a normal drawing.

This admission keeps no image model warm and itself provides no ephemeral
storage. Generic opportunistic images retain the ordinary archive behavior.
Marked Family scenes use the separate [scene retention contract](#family-scene-retention) below.

### The illustrated mode (Famille and the personal Nestor)

The optional `illustrated` setting adds a small picture beside Famille's
conversation. Merge this object into the worker manifest to enable it.

```json
{
  "illustrated": { "worker": "desk", "profile": "klein", "width": 768, "height": 768, "intervalSeconds": 60 }
}
```

`worker` names one configured worker and `profile` a klein profile it accepts.
`width`/`height` default to 768 and must be qualified for the profile;
`intervalSeconds` (30 to 3600, default 60) is the minimum time between two
attempts in one conversation. Without the block the mode is off and Famille's
instructions do not mention it.

`spaces` lists the conversations that show the frame: `family` (Famille, the
default) and/or `private` (the owner's personal Nestor, /dad). The personal
Nestor's Local engine uses the hidden scene block, worker, interval,
temporary retention and "garde cette image". An OpenClaw personal session
keeps its native image tool. Each turn using the hidden block path writes one `Conversation
illustration` log line with its `space` and `outcome` (`no_scene`, `interval`,
`accepted`, `refused`, `budget`…); the scene description is never logged.

When it is on, Famille may end a reply with a hidden
`<show kind="image" source="scene">` block describing the new subject. It is
never spoken, shown as a card or stored with the turn. After the reply, Core
applies Family's drawing safety filter to it and makes one immediate attempt on
that worker only. The turn waits at most 3 seconds for that admission; past it,
the attempt stops before creating an operation. A drawing requested in the same turn, a refusal, a busy or
stopped worker, a worker holding models it may not unload, or a second subject
inside the interval simply leaves the previous picture; nothing waits or falls
back to another worker. The page shows
the verified result in a corner frame with a short fade, reads its status only
while it is being prepared (not while the page is hidden), and does not replay
illustrations when a conversation is reopened.

In a retained SuperDad conversation, **Affichage contextuel** also turns on
background illustrations. Core selects a scene after a completed reply using
six recent completed exchanges by default. The **Réglages des images** dialog
shows the fixed scene prompt, supports six to eight exchanges, and saves the
minimum interval and a size qualified for the installed profile. Edits apply
to subsequent selections. The local scene call keeps the previous topic for
ordinary follow-ups. The personal frame receives accepted image operations
through the same contextual polling channel and displays verified bytes when
the renderer finishes. The existing immediate admission keeps the previous
image while the worker is occupied or a render is pending. Image retention
and explicit keep use the existing conversation image service.

## Request and recovery contract

`POST /api/images/operations` requires `actionKey`, `prompt`, optional `profile`,
`width`, `height`, `seed` and a `references` array of at most two base64 images.
An optional `parent: {operationId, sha256}` selects an archived original as
reference zero. It counts toward the two-reference limit, leaving room for
one uploaded reference. Core verifies this parent before worker readiness.
Dimensions must be multiples of 32, from 256 up to the family's widest edge
(2048 for `klein`, 2752 for `qwen21`), under the profile's pixel limit.
Use a fresh action key for an explicit new variation. Replaying the same key
and input returns its existing operation; changed input returns 409.

Before posting, the Workshop saves the random action UUID, a SHA-256 digest
of the submission without that UUID and a set-aside flag in tab session
storage. This recovery record contains no prompt or image. Creation requires
working session storage. A lost reply causes a read-only
`GET /api/images/studio-action` with the original UUID in
`X-Image-Action-Key`. The lookup is restricted to non-conversation operations,
returns only the ID and never dispatches or recovers a worker. The tab then
reads that operation. Reloading the same tab repeats the lookup when needed.
Closing the tab can lose the record.

A Core refusal marked `beforeAcceptance: true` allows a fresh explicit
attempt. After a write is attempted, an error or a missing receipt leaves
the outcome uncertain. **Check again** repeats the read. Only a confirmed
missing lookup offers **Work on a different image**. In that tab an identical
payload still checks the original action. A changed payload can start a
separate image. Check the library before switching tabs or clearing storage.

Accepted requests return 202. `GET /api/images/operations/:id`
reports progress. A failed progress read leaves creation locked. For a 4xx
response, **Check progress** reads the same operation again. `.../:id/image`
serves the verified archive. Core reserves
the bound worker endpoint and configured Ollama consumers, records the exact resident snapshot before mutation,
unloads them, computes, releases worker memory, and restores the original
digests, contexts, lifetime policy and GPU placement before marking completion.
For text models Core uses an empty prompt to load the resident and requires
a terminal `done_reason=load` receipt with no generated text. Embedding models
retain their native warmup. The final inventory check still verifies placement,
digest, expiry and context. A text resident's reported allocation may change
when the complete model fits in VRAM both before and after the claim. Recovery
checks the entire inventory under the native lease and skips model loads when
it already matches. No benchmarked Modelfile or context setting changes.

An offline worker is refused immediately. A busy GPU has only the bounded
admission/drain window; expiration requires a new explicit request. There is
no dormant queue waiting for a computer to return. Only one operation owns a
worker slot. A restart marks unfinished operations `unknown` and never retries
the prompt. Unknown outcomes retain the GPU recovery fence.

`POST .../:id/cancel` records cancellation and the executor uses job-scoped
cancellation. Acknowledgement is not terminal proof: Core observes the original
history before restoring. `POST .../:id/archive` retries only output import
after an archive failure; it never calculates another image. `POST .../:id/recover`
adopts an expired recovery lease only when the original image job is proven
terminal, then restores and imports its original result. A pre-generation
mutation with an uncertain outcome requires native operator reconciliation;
an empty queue, timeout or HTTP 404 never clears that fence.

The native `local_image` tool is optional and available only to the private
owner through the Nestor harness. It returns a durable operation and studio
link. Nestor ends that turn to release its LLM reservation on a shared GPU;
status in a later turn can return the archived image. It does not block the
same agent loop waiting for its own GPU or silently use a cloud provider.
This asynchronous tool does not promise automatic completed-image delivery
to Telegram.

Household retains the accepted create's exact Core action identity in its
native run evidence. Once the native turn settles, the private owner receives
the operation's current Core state and its studio link through the existing
spoken/display channels, including after a conversation fallback or terminal
model failure. The native attempt remains in the audit; its text cannot cancel
an accepted image. This receipt observation neither generates another image nor
grants tools to a fallback model. A later status reads the same verified artifact.

### Integrated ImageX execution and restart checks

Core runs the [ComfyUI adapter](../core/src/services/images/comfyExecution.js)
in process. Both immediate and queued drawings enter through the same dispatch
callback. Core grants the worker slot, owns the GPU lease and validates the
stored references. The adapter checks the selected worker, uploads those
references and builds a plan for the original job ID. Core saves the graph,
verifies its digest and checks ownership before sending it. Each plan allows
one submission, including when the acknowledgement is lost. Across restarts,
the durable operation and queue records protect against replay.

The [queue evidence reader](../core/src/services/images/operationEvidence.js)
looks up a receipt by action key and the known operation ID. A manual dispatch
whose reply was lost can discover its original ID by action key. Observing a
receipt never starts a worker. The separate recovery interface can inspect
the original history and release worker memory. It has no submission method.
Core verifies resident restoration and the archived bytes before Family can
download the result.

A worker restart can leave the drawing unconfirmed while the conversation
continues. Family retains the same card and session-scoped status link. A
complete Core process restart can also disconnect a live client. Reopening a
session reads the original receipt, without turning the drawing in history
into another creation instruction.

Run these checks from the repository root with Core dependencies and the
disposable test MongoDB available.

```sh
npm test --prefix core -- --runInBand --runTestsByPath \
  tests/unit/comfyExecution.test.js tests/unit/imageOperationEvidence.mongo.test.js \
  tests/integration/imageExecutionRestart.process.test.js
node --test core/surfaces/household/test/family-image-restart.test.js
```

The process test kills a disposable Core worker after the operation write,
after GPU admission and after the loopback worker records the graph. It counts
HTTP submissions, including duplicates with the same ID. A separate turn
restarts the loopback worker during a Family text answer, then reads the PNG
through the original card. The tests use synthetic chat replies, a fixed PNG
and an empty resident inventory. They require no model or GPU.

## Historical recipe downloads

The atelier offers an explicit **Export the recipe and its images** action for
a completed operation whose runtime has been restored. Preparing the downloads
checks its persisted execution and every archived image. The manifest contains
the stored brief, requested dimensions/seed, historical profile and optional
declared recipe identity, builder identity, graph SHA-256, ordered lineage and
file descriptors. The brief and reference images may be personal; the atelier
discloses this before the user prepares or shares the downloads.
Source originals retain their embedded metadata, including EXIF/GPS when
present; only the recorded worker PNG was normalized during acceptance.

`GET /api/images/operations/:id/export` downloads a version-1 JSON manifest.
`GET /api/images/operations/:id/export/parts/:name` downloads `graph.json`,
`output.png` (or `.jpg`) and the recorded `reference-0/1-source.png` (or `.jpg`)
and `reference-0/1-worker.png` pieces. Filenames are enumerated from the operation;
clients cannot supply archive paths. Responses use attachment disposition,
`private, no-store` and `nosniff`. They retain the existing human LAN atelier
authority and are not automatically exposed by conversation adapters.

The graph is the exact stored `JSON.stringify(graph)` byte sequence, verified
against its durable SHA. A frozen verifier accepts only the closed topology and
fields of known builder v1 Klein/Qwen, v2 Turbo and v3 text-only creation
graphs, bound to the recorded parameters,
model filenames, reference order and operation ID. It never replaces a missing
graph with the current workflow or profile. Each request verifies the recorded
images' SHA, size, MIME and decoded dimensions and rechecks the Mongo snapshot
before responding; no previous verification is cached. Host configuration,
worker URLs, conversation identities, admission proofs and archive paths are
excluded from the download projection.
The export contract requires string model filenames and a scalar `weightDtype`
token of 1–80 ASCII letters/digits/underscores/dots/hyphens (or the recorded
default). Historical values outside that closed shape are refused without
rewriting the graph or retaining its SHA for altered data.

Unknown/active/unrestored operations return 409 before reading archives. Legacy
operations without a full execution or retained references remain unavailable;
missing/corrupt recorded pieces return 503. Downloading does not initialize the
image service, create indexes, mutate operations, recover a worker, regenerate,
reserve resources or write archives. There is no ZIP, import or graph replay.
Model filenames are historical declarations, not weight hashes or backend
version qualification, and old upload names do not make the graph portable.
Native storage performance, GPU output and device acceptance are separate checks.

## Conversation drawings

For Nestor's private native Household session, the plugin creates through
`POST /api/voice-personas/private/sessions/:sessionId/images`. Core resolves
the actual session and binds its surface, session, pack and scope before
dispatch. Without an explicit profile, the quick conversation preset applies.
Telegram keeps the existing global operation path and studio delivery contract.

Famille and personal Core/Ollama conversations can request one new drawing
with `<show kind="image" source="draw" title="caption">description</show>`.
Household processes it only after conversation execution releases its LLM
reservation, applies family drawing restrictions, and supplies fixed
parameters. Family has no arbitrary generation POST, uploads, private tools
or custom graphs. For a change the user can refer to a numbered picture
already available in this conversation. The quick profile handles edits.

Scoped `GET .../sessions/:sessionId/images`, `.../images/:id` and
`.../images/:id/image` recover receipts and serve only the session's images.
The image route requires completed state, restored runtime and verified archive
bytes. Cards persist in the turn display and read the current receipt after
resume. An interrupted connection never retries creation; a scoped operation
list can recover an accepted request even if the turn audit was not written.

Nestor's explicit drawing card reserves the requested aspect ratio when it
opens. The frame is white or black according to the device's color scheme.
It follows `GET .../private/sessions/:sessionId/images/:id/previews` for that
conversation. The supervisor subscribes to the admitted job's private ComfyUI
WebSocket before submission and enables `latent2rgb` for that prompt. It relays
small JPEGs from the sampler. Core retains the latest frame in memory for a
reconnection and closes the stream after the operation. The card keeps the
last preview through archiving and replaces it after the verified PNG loads.

Upgrade Core and the selected supervisors to enable the preview relay. Run
the supervisor in the ComfyUI virtual environment, which supplies its
WebSocket client through `aiohttp`. A missing preview capability or interrupted
preview stream leaves the card on the ordinary receipt and final-image path.

Subsequent conversation turns receive current scoped Core image states as
reference context, so stale pending history does not become a readiness claim.
Deleting a conversation makes its scoped routes unavailable; the shared image
archive and studio operation remain, like other archived household images.

The family model contract and deterministic restrictions reject obvious
unsuitable descriptions; this is not a separately qualified image-content
classifier. Neither conversation cards nor the atelier automatically wakes
an agent or dispatches the result to another task. HQ batches and production
workflows are separate capabilities.

## Hardware limits

Qualify each worker and profile on the actual host before changing placement.
Use the runtime limits below and the [resource receipts](#resource-receipts)
to select the cases to measure.

- **One GPU:** the supervisor launches exactly one CUDA child on the one GPU
  it is given, and the request contract gives only one operation a worker slot
  at a time.
- **Memory reserve** — The CUDA child defaults to `--reserve-vram 1.2` GB.
  Beyond 2,359,296 pixels it reserves at least 4.5 GB. Core checks the worker's
  free VRAM ratio against `minFreeVramRatio` (default 0.75) before generation.
- **Pixel:** each profile bounds its pixel budget, from 262 144 pixels up to
  its family's ceiling, in steps of 32. `klein` stops at 4 194 304 pixels and
  2048 per edge (Black Forest Labs publishes a 4 MP limit, no size list).
  `qwen21` stops at 4 300 800 pixels and 2752 per edge, the envelope of the
  seven sizes its publisher recommends: 2048 × 2048, 2400 × 1792, 1792 × 2400,
  2528 × 1696, 1696 × 2528, 2752 × 1536 and 1536 × 2752. The workshop offers
  those seven for a `qwen21` profile, 2048 × 2048 first; the reference
  editing budget is explicit and a large source photo does not silently create
  a 12 MP render.
- **References:** at most two PNG/JPEG references per request, each decoded and
  bounded by an 8:1 aspect ratio. Uploaded references allow 4,194,304 pixels.
  A verified archived parent uses the recorded source recipe and family limits.
- **Timeout:** a request timeout bounded to 60 000–1 800 000 ms with a
  900 000 ms (15-minute) default; the manifest in this document uses the
  default.

## Resource receipts

Each new operation receipt (`GET /api/images/operations/:id`) records what was
measured for that request, with the scope of each figure. Nothing in it is
estimated, completed or extrapolated, and no figure in it guarantees that a
host or GPU fits a profile.

| Field | What it is | Scope | Kind |
|---|---|---|---|
| `timings.waitMs` | Time from the operation record's creation to execution start, including queue enrollment and waiting | Core clock, outside execution, omitted for missing or inconsistent timestamps | measured |
| `timings.totalMs` | Time from execution start to the final execution state | Core clock, excludes the initial wait | measured |
| `timings.phasesMs.reserving` | GPU admission, Ollama snapshot and unload, worker checks, reference upload | Core clock | measured |
| `timings.phasesMs.generating` | dispatch to terminal result, including the CUDA child's start and ComfyUI execution | Core clock | measured |
| `timings.phasesMs.archiving` | output read, decode and archive | Core clock | measured |
| `timings.phasesMs.restoring` | CUDA child release, memory release check and verified Ollama restoration | Core clock | measured |
| `resources.child.startupMs`, `lifetimeMs` | CUDA child spawn to ready, spawn to release | worker clock, one child process | measured |
| `resources.executionMs` | ComfyUI's own start-to-terminal time for this prompt (model loading included, since the child keeps no cache) | ComfyUI, this prompt | measured |
| `resources.ram.peakKiB` | kernel high-water mark of resident memory (Linux `VmHWM`), read just before release | the CUDA child process only, over its whole lifetime | measured |
| `resources.vram.observedMaxMiB` | largest device memory the NVIDIA driver listed for the child's PID among the samples | the CUDA child process only, on the worker's GPU | sampled **lower bound** |

A phase lasts until the next phase starts or the operation ends, so an
interrupted phase includes the quarantine that follows it. A phase that was
never reached is absent.

Scope rules:

- RAM and VRAM figures belong to the CUDA child alone. The supervisor, Core,
  Ollama, the desktop and any other GPU client are never counted. RSS includes
  model files the child maps into memory; it excludes the operating system's
  page cache outside the process and memory the driver holds outside it.
- The VRAM figure comes from periodic samples (`intervalMs`, with counts of
  `matched`, `absent`, `failed` and `invalid` samples). A short allocation
  between two samples is missed, so it is never a peak. ComfyUI's internal
  allocator peak is not exposed without custom nodes and stays unknown. On a
  driver that does not list per-process memory (`[N/A]`) or a container whose
  PIDs differ from the host's, the figure is `unavailable` rather than borrowed
  from the whole card.
- Figures describe a child lifetime. `attribution` is `exclusive` when that
  child ran only this prompt, and `shared-child` when it also ran other prompts
  (their consumption is then included). A receipt that does not list this
  prompt is `stale` and keeps no figure; a receipt whose timestamps fall
  outside its own child lifetime, whose counts disagree or whose values are out
  of range keeps no figure (`invalid`). Worker and Core clocks are never
  compared.
- A worker that reports nothing, an older worker, a dispatch whose outcome is
  uncertain (no release) and every receipt made before this contract have
  `resources: null` or `status: unavailable`. Older receipts keep their fields
  unchanged.

The worker also keeps its receipt next to each prompt's terminal record in its
state directory. Collecting a receipt changes neither the release, the
restoration, cancellation, archiving nor outputs: a missing or malformed
receipt never blocks them. Core's GPU telemetry and the Nerve Center remain
host-wide readings and are not used for these figures. Measurement campaigns
on real hosts belong to the instance and go through its heavy-work queue.

## Qualification

Start with the [offline component and graph checks](IMAGE_RECIPE_CHECKS.md)
against a saved worker schema and Workshop view.

Measure cold and repeated generation, editing, multiple references, actual
RAM/VRAM peaks, cancellation, offline refusal, storage recovery and restored
Nestor inference. Operation [resource receipts](#resource-receipts)
record per-case RAM, a VRAM lower bound and phase times; a VRAM figure read
from them is a lower bound, never a guarantee that a smaller card fits. Compare the same graph and seed across
hosts before changing placement. A file's byte size is not its pipeline's
minimum VRAM. Passing code tests is separate from container, GPU and
real-device acceptance.


## Family scene retention

Configured illustrated mode keeps its existing scene contract and cold-worker
admission. New Family scene operations carry a server-owned retention epoch;
ordinary requested drawings and historical operations without that marker keep
their original archive behavior. This change does not purge older archives.

Core holds a marked scene only on its image operation in a private buffer (8 MiB,
the existing qualified output pixel limit; the complete BSON document must remain below 15 MiB). Status and
list queries never load the buffer. Temporary scenes are excluded in Mongo
before list limits from Atelier/conversation galleries and the existing Family
painting pool. Conversation activity extends retention for ten minutes, only
while the original deadline is still live. An expired epoch cannot be revived.
Canonical conversation deletion, inactivity or explicit end removes unkept
bytes and the request/graph text while preserving native job, hash, admission,
result and release identities. A late renderer cannot recreate that content.

The existing frame receives `operation.retention` with `epoch`, `temporary`,
`kept`, `expired`, `expiresAt`, and the original `keep` identity/state when any.
The Family session image endpoints are private and use `Cache-Control:
private, no-store`:

- `POST .../images/:id/keep {requestId}` accepts one explicit keep intent.
  Its durable claim precedes archive I/O. Original bytes, hash and acceptance
  date fix the content-addressed archive location across a crash or lost reply.
  Existing server housekeeping resumes accepted claims; GET never copies.
- `GET .../images/:id/keep?requestId=...` returns the exact original receipt or
  `null`. It remains an opaque reconciliation path after session deletion;
  the normal image route still requires the canonical session.
- `POST .../images/retention/end {requestId,epoch}` closes only that epoch.
  One opaque receipt is anchored to its original image operation before erase.
  `GET` with `?requestId=...` reads that receipt without another effect.
  A later request for an already ended epoch identifies the original request,
  and does not impersonate a receipt for the new UUID. The next scene may
  atomically create a fresh retention epoch in the existing illustrated mode.

Only a completed keep enters the existing archive and Family painting pool.
An already accepted keep survives end/expiry/deletion using the same identity;
new keeps after an end or expiry are refused. UI page hiding has no server
side effect; explicit conversation replacement uses the exact end endpoint.

Terminal worker output removal is a separate CPU-only native operation keyed
by the original job UUID, output index and SHA-256. It validates its original
locator, inode and bytes, journals intent, unlinks and synchronizes the output
directory before acknowledging removal. Core retries an uncertain removal
using the same identity through existing housekeeping/recovery. A pending or
missing receipt never claims the worker file is gone. Before accepting a new
marked scene, Core requires `/system_stats` to advertise
`outputRemoval.contract: "agentx.image-output-removal/v1"`, and repeats that
read-only qualification before dispatch. Missing or foreign proof refuses
initial acceptance; losing it before dispatch refuses that send. Generic images
retain their existing readiness contract.
Already accepted operations keep their own cleanup/recovery identity when a
worker is replaced or becomes unavailable; no release or restore bypass is added.
All validation for this change uses synthetic CPU fixtures, not a live render
or measured latency/VRAM acceptance.
