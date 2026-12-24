# Verified phone media processing

DiskX composes verified USB imports, Core analysis, Immich and owner review.
The copy worker remains independent: it never waits for an inference, Immich
scan or Core deployment. A phone stays read-only until the owner uses its
separate selected-cleanup confirmation.


### Media inventory and analysis coverage

The Photothèque has a separate **Images sur Media** view. It browses the
configured Media image root using Data’s existing paginated index, including
files that lack a processing card. The inventory total counts file paths
(including copies and active exclusions), not distinct content or USB review
jobs. A current content fingerprint is necessary to credit the file with a
saved AgentX analysis. Files without a verified fingerprint are marked
unconfirmed rather than counted as unanalysed. A preview reads one selected
file locally; it does not register an analysis, change originals or resume work.

Browser previews and verified Media analysis use the same local resize path.
Core checks the opened file, digest and privacy rules before decoding. If
Sharp cannot decode a HEIF image with HEVC compression, its metadata must
still pass the 40 million pixel limit. A short-lived Node process uses the
pinned `libheif-js` WebAssembly decoder on the verified bytes. It reads the
primary image, applies HEIF container transforms and checks the dimensions
again. Only the JPEG preview returns to the caller, at most 1200 by 900
pixels with no enlargement. The original stays read-only.

One HEVC child can run per Core or CLI process, with at most one waiting
reader. The child has a 15-second deadline, 512 MiB of WebAssembly memory
and a 64 MiB V8 old-space limit. The Linux image also uses `prlimit` from
`util-linux` to cap CPU time and virtual address space. A rejected, corrupt
or timed-out preview leaves the image unavailable before any model attempt.

The owner summary separates two decisions before applying page filters.

- **Images Media à analyser** counts distinct current SHA-256 identities
  without a completed image proposal with a description in the configured
  library. The summary also gives the number already analysed, redundant
  copies, excluded files and individual files awaiting identification.
  Invalid paths, Spotify caches, excluded hashes and matching hidden source
  groups follow the same rules as **Images sur Media**. A stale fingerprint
  cannot identify an image for analysis or link it to a hidden folder.
- **Imports USB à trier** opens the review filter across visible completed
  import cards with no approved owner review. Reviewing a card leaves its
  analysis intact. Frame membership is independent of review.

Core obtains the identity counts from Data's bounded read-only
`GET /api/v1/storage/files/image-identities` and returns only aggregates
to the browser through `mediaInventory`. Refreshing either view updates the
Media count. Older Data versions and inventories over 100,000 paths retain
the raw indexed total when available. Missing coverage or an inventory
with only unidentified files shows a dash. No missing count implies zero.

The native processing queue below only accepts verified phone imports. Media
analysis is a separate workflow: reuse current verified content and existing
metadata before submitting any remaining inference through the heavy-work
queue. Do not use the Media file count as its backlog or manufacture USB receipts
for Media. Keep manual review, frame membership and the analysis pause independent.

### Operator batches for Images sur Media

`core/scripts/photo-media-analysis.cjs` accepts a single JSON object on stdin
in the Core environment. Keep input, output, searches and queue receipts outside
Git. The command never creates a USB receipt or an Immich asset. It leaves the
USB admission control, owner review and frame decisions untouched.

1. Prepare a read-only selection. For example, from the repository root run
   `printf '%s' '{"op":"plan","page":1,"limit":1}' | node core/scripts/photo-media-analysis.cjs`.
   Optional `search` uses the same indexed search as the browser. One page
   contains at most 36 paths. Keep the returned `plan` unchanged. The optional
   limit is one or two distinct current SHA-256 values. Planning reads no
   originals and performs no inference. It skips exclusions, stale or missing
   fingerprints, unsupported preview formats, files over 24 MiB, USB-owned
   content and held attempts. A certified refusal remains selectable by
   an explicit operator. Use `next` below for bounded progress across pages.
2. A null `queue` means no selection or no dedicated target. Configure
   `mediaAnalysisHostId` in private `config/photo-import/processing.json`
   with the exact Core inference host ID. Its first explicit `pinnedModels`
   entry owns the model and context. The plan binds the endpoint and pin.
   Prepare a fresh plan after provisioning. This command never changes a
   pin, submits a queue request or falls back to the shared analysis route.
3. With approval for the exact images, use the returned queue fields
   (`kind`, `key`, `hosts`, `estimatedMinutes`) in an
   [operator request](HEAVY_WORK_QUEUE.md#custom-coding-work). Supply the
   session and task reference, permitted window, title and executor
   `{ "mode": "operator", "receiptRef": "..." }`. Reserve it and save
   the dispatch from `begin-operator`. Send the script `op` set to `run`,
   the original `plan` object, `queueId`, `dispatchId`, `receiptRef` and
   `confirmation` set to `ANALYZE_ONLY_SELECTED_MEDIA`. The command rechecks
   the queue, current route and available window per image, requiring over
   four minutes remaining. It verifies vision support, checks the current
   index page and rehashes the opened original under the read-only photo
   mount. Only a bounded JPEG preview goes through Core's local inference
   admission. Images run sequentially.
4. For an interruption or a lost reply, send `op` set to `status` and the
   same `plan`. Each library and SHA-256 has one durable Mongo record in
   `photo_media_analyses`. A completed image is reused, including when a
   later page contains a copy. After confirming the original process has
   stopped, the same active dispatch can continue pending images. A
   `refused` receipt means Core confirmed that nothing reached the model.
   Correct the cause, verify the reservation, then explicitly invoke `run`
   again. Prior refusal receipts and attempt IDs are retained. A running
   or uncertain record requires checking its original attempt. An invalid
   model response also stays held. No timeout, new plan or restart repeats
   those images. A fresh page can select other eligible content. Complete
   the original operator receipt only after proving native release.

By default the queue reserves both `nasHost` and the inference endpoint.
If a separate data service on that NAS owns read-only access, set the
optional integer `mediaAnalysisReadPort` (1–65535) with the readiness gate
below. Only the port of the NAS reservation changes. Reserve the real data
service, distinct from the vision endpoint. Check the queue topology and
exclude conflicting writers before enabling concurrent work. Physical
resource claims and whole-machine reservations still apply. A port change
requires a new plan. Existing cursors, receipts, file verification, import
jobs and inference routing are unchanged.

The private `processing.json` can also set `mediaAnalysisReadinessPath` to
`/agentx/media/ready` or another same-origin path. Use up to 128 ASCII
characters, slash-separated segments starting with a letter or digit and
containing only letters, digits, hyphens and underscores. With this option
the Media operator checks readiness for **each** image after verifying the
original and before claiming it. The GET sends no photo data, follows no
redirects and has a two-second deadline. Only HTTP 200 with
`Content-Type: application/json` (optional UTF-8 charset) and the following
two fields in at most 1,024 bytes opens an attempt.

```json
{"contract":"agentx.media-analysis-readiness/v1","ready":true}
```

Serve a fresh result from the same gate that controls generation. A closed
gate can return HTTP 503. A refusal, timeout or malformed probe leaves that
image untouched and stops the batch. Check `status` and resume explicitly
within the original active reservation. Changing this option requires a new
plan. Omitting it preserves the previous behavior. This check cannot reserve
the gate. If it closes after the probe, an ambiguous inference result remains
held under its original identity. Readiness never clears existing attempts.

The Media browser shows the saved description under **Description proposée**.
A completed USB description takes precedence. Hidden sources and obsolete
fingerprints do not contribute to coverage. Media-only proposals remain
separate from the USB review queue and portable registry. Opening the page
runs no operator command.

### Selecting the next Media batch

To find work during a scheduled window, send this JSON on stdin to the
same CLI. All fields except `op` are optional. This example uses the defaults.

```json
{"op":"next","cursor":null,"limit":1,"maxPages":8,"search":""}
```

Each call reads at most `maxPages` Data index pages (1–24). It stops at
the first page with eligible content and prepares the usual `plan`, `queue`
and `pageSummary` for up to `limit` distinct images (1–2) on that page.
The command reads no originals, probes no model, creates no attempts and
submits no work. It skips every existing Media receipt, including a certified
refusal, and every USB card. The explicit operator retains their recovery.

- `pagesRead` counts the pages read by this invocation. If no candidate was
  found, `plan`, `queue` and `pageSummary` are null. Continue with
  `nextCursor` when present. A nonempty plan with a null queue means the
  dedicated target is missing. Resolve that before advancing.
- Keep the opaque `nextCursor` and exact plan together outside Git **before**
  submitting anything. Plan preparation generates a fresh operation ID.
  If a reply is lost, reconcile the saved queue request and use `status`
  with the original plan. Advance only after handling the selection or
  explicitly deferring unstarted work. An uncertain dispatch retains its
  identity and requires independent reconciliation.
- Pass the saved cursor as `cursor` with the same library and search. An
  unreadable index or invalid cursor refuses the call. Retain the last good
  cursor on failure. Within a page, ascending SHA-256 order advances past
  the last selection even if the item is still pending. This keeps one
  unreadable file from monopolizing a pass.
- `passComplete:true` and `nextCursor:null` mark the end of this traversal.
  Handle any returned plan first. Data pages use the existing live inventory
  order. Insertions, index refreshes or tied timestamps can move files between
  pages. Start another pass with a null cursor in a later window and use
  `mediaInventory` for coverage. Completion of a pass alone cannot prove
  that every indexed file has a description.

## Flow and ownership

### Global owner photothèque

The Personal menu and DiskX link `/diskx/photos`, which browses completed image proposals from the configured managed
library across all imports, one entry per content SHA-256. Search, review,
privacy, frame and quality filters apply in Mongo before bounded 60-card
pagination. Counts describe photos in the entire eligible collection before filters.
Suggestions require a positive model proposal, good technical quality, no privacy
review flag and no prior frame rejection. A conservative text gate excludes
proposals describing documents, paper sheets, screenshots or cover art; it does
not reclassify the original analysis or treat OCR alone as document evidence.
These gates reduce obvious mistakes without guaranteeing editorial suitability.
Already selected images stay in the frame view. Failed or
unknown attempts, videos and metadata-only cards remain in the import workbench.
Ordering has a deterministic content-identity tie breaker. The owner-only
`POST /api/phone-media/processing` operation `library` returns only the current
proposal, extracted facts, human choices and bounded pending-decision intent,
without historical analysis or internal reconciliation journals.

The UI retains filters in its URL, supports a page jump, comfortable/compact
layouts, a large keyboard-accessible viewer and up to four comparison choices
across pages. Each card exposes **Ajouter au Cadre**, or removal when selected,
and **Écarter cette photo**. Rejection records an explicit false frame decision;
the photo remains in all images and can be selected again. It does not approve
metadata or reject its entire similar-image group. Human review and frame changes reuse the existing version-checked
decision services and portable exports. Unacknowledged browser or Core intents
remain visible and reuse their original identity; other decisions stay disabled
until reconciliation. Unsaved description edits require confirmation before
leaving the viewer. Comparisons alone write no decision.

The optional `similarity: "grouped"` view presents one representative per close
visual group, after filters and before pagination; `similarity: "all"` retains
every image. Suggestions default to grouped, other views to individual photos.
`group` opens one SHA-256 group identifier without collapsing its matching
members. Group counts and matching photo counts remain separate; overview
counters always count photos. Group representatives use the requested stable
sort, not an aesthetic ranking. Search can reveal a different member of a group.

Core's replaceable `PhotoLibrarySimilarity` index binds each member to its
content SHA and exact current Immich asset ID. Missing or stale entries remain
individual photos, with coverage visible. The operator-only command
`core/scripts/photo-library-similarity.cjs` reads bounded existing previews,
computes pHash/dHash plus colour and aspect checks, and atomically publishes one
library-scoped index. It takes `{ operationId, queueId, dispatchId }` on stdin
inside Core's configured environment and checks the existing operator queue
dispatch/window before reads and publication. It never resumes processing,
scans Immich, calls inference or changes a card, original, frame choice or review.
At most 10,000 eligible cards are accepted per operation. Interrupted builds
leave the prior index visible; the same completed operation returns its index.
Similarities are indicative and require complete-link membership to avoid
transitive chains. No group authorizes deleting or selecting its members.

Both media entries show the durable photo control, including unknown reads and
already admitted writers. Browsing never enrolls an import, scans Immich, resumes
processing or invokes inference. The import's enqueue button is disabled while
paused or control status is unavailable. Review and frame choices remain usable
while paused. Garder/Archiver remain occurrence-level labels in the original
import workbench, linked from the global detail view; neither moves originals.

### Import processing

1. The NAS capability reads existing Media manifests and verification receipts.
   A whole-import watcher revisits pending receipts as new files arrive. The
   optional `autoProcess` setting enrolls the latest import runs automatically;
   otherwise the owner chooses **Analyser cet import et ajouter à Immich**.
2. Core plans batches of at most 24 occurrences in its heavy-work queue. One
   durable Mongo slot serializes processing across Core processes. Native
   resource admission and the existing `analysis` route retain their owners.
3. Under that window, the NAS rehashes verified originals and creates hard links
   in `<import-root>/.agentx-import/immich-library`. Each SHA-256 has one managed
   reference across imports. Nothing moves or overwrites an original. Cross-
   filesystem links refuse instead of silently making another copy. XMP/AAE
   companions remain backed up and are not standalone gallery assets.
4. A dedicated Immich external library indexes that managed directory. Core
   checks its sole import path before requesting a scan. Original path, library,
   size and the applicable Immich checksum must match the verified reference.
   External libraries may use SHA-1 of `path:<exact-original-path>`; legacy
   assets may use content SHA-1. Neither replaces the NAS SHA-256 readback.
   Assets whose metadata extraction is still pending are revisited. Core
   observes indexing queues and metadata;
   accepting the scan is not completion.
5. Immich supplies EXIF, OCR and existing named face groups. Core records those
   extracted facts separately from a bounded vision proposal. Images use a
   decoded Immich preview, including HEIC originals; videos receive metadata
   cards without an image-model invocation. Models do not guess identities.
6. Content cards and human corrections remain in Core. Immutable, versioned JSON
   cards also live under `.agentx-import/gallery-cards`, outside originals and
   outside the Immich directory. No original or backed-up XMP is rewritten.
7. Owner review synchronizes only managed review/label tags in Immich. Existing
   human descriptions and unrelated tags remain unchanged. A separate explicit
   frame choice changes membership of the configured frame album.

### Durable tags in a read-only Immich library

Before changing tag membership, Core asks the NAS to persist a complete tag set
in an AgentX-owned XMP beside the **gallery reference**. This is a separate
regular file, never another link to original media or a backed-up companion.
The gallery stays mounted read-only in Immich. This lets later metadata
extraction read the intended tags even when Immich cannot write a sidecar.
See [Immich's XMP behavior](https://docs.immich.app/features/xmp-sidecars/).

The NAS retains an immutable write intent and monotonic owner-review revision,
atomically publishes the sidecar and checks its bytes. An unknown XMP, edited
sidecar, symlink or hardlink refuses. A lost writer lock requires observation;
it is never removed by age alone. Replays use the same write ID and tag set.
A pending marker cannot replace a newer owner review. Original unrelated tags
are merged with the managed labels; incomplete historical snapshots refuse
rather than silently truncating human tags. No description, date or other
human field is placed in this tags-only XMP.

Core waits for sidecar/extraction jobs to settle and reads tag membership back
before acknowledging synchronization. A missing tag or unavailable extraction
remains a reconciliation error. Use DiskX for durable managed review; direct
Immich metadata edits retain Immich's own read-only sidecar limitation.

The original filename and folder grouping are retained where safe, allowing
matching Live Photo names to remain adjacent when their first content references
share a run/folder. Global content deduplication is not a guarantee that every
camera pair is represented as one Immich Live Photo.

## Instance configuration

Core reads `<instance-root>/config/photo-import/processing.json`. No key or model
name belongs in this file. Its SSH identity reaches one NAS forced command and
its known-host file pins that host. `nasHost` identifies the existing physical
resource in Core's heavy-work topology.

```json
{
  "version": 1,
  "sshTarget": "media-user@nas.example",
  "identityFile": "/instance/config/photo-import/collector_ed25519",
  "knownHostsFile": "/instance/config/photo-import/nas_known_hosts",
  "nasHost": "http://nas.example:3180",
  "libraryId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  "originalPathPrefix": "/external/phone-imports",
  "frameAlbumId": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  "autoProcess": false
}
```

The NAS forced command calls the immutable installed product release:

```sh
node /srv/instance/native-tools/photo-import/releases/REV/integrations/photo-import/processing.cjs --config /srv/instance/config/photo-import/receiver.json --ssh forced
```

Only bounded base64 JSON operations are admitted: projection, its status, card
export, versioned gallery tag sidecars and bounded import reads. Callers supply identities, never paths or shell
fragments. The receiver configuration and approved duplicate-source mappings
remain operator-owned. This bridge works with the phone host off.

Mount only the managed gallery into Immich, read-only, at `originalPathPrefix`.
Create a dedicated external library with exactly that import path and no other
path or exclusion pattern. Keep its ID and the selected album ID in private instance configuration.
Add the same optional `albumId` to the existing `photo-frame.json`; its trusted
directory continues to work alongside the album. Frame image delivery checks
current membership again, so a removed imported image cannot use an old URL.

Core keeps the existing sole Immich key. In addition to the read permissions in
[photos](PHOTOS.md), processing uses `library.read`, `library.update`, `job.read`,
`tag.create`, `tag.asset`, `album.read`, `albumAsset.create` and
`albumAsset.delete`. Library/album provisioning is an operator action. Description
write enablement is not required. Configure an existing vision-capable `analysis`
route through the normal routing controls; this feature changes no model or pin.

The operator can provision the empty dedicated library and private album from
inside Core with `node scripts/provision-photo-processing.cjs BASE64_JSON`.
The plan contains `operationId`, `libraryName`, `albumName` and
`originalPathPrefix`. Core records each creation fence before its effect and
reconciles lost replies through exact inventory matches. Reuse the original
plan/UUID; an uncertain missing creation is not posted again. Provisioning
uses `user.read`, `library.create` and `album.create` in addition to the above
scopes and starts no scan. Mount the empty managed directory first, then save
the returned IDs in private configuration before enabling processing.

The managed import library is excluded from Core's general family search,
details and thumbnail reads. The explicitly selected frame album can display
chosen images through the frame route. This does not configure Immich's own
sharing or user permissions.

Janitor protects the import ledger, managed references and the content-addressed
`Originals/<prefix>/<SHA-256>` layout; hard-linked references cannot turn their
canonical originals into cleanup candidates.

## API and recovery

### Explicit retry after a verified admission refusal

`core/scripts/retry-photo-analysis.cjs` creates one operator-owned attempt for
an image whose previous result is explicitly `not-attempted` after a reconciled
`RUNTIME_INFERENCE_ADMISSION_DENIED` before provider dispatch. It refuses ordinary
failed proposals, unknown outcomes, active claims and changed evidence. Enqueueing
the same sources still reuses existing results; it does not implicitly retry them.

An execution plan binds `operationId`, new `analysisId`, `previousAnalysisId`,
`reconciliationId`, content `sha256`, `previousAnalysisSha256`, `configHash`,
`targetHash`, `queueId`, `dispatchId`, `receiptRef` and the explicit confirmation
`RETRY_VERIFIED_NOT_ATTEMPTED`. Hashes are SHA-256 of the corresponding JSON
value: previous analysis, `[libraryId, originalPathPrefix, nasHost]`, and the
existing routed `{model, host}`. Clients do not configure a different model.

Before execution, plan a diagnostic operator window in Core's heavy-work queue
with key `photo-analysis-retry:<operationId>`, the existing NAS and analysis
hosts, and the same private receipt path. Wait for the active batch to finish
naturally, reserve and begin that exact request through the native operator.
The script requires its dispatch identity and at least four minutes remaining.
Pass the reviewed plan as base64 JSON in `PHOTO_ANALYSIS_RETRY`, then run the
script from Core's application directory. A reviewed standalone operator artifact
can use `PHOTO_ANALYSIS_RETRY_STDIN=1`; this does not patch or restart the server.

The existing full-batch writer excludes concurrent photo work and maintenance.
The script rechecks the verified projection and exact Immich asset, takes the
existing decoded preview and calls Core's analysis capability once. It preserves
the complete previous analysis under `analysis.retry.previousAnalysis`; the old
portable card stays immutable. The new card uses a new analysis identity and
records `retryOf`. EXIF facts, model proposals and human review/frame choices
remain separate. No original or owner decision is rewritten.

A repeated completed request reads its existing result without another model
call. A lost claim, provider or export response retains the exact attempt and
an unknown writer fence; neither elapsed time nor a repeated command permits
another inference. A malformed but completed response becomes a failed new
card, without automatic retry. Completion requires portable export, settled
indexing and release of that attempt's writer. The operator then records its
native queue receipt and verifies the photo control retains the owner’s chosen
state. A paused control refuses retry admission too: any temporary opening needs
explicit owner authorization, and a requested pause is restored before closing
the operator window. Completion never authorizes a broader FIFO restart.

### Pausing new photo processing

An owner can explicitly reconcile one or two unfinished images **without
resuming general processing** with
`core/scripts/reconcile-selected-photo-analyses.cjs`. Its stdin plan names
`operationId`, `queueId`, `dispatchId`, `configHash`, `targetHash`,
`controlRevision`, `controlRequestId`, `receiptRef`, the confirmation
`ANALYZE_ONLY_SELECTED_IMAGES_WHILE_PAUSED`, and at most two `items`. Each item
binds `sha256`, a new `analysisId`, `previousAnalysisId` (null for a first
attempt) and `previousAnalysisSha256` (the digest of null when absent).
Eligible content has no prior analysis, or an exactly identified completed
invalid proposal (`failed` / `PHOTO_ANALYSIS_INVALID`); running, unknown,
successful and other failed attempts refuse.

The diagnostic operator queue key is `photo-analysis-reconcile:<operationId>`.
Its hosts are the current NAS and routed analysis endpoints; its exact receipt,
dispatch and window must match. The native writer checks a persisted selected
batch and the unchanged pause receipt at the same CAS boundary as maintenance.
Normal FIFO admission stays closed throughout, including after a restart or
when another worker races the selected attempt. Each model dispatch rechecks
the pause, window, original reference and exact Immich asset. Facts, human
reviews and frame decisions stay unchanged; previous analyses are retained
under the new attempt's history, and new cards are exported immutably.
An uncertain claim, provider call, export or release keeps that exact writer
fenced for observation. A completed invocation reads back its receipt without
another model call. There is no automatic retry, scan or general resume.

Historical failed batches retain their original outcomes and release receipts.
Audit their occurrences against current import receipts, current content cards
and queued occurrence identities before deciding what remains. An old partial
progress count does not establish current coverage. Missing occurrences can be
explicitly enrolled for later processing while the pause remains in force;
enrollment does not replay their old failed operation.

The owner pauses photo admission through the existing queue operator:

```sh
agentx-work-queue photo-status
agentx-work-queue photo-pause --actor operator --id REQUEST_UUID --revision CURRENT_REVISION
```

`--id` identifies this control intent, not a batch or queue request. Read the
current revision first and retain the same identity and arguments after a lost
reply. `photo-status` reports the latest control receipt and any admitted photo
writers; an uncertain response is a reason to observe, not launch again.

The control is stored on Core's existing runtime coordination document, beside
the photo writer fence. It has no expiry or scheduled resume and survives Core
restart. Its admission check and writer acquisition share one atomic boundary.
Paused processing skips discovery and new claims. Existing admitted work can
finish; native observation and exact release remain available. An UNKNOWN writer
keeps its original fence and needs its original reconciliation. Pause never
cancels a batch or a queue request and never clears an active writer.

Configuration remains present: the managed library's family exclusions, photo
reads, review and frame choices retain their existing permissions. Public GET
still returns configuration availability only. The existing owner-only POST
adds `control`, `pause` and `resume`; control writes accept only a request UUID,
an expected revision, and the explicit confirmation required for resume.

Resuming requires `photo-resume` with a new control request UUID, the fresh
revision and `--confirmation RESUME_PHOTO_PROCESSING`. It opens admission;
native queue windows and resource checks still apply. Retained future
reservations do not start work while paused. If an old reservation expires,
move that same request through the native queue before a supervised restart.
Selecting a later night window is a separate owner decision, never an automatic
consequence of pausing or elapsed time.

For the first installation, a reviewed copy of this same owner implementation
can stage the control on the existing runtime document with a legacy model.
That stored value is not enforced by an older Core: retain the native FIFO hold
and bounded maintenance drain until the reviewed Core revision is installed.
Verify the original control identity and paused state after the new process
starts. Do not replace the shared configuration or remove library exclusions
to imitate a pause.

### Draining before Core maintenance

Core records a durable batch writer in the runtime coordination document
before claiming a photo worker slot or crossing the queue dispatch fence.
Maintenance acquisition and writer admission exclude each other in that same
Mongo compare-and-set. The writer covers projection, indexing, the gaps between
image calls, metadata cards and portable export. It changes no inference,
Benchmark or Profiler admission.

The Bash launcher requests the existing bounded runtime drain when its only
blockers are active photo writers and drainable background inference. Core's
photo monitor stops admitting batches during that drain; an already admitted
batch continues normally. The writer releases only after the native batch is
completed and Immich indexing is settled. The maintenance lease then keeps new
batches out across the recreate, even when process-local drain advice clears.
After lease release, the monitor resumes the existing FIFO and reuses completed
content cards. A drain timeout withdraws the advice and refuses maintenance;
it never terminates a batch.

An unstarted validation/reservation refusal releases only its own writer and
leaves the selection queued. A lost begin response, unknown model/scan/export
outcome or process crash retains the original identity and durable fence.
Neither elapsed time nor a terminal queue alone clears that fence. Completed
batches with settled indexing can be observed after a restart; uncertain effects
require native reconciliation. Runtime coordination lists the writer without
its process proof and names it in deployment blockers. Unknown writers also
raise the existing runtime quarantine alert.

For the first installation on a version without this protocol, its drain
endpoint does not protect photo batches. Through the existing queue operator,
observe the active batch's natural completion, queue release and settled
indexing. Active work prevents even a future reservation on the same resources.
At that boundary, reserve the earliest unstarted FIFO photo request in a future
window, preserving its identity and selection with the current queue revision.
If the monitor starts another batch first, the reservation refuses: observe that
batch and wait for its natural boundary instead. After a lost reservation reply,
read the same request before any retry.

The future reservation prevents dispatch, but an older monitor can still claim
the worker slot before `begin` rejects that reservation. A free-slot snapshot
therefore does not establish a safe first-install boundary. Also qualify a
reversible entry fence on the old monitor, under the owner's maintenance scope,
and prove that any preflight/configuration read already in flight has settled.
The reservation keeps those older preflights from crossing dispatch while the
entry fence prevents later claims. A fresh refusal from the same serialized
native monitor after fence publication, followed by repeated zero-slot,
zero-analysis-claim and idle-indexing reads, supplies that quiescence evidence.
Keep the original process identity and native receipts; elapsed time alone
does not prove it.

An instance using configuration-loader refusal as this temporary fence keeps
the configuration file present and verifies that private-library access fails
closed. Removing the file can remove that library's exclusion from family
reads. Preserve exact original bytes, ownership, mode and extended attributes;
record any temporary photo-interface unavailability and the restoration plan.

Only after that evidence, deploy through the ordinary maintenance gate. Keep
both the entry fence and future FIFO reservation until the new Core and the
deployment's terminal receipt are verified. Restore the temporary fence exactly
before moving the same reservation back through its native operator, respecting
other accepted windows. Observe actual progress and a complete resumed batch,
with prior result identities and human decisions unchanged.
If any identity or launch is uncertain, stop the installation and observe it.

`GET /api/phone-media/processing` returns configuration availability only.
The owner-only POST endpoint admits `page`, `enqueueRun`, bounded `enqueue`,
`review` and `frame`. Family/demo restrictions match the phone workbench.
Configuration, file paths, model selection and Immich credentials are never
browser inputs. Cards keep extracted metadata, proposals, review and frame
selection in separate fields.

Whole-import enrollment watches every manifest page without requiring the phone
to stay connected after copying. A pending receipt is revisited; it is never
treated as processed. Content already analyzed reuses its card across imports.
An incomplete USB enumeration still reports its original limited coverage.

Scan dispatch and each model attempt have durable fences before effects. A
restart or lost result retains the original queue/batch/analysis identity and
holds the lane for operator reconciliation. It does not launch a second model
attempt or scan. New heavy effects check the original planned window; upstream
work still active or paused prevents a completion/release claim. USB copies
continue independently during this reconciliation.

Human decisions have stable write IDs and optimistic revisions. Set membership
is reconciled after a lost album/tag response; portable exports reuse the same
version. The server retains the original pending decision so another browser
can resume it. A changed album/library cannot redirect an uncertain choice.

Unit/integration/browser checks use synthetic media and mocked Immich/inference.
For a proven `RUNTIME_INFERENCE_ADMISSION_DENIED` before provider dispatch,
Core's operator `core/scripts/reconcile-photo-admission.cjs` can close the exact
running claim as a failed, **not-attempted** metadata card. It requires the
original batch/dispatch/analysis identities, operator evidence that the old
worker terminated, no overlapping runtime authority and settled indexing.
The same recovery ID is idempotent; timeouts, possibly dispatched calls and
other errors refuse. This performs no inference and changes no human decision.
Supply the reviewed plan as base64 `PHOTO_ADMISSION_RECOVERY`, from Core's
working directory. An operator delivering the reviewed script through stdin
also sets `PHOTO_ADMISSION_RECOVERY_STDIN=1`; it runs in a separate Core-side
process and changes no loaded server module. The queue's original dispatch
is reconciled separately through the native queue operator and its receipt.

### Closing a known index failure without replay

`scripts/reconcile-photo-index.cjs` is the photo owner's bounded operator path
for an original `PHOTO_INDEX_RECONCILIATION_REQUIRED` caught in the index phase,
before this batch has started any analysis. It closes the batch and its exact
queue dispatch as **failed**, preserving partial index effects, selection,
projection receipts, existing cards and human choices. It does not start another
scan, model call, export, batch or reservation.

First verify the served worker's source boundary and native receipts: its original
projection returned, its scan was acknowledged, the bounded index wait threw,
and that worker handed off the exact failed batch rather than continuing. Record
this evidence outside Git. Neither age, an expired window, an idle upstream nor
a missing process alone proves termination. Lost scan replies, unknown calls,
different failures and any analysis by this batch require their own native owner.

From Core's working directory, supply a bounded base64 JSON plan in
`PHOTO_INDEX_RECOVERY` and run `node scripts/reconcile-photo-index.cjs`:

- `{ "op": "inspect", "processingId": "<original-batch-UUID>" }` is read-only.
  It binds the original batch, queue, dispatch, worker process, projection digest
  and failure revision. Two stable reads check the fixed managed library and its
  assets; all indexing queues must have settled. Reused terminal cards are kept;
  running selected analyses or any analysis by this batch refuse.
- A reviewed close plan has `op: "close"`, a stable recovery `operationId`, the
  original `processingId`, `queueId`, `dispatchId`, `processId`, inspected
  `bindingHash`, an `actor`, a private `receiptRef`,
  `proof: { originalWorkerTerminated: true, sourceBoundaryVerified: true }`, and
  `confirmation: "CLOSE_FAILED_INDEX_WITHOUT_REPLAY"`. Use the instance's native
  operator lease and current owner authorization. These proof assertions attest
  the operator's verified evidence; they are not independent authentication.

The terminal failure intent is saved on the existing batch before release.
Only its exact `UNKNOWN` writer, with no other writer, maintenance, workload or
inference, can be removed by a compare-and-set that atomically records its proof
in the existing runtime release journal. After fresh stable upstream reads, Core
rechecks the prepared batch, worker slot and uncertain queue dispatch before the
runtime CAS. The operator lease still covers concurrent operator changes across
these records. Another holder or changed identity refuses release.
The batch retains the release receipt and the native queue receives the same
failed outcome. A terminal queue or a missing writer without that original
release proof cannot substitute for it.

After any lost reply, read the original batch and queue, and use the **same close
plan and recovery UUID** to finish only its saved handoff. Do not begin a second
recovery or a replacement batch. A prepared failure still holds the FIFO lane;
the existing monitor admits later authorized work only after native settlement.
Completed replays return the historical receipt without writes or new effects.

The owner module is self-contained against the existing Core models and queue.
For an older installed Core, an operator may deliver the **exact reviewed**
`src/services/photos/photoIndexRecovery.js` through stdin to a separate process
from Core's working directory with `PHOTO_INDEX_RECOVERY_STDIN=1`. Verify that
artifact's SHA against the reviewed source first. This installs no server module
and recreates no container; only the fixed new receipt field is admitted by the
side-process model on that legacy version. A normal merged build includes the
module and CLI. The first closure therefore does not require bypassing the
maintenance fence to install a new server image. Installation and live closure
remain separate from source/mock qualification.

Container installation, a real external-library scan, physical phone acceptance
and actual frame delivery are separately verified instance receipts.

## Private registry export

The [portable registry export](PHOTO_PORTABLE_REGISTRY.md) reads the existing
card and decision collections for an explicit private operator selection.
It starts no processing and is not a relocation or complete backup.
