# Native Secretary evidence and watchdog

Private recall keeps a durable per-document writer in Core while RAG indexing
is in flight. Forgetting first hides the document and records the permanent
forgotten marker. `OWNER_RECALL_FORGET_PENDING` means the old writer still needs
settlement; it is not a completed erasure. A terminal late index removes its
vectors before releasing its writer. A lost RAG response retains
`OWNER_RECALL_WRITE_PENDING` across restarts; no timeout permits takeover.
Recovery requires evidence that the exact remote operation settled, never
deleting its writer merely because it is old. Repeating a settled forget is
safe. Source deactivation remains distinct from the owner's permanent forget.
Forgetting removes search access; preserved originals and backups have their
own retention and are not deleted by this operation.

Recall delivery identities cover dates, people and preserved source metadata.
Core updates metadata-only corrections without re-embedding unchanged indexed
text. Existing records migrate when next supplied; installation starts no bulk
re-indexing. Indexing live sources remains subject to native admission.

For a separately versioned reading objective without resetting general page
receipts, see [objective review](OBJECTIVE_REVIEW.md). The existing catch-up
status also projects content-free archive and objective progress.
Bounded campaigns resume through the same Core queue; see
[objective continuations](OBJECTIVE_CAMPAIGNS.md).

`secretary_evidence.py` preserves complete private Gmail sources, bounded read
pages, resumable reviews, attachment hashes and the existing accounting export.
It reads Gmail through `gog`; it does not send mail, change mailbox state or create
a second task/memory authority. Source-linked task/memory receipts still point to
Core. Private evidence stays under an external `--root` / `GMAIL_SECRETARY_ROOT`.

Configure `GMAIL_SECRETARY_GOG`, `GMAIL_SECRETARY_ACCOUNT` and
`GMAIL_SECRETARY_KEYRING_FILE` outside Git. `GMAIL_SECRETARY_CONTACT_QUERY` is an
optional private named-contact search; generic invoice/mailbox scopes are built
in. Existing contact inventory can remain in the private archive even when that
query is disabled. Accounting publication remains off until an owner sets a
destination; preserve the existing private `publish.json` deliberately.

The archive reader can machine-read images and scanned PDFs with locally
installed Tesseract (`fra+eng`) and Poppler (`pdftoppm`). PDFs use 200 dpi and at
most 12 pages. Rendering and all OCR pages share a 150-second deadline; no tool
is installed or invoked by the test suite. DOCX native text uses Python's standard
library. `ocr --limit N` works only on the external archive, without Gmail access.
The native next-page operation attempts at most one file after a quick collection.

OCR is recorded separately by file hash as `ocr_text_extracted`, never as native
text or visual acceptance. Unreadable/timeout attempts do not loop. Files still
need visual review and their threads cannot become complete. Existing archived
originals are reused; changed evidence reissues pages and preserves earlier
findings as partial. OCR does not expand Nestor conversation upload formats.

When a thread's evidence changes, page recording retains findings and task/note
receipts whose message and attachment citations still exist. Findings from
removed sources stay in the exact prior review under
`review-history/<thread id>/<content hash>.json`; they do not block new pages or
become findings about a different source. Only summaries for unchanged source
pages survive. Unresolved questions remain open, and earlier quality acceptance
does not certify the new revision. Current page citations are still validated.

Discovery retains every source ID, including replaced drafts. When a collected
thread omits a discovered ID, the collector checks that message individually.
Only a typed Gmail not-found response records it as unavailable; authorization,
network and unclassified failures keep the source pending. Immutable
`source-observations/` receipts back the `source-availability/` index.
Typed authorization and provider failures retain their own exact-message
observations before the error is returned; partial reconciliation preserves
the successful observations and retries only the remaining gaps. Rediscovery
reopens collection without removing those receipts. Native progress and raw
completeness report unavailable sources separately from uncollected sources.
Unavailable means the provider could not return the source; it does not certify
preservation, analysis or eligibility for mailbox cleanup.

`openclaw_gmail_secretary_watchdog.py` retains the stale-review, resumable
mailbox and auto-disabled-job handling. It requires explicit `--account` and
`--triage-job-id`. Choose one owner. The native OpenClaw cron command uses
`--watchdog-job-id`. The [Operations worker](../../docs/OPERATIONS_JOBS.md#secretary-health)
uses `--operations-legacy-id` to verify that the former watchdog is paused
and idle before probing Gmail or adjusting triage. Operations records each
failure and does not need OpenClaw's periodic non-error exit. Preserve
deliberate owner pauses.

No old installer containing private job IDs, contact prompts, or account paths is
shipped. Configure the existing native job after reviewing its current state,
with backup copies outside Git. Existing synthetic Python tests run through
`node scripts/test-native-tools.cjs`; this does not contact Gmail/OpenClaw.

Native source review follows [personal action review](personal-action-review.md).
My day keeps all findings in categories: owner actions, requests to clarify,
technical follow-ups and Secretary reading. Mail-derived personal tasks remain
proposals until accepted as owner actions. Existing
imports without an acceptance record are projected for review without a bulk
rewrite; platform alerts and assistant reading steps also leave the daily focus.
Review preserves the source note and records the decision and original title.
Dismissal is reversible and never records the proposal as completed. The human
capture and idea-promotion paths retain their explicit acceptance.

## One-time mailbox catch-up

`mailbox_backfill.py` copies every discovered but uncollected thread into the
same private archive, back to back and without a model, then stops. It is the
catch-up job, not a schedule: start it once (for example as a transient
`systemd-run --user` unit on the native host), let it finish, and leave the
steady Secretary run to handle new mail.

It first finishes any incomplete discovery and adds mail newer than the
completed inventories, then collects threads newest first through the same
read-only `gog` collector and attachment store. Provider calls are spaced
(`--min-interval`, default 0.2 s) and transient failures are retried with
backoff; several failed threads in a row stop the run as `stopped`, since that
means quota, credentials or network. Every collected thread survives an
interruption, so running it again resumes. `--max-threads N` makes a measured
trial run.

Only one runner works on an archive (`backfill.lock`, taken over when its
process is gone). While the lock is fresh, the triage-driven `native_next`
skips its own collection and keeps reviewing pages. `--status` prints
`backfill-status.json`: phase, threads collected and failed, remaining, rate,
ETA and provider calls. Failed thread ids are kept in `backfill-errors.json`.
Neither file contains message content.

```bash
python3 integrations/secretary/mailbox_backfill.py --root "$GMAIL_SECRETARY_ROOT" --max-threads 50
python3 integrations/secretary/mailbox_backfill.py --root "$GMAIL_SECRETARY_ROOT" --status
```

## Catch-up review of collected pages

`mail_catchup.py` reviews every unread evidence page back to back, then stops.
It replaces the two pages per triage turn for a large archive: each page goes
through Core's `/api/inference/generate` (`--task-type`, default `analysis`) with
a JSON schema, and is recorded by `evidence_record.record_page`, the same
validation the agent's `gmail_secretary_evidence` record uses. No OpenClaw
session or transcript is created, so a long catch-up never grows an agent's
session store.

Pages run by lane: named correspondence (`contact`), invoice attachments,
invoice mail, the rest of the mailbox, and Gmail promotions/social/updates/forums
(`bulk`) last. `--light-model` (with `--light-host`) sends the bulk lane to a
smaller model; `--lanes` restricts or reorders lanes and `--max-pages N` makes a
measured trial run. Before each page it reads Core's runtime coordination and
pauses while maintenance or a benchmark workload is active; Core refusals and
outages also pause on the same page instead of failing it. Invalid model output
is logged in `catchup-errors.json`; several failures in a row stop the run.

Nothing is written to the owner's tasks or memory. Findings retain their source
date and actor in `catchup-proposals.json` and go to Core's
`POST /api/secretary/catchup/proposals`. Current findings from recent authored
mail can become inbox ideas. Actions already linked to an existing task and
resolved/waiting/historical/uncertain findings become reconciliation signals,
never another accepted task or an automatic closure. Quoted/mixed pages require
reconciliation; drafts establish no sent action. Exact repeated assertions in
one message share a finding identity across pages. The file retains the Core
receipt and destination; an unreachable Core leaves it `pending` for the
next try. See [personal dossier review](../../docs/SECRETARY_DOSSIER_REVIEW.md).
Dad's desk shows the job's progress from `secretary_mail_desk.py
catchup` (counts only). `--instructions-file` adds private
owner instructions kept outside Git (for example which correspondence matters).
While `catchup.lock` is fresh, `native_next` leaves review to the catch-up job.
During its single verified live dispatch, the cursor returns `empty` with
`catchup: true` and pending counts without collecting or issuing another page.
The original request stays fenced. An unconfirmed response, stale owner or
mismatched dispatch still blocks review. The watchdog no longer holds triage
at catch-up cadence for deep review. `--status` prints `catchup-status.json`: phase, per-lane counts,
proposals, pages per hour, ETA, pause reason and last error, never content.

```bash
python3 integrations/secretary/mail_catchup.py --root "$GMAIL_SECRETARY_ROOT" --lanes contact --max-pages 20
python3 integrations/secretary/mail_catchup.py --root "$GMAIL_SECRETARY_ROOT" --status
```

### Steady review after the catch-up

Once the archive is caught up, the same job keeps it so: run it after each
archive sync with `--task-type mail_review` and no `--light-model`. It reviews
only the pages collected since the last run, then stops. `mail_review` is its
own Core task, so the Nerve Center routing table chooses the model and host;
the task stays on that host. Each page is one short request and nothing waits
on the answer, which suits a CPU-resident host and leaves the GPU hosts to
conversation.

```bash
python3 integrations/secretary/mail_catchup.py --root "$GMAIL_SECRETARY_ROOT" --task-type mail_review
```

## Original messages and completeness

`raw_messages.py sync` stores the original of every message in every archived
thread, exactly as Gmail keeps it (`format=raw`), as a content-addressed
`raw/<sha256>.eml` that any mail client opens. A copy is accepted only when its
decoded size equals Gmail's `sizeEstimate` and its Message-ID equals the one
already archived; the receipt in `raw-receipts/<message id>.json` records the
hash, size, labels, dates and path. Mismatches are listed by id in
`raw-errors.json` and retried on the next run. It reuses the backfill's paced,
resumable runner with its own `raw-sync.lock`, so triage collection is not
paused. `--rehash` also refetches an original whose SHA-256 no longer matches.

`raw_messages.py completeness` reports, per discovery scope, the messages
discovered, archived in a thread and with a verified original, and lists the
missing ids in `completeness-report.json` (`--rehash` re-reads every original).
It exits non-zero until everything is complete. Neither command contacts Gmail
for anything but read-only `gmail.get`, and no output contains message content.

```bash
python3 integrations/secretary/raw_messages.py --root "$GMAIL_SECRETARY_ROOT" sync --max-messages 30
python3 integrations/secretary/raw_messages.py --root "$GMAIL_SECRETARY_ROOT" completeness
```

## Historical coverage and preservation evidence

`history_coverage.py` prepares a chronological inventory and review backlog from
the existing Gmail archive. Supply an explicit timezone-aware `--before` cutoff.
Each row names a message, its immutable-source hash, review revision, reading
coverage, extracted-finding identities and outstanding checks. A thread can
contain messages on both sides of the cutoff: recent messages are excluded
individually. Unknown dates and drafts remain visible as blocked work.

This is an archive coverage report, not proof that discovery includes the entire
live mailbox. `Secretary/Processed`, `coverage: complete` and empty finding arrays
do not establish validated interpretation, message-level classification, resolved
actions or addressed information. The report contains no Gmail commands and
grants no mailbox approval. Existing native approvals still own mailbox effects.

`verify_archive.py --proof <private-file>` adds per-source hash verification
evidence to the existing verifier. Its report fails if an archived message has
no raw receipt, even when all receipts that remain are intact. A proof records
the host, root, source hashes and optional MIME restore sample. Coverage accepts
independent-copy evidence only from a different host with matching source hashes;
another directory on the same host does not establish independent preservation.
The restore sample names only the exact message IDs, hashes and sizes copied
and successfully decoded, with per-message MIME part and attachment counts.
Missing files, changed bytes and MIME defects stay failures. This sample does
not establish restoration of other messages or of the complete archive.
The separate native `secretary_mail_desk.py preservation` command verifies one
exact on-disk message and its recorded attachments without a provider call or
archive write. Core compares two operator-selected native copies and retains
the receipt on the existing historical assertion; clients cannot submit local
verification JSON as native evidence. See the
[selected-source preservation contract](../../docs/SECRETARY_DOSSIER_REVIEW.md#native-preservation-of-a-selected-source)
for bounds, refusal/revalidation and the independent acceptance gaps.
The optional native `secretary_mail_desk.py restoration` command also copies
that exact original, its recorded attachments and required metadata to private
temporary storage, reopens and verifies them with the same native reader, and
removes the temporary copy before returning evidence. Core selects it with
`verification: "restoration"` on the same preservation API and retains a v2
receipt. This is distinct from promoting a local `--sample` attestation: no
client JSON supplies native restoration proof, and no v1 fallback is accepted.
See [temporary disk restoration](../../docs/SECRETARY_DOSSIER_REVIEW.md#temporary-disk-restoration)
for the exact file/byte bounds and the remaining global acceptance gaps.
Hash verification and restoration of a large live archive use the instance's
heavy-work queue; synthetic tests remain ordinary isolated checks.

```bash
python3 integrations/secretary/verify_archive.py "$ARCHIVE_COPY" --sample 20 --proof "$PRIVATE_PROOF" --report "$PRIVATE_VERIFICATION_REPORT"
python3 integrations/secretary/history_coverage.py --root "$GMAIL_SECRETARY_ROOT" --before "$HISTORY_CUTOFF_WITH_OFFSET" --primary-proof "$PRIVATE_PRIMARY_PROOF" --mirror-proof "$PRIVATE_MIRROR_PROOF" --output "$PRIVATE_COVERAGE_REPORT"
```

Reports and proof files contain private source identifiers and stay outside Git.
Coverage rehashes current originals and attachments inside the archive before
accepting their prior copy-verification receipts. Missing, changed or escaped
paths remain integrity gaps even when old proofs still match the saved hashes.
The separate Outlook import is not part of Gmail coverage; selecting an existing
export does not start an Outlook synchronization or a new import.

### Chronological source review in Core

`history_import.py` projects existing Gmail findings into Core's historical
review at `/dad/history`, starting with the oldest source. A prepared private
manifest pins the source, finding and review hashes. `--publish` submits bounded
batches to `/api/secretary/history/import`; exact source-key receipts let an
interrupted delivery resume without creating another assertion. Use the same
delivery state when preparing a new manifest to advance beyond delivered rows.
Preparation never calls Gmail or a model. Larger preparations/imports use the
instance's queued CPU/IO window.

Imported assertions remain candidates, with their extracted actor, raw status,
source date and event date kept separate. Unknown event dates stay unknown.
Review can retain an assertion, resolve an action/deliverable, dismiss it or
forget it using the current revision. Retaining an action keeps it in the open
review list. This creates neither an accepted personal task nor a selected memory.
`POST /api/secretary/history/:id/souvenir` (current revision) is the owner's
explicit choice to keep a non-action assertion as a souvenir: a permanent owner
memory note (`kind: souvenir`) with its event date, people, places and source
references. Keeping it again returns the same note. The `/dad/history` page offers
it on each non-action card and for a selection of the current page, after a
confirmation that previews the selection; its filters narrow the review to a
source year and to souvenirs kept or not yet kept (`souvenir=kept|not-kept`). Decisions retain a revision
history; forgotten identities suppress replay, forgetting a linked owner note or
souvenir suppresses its historical source too, and forgetting the source forgets
its souvenir.
`GET /api/secretary/souvenirs/:id` reads a kept souvenir and
`POST /api/secretary/souvenirs/:id` lets the owner correct its event date
(`eventDate`, `eventDatePrecision`; an empty date makes it unknown), people,
places or text with the souvenir's current `revision`. Its source references
never change, values are sealed like a keep, and a stale revision is refused
(409). The history list returns each kept entry's souvenir as corrected. This is
an owner surface only: the Nestor consumer contract has no route to it. The
private recall picks up a correction at its next sync.

The source reader uses the preserved `.eml`, pinned by its SHA-256, through the
existing native Secretary host bridge. It paginates body text without Gmail or
credentials and lists attachment metadata separately. Corruption, changed source
hashes, unsafe paths and oversized originals refuse explicitly. The body view
does not establish attachment reading. Sources remain readable when provider
links disappear. HTTP reads and review retain the instance's existing private
LAN human entrance; owner scope separates native domains, not human identities.

Reader contract `secretary.archive-reader/v3` enumerates inline MIME text
representations and permits an exact bounded `part` selector, with independent
pagination and decoded-text hashes. The review page lets the reader inspect
plain text and HTML converted to inert text separately. A preferred body view
does not certify the other versions; unreadable alternatives remain visible.
Nested message attachments and unnamed documents remain attachments, with their
own authorship/content review, rather than silently becoming the outer body.
HTML reading also exposes link/resource destinations, image descriptions,
attribute text and script data as a bounded inert supplement. No link is fetched
and no script executes. Clipped values and omitted entries stay explicit review
gaps; the original remains the retrieval source. Supplements do not change body
text, decoded-text hashes or pagination offsets. Legacy evidence pages retain
their preferred-body text and are not retroactively qualified by this reader.

The importer reports stale reviews, unknown dates, missing originals, oversized
findings and thread questions that lack message attribution. Those gaps remain
outstanding review work. Outlook exports are outside this adapter's scope.

```bash
python3 integrations/secretary/history_import.py --root "$GMAIL_SECRETARY_ROOT" --maximum 200 --manifest "$PRIVATE_HISTORY_BATCH" --state "$PRIVATE_HISTORY_DELIVERY"
python3 integrations/secretary/history_import.py --root "$GMAIL_SECRETARY_ROOT" --manifest "$PRIVATE_HISTORY_BATCH" --state "$PRIVATE_HISTORY_DELIVERY" --core "$CORE_ORIGIN" --publish
```

### Souvenir candidates

`value_lanes.py` labels every archived message `person`, `important` or `bulk`
from the archive alone: the owner's sent mail and the people written to, the
contact and invoice discovery scopes, public-institution domains plus a private
list of important sender domains, Gmail categories and list/automation headers.
Gmail's Updates category alone never makes a message bulk. Labels are saved in
`value-lanes.json`; the command prints counts and never calls Gmail.

`souvenir_candidates.py` reads the memories already found in person and
important mail, skips those already delivered to `/dad/history` (with
`--history-state`), merges exact repeats across threads, then consolidates
batches of 30 findings per source year through Core's task-routed inference
(`mail_review` by default) with a JSON schema. Each candidate gets French text,
an event date (a day becomes the event date; a month or year stays as written),
people, places, a category and every finding it rests on. Batches are fenced
under `souvenir-candidates/attempts` and saved: a rerun resumes, and an
uncertain answer stops the job for reconciliation instead of a new call. It
pauses for maintenance, deploys and benchmark work like the catch-up.

`--manifest` writes `fact` candidates for the history importer. The earliest
message is the primary source, up to 18 others are related sources, and the
finding id is the hash of the merged findings. `--publish` uses
`history_import.publish` with its idempotent receipts. Nothing reaches memory
until the owner keeps a souvenir. `--plan` counts findings without inference;
`--max-findings` bounds a trial. Full runs use the instance's heavy-work queue.

```bash
python3 integrations/secretary/value_lanes.py --root "$GMAIL_SECRETARY_ROOT" --important-domains "$PRIVATE_DOMAINS"
python3 integrations/secretary/souvenir_candidates.py --root "$GMAIL_SECRETARY_ROOT" --history-state "$PRIVATE_HISTORY_DELIVERY" --max-findings 50 --manifest "$PRIVATE_SOUVENIR_CANDIDATES"
```

### Preparing exact-message cleanup review

`retention_plan.py` prepares a private `agentx.secretary-retention-plan/v2`
report from chronological coverage, a completed Gmail ID inventory, copy/restore
observations and local qualification/analysis/disposition attestations. It
preserves those attestations as review information and hashes its exact inputs.
Attestation text and source rows stay in that private file. Standard output
contains only the fixed summary fields, counts, blockers and input hashes.
The inventory query uses the cutoff's epoch seconds, including Spam and Trash
with `in:anywhere`; ambiguous dates, duplicate IDs, unfinished pagination and
observations older than 24 hours remain local review blockers. This is an
observed inventory, not an atomic mailbox snapshot.

Each message separates `reviewProposal` and `reviewBlockers` from cleanup
eligibility. `reviewProposal: true` means only that the supplied local records
meet the report's consistency checks. It proves no native acceptance or current
owner decision. `cleanupStatus` remains `blocked`, the legacy
`candidateForOwnerReview` stays false and `executionAllowed` stays false.
The report retains four native gaps on every row and at its root:

- `native_semantic_acceptance_unavailable`;
- `native_decision_reconciliation_unavailable`;
- `native_preservation_acceptance_unavailable`;
- `native_manifest_approval_binding_unavailable`.

No local JSON flag, qualification, disposition or restoration report can clear
these gaps. The report creates no ready cleanup manifest or native approval.
Core's [source-text review](../../docs/SECRETARY_DOSSIER_REVIEW.md#historical-source-text-reviews)
records a bounded human observation on the existing historical assertion;
it does not clear these planner gaps or authorize cleanup.
Existing v1 reports, analysis receipts and archive history remain unchanged;
their former candidate flags do not establish native cleanup authority.

The qualification uses `agentx.secretary-retention-qualification/v1`, requires
an explicit boolean `qualified: true`, identifies
the reviewer and corpus hash, and records compared cases for full bodies,
pagination, quoted authors, dates, sent mail, drafts, attachments, calendar,
contacts, invoices, later replies and untrusted mail instructions. These are
reviewer attestations to inspect, not independent proof that conclusions are true.
The planner never creates a successful qualification or analysis on its own.
Passing individual extraction focus checks does not override a false or missing
whole-process attestation. Reference comparison reports remain separate from
successful qualification receipts.
Qualification also covers signature information, owner aliases, MIME alternatives
and external documents. Each analysis separately attests signature/identity
checks, all MIME representations and external-reference disposition. An empty
legacy finding array is never evidence that these checks passed. Synthetic
reference inputs live in `fixtures/retention-challenges.json`; that corpus is
explicitly unqualified until actual results are compared and reviewed.

Analysis receipts use `agentx.secretary-retention-analysis/v1` and pin the original,
current thread/review hashes, qualification hash and `reviewPacket` hash. Exact
page, attachment, finding and thread-question sets require dispositions with a
reason and evidence reference. Keeping an action open cannot discharge it. A
changed source or review invalidates the old decision; conflicting decisions hold
the message. Missing originals/copies, drafts, unknown dates and stale thread
reviews cannot be waived by an analysis receipt.

`retention_dispositions.py` writes `agentx.secretary-retention-disposition/v2`
snapshots for review: each message's value lane and saved Core decisions for
its findings, including consolidated souvenir candidates through their private
manifests. It pins the review packet, value-lane version and each Core entry's
hash/revision and decision date. Forgotten entries contribute no decision.
These snapshots do not revalidate a later Core state or substitute for native
semantic acceptance. Prior v1 snapshots remain review inputs without v2 pins.

`retention_reconcile.py` compares an explicitly selected v2 disposition file
with fresh read-only Core history. It makes two complete bounded observations
and regenerates disposition pins from the current archive, value lanes and
selected consolidation manifests. The two observations must agree, including
entry revisions, decisions, source references, souvenir changes and newly open
related findings. Changed, forgotten or absent decisions cannot silently reuse
an older snapshot. Reconciliation covers exactly the saved message set and
never adds other current messages to that set.

The private immutable report records `observed_match`, `changed` or `absent`
per message, compared hashes and changed field names; exit code 2 signals a
mismatch. An unavailable Core, malformed/unfinished pagination, a changing
observation or capacity limit refuses without writing a successful report.
Each observation is limited to 20,000 entries, 200 pages and 64 MiB, with a
16 MiB page limit. Standard output contains only counts and fixed status fields.
The saved dispositions and archive are never rewritten. Two agreeing reads
remain a dated observation, not an atomic snapshot, comprehension, current
mailbox approval or a planner gate: all four native gaps and false execution
flags remain. The report does not become a new planner input or execute mail.

```bash
python3 integrations/secretary/retention_reconcile.py --root "$GMAIL_SECRETARY_ROOT" --before "$HISTORY_CUTOFF_WITH_OFFSET" --dispositions "$PRIVATE_DISPOSITIONS" --core "$CORE_URL" --output "$PRIVATE_RECONCILIATION_REPORT"
```

Pass the same `--souvenir-manifest` files used to prepare consolidated
dispositions. A large real archive observation uses the heavy-work queue;
synthetic checks remain direct. Source tests and native instance acceptance
are separate results.

Adding `--native-decisions` selects the v2 reconciliation report. Core compares
each selected entry projection with its current committed document and binds
its decisions, review history, context and pending source-review intents to a
fingerprint. At most 100 selected entries are rechecked twice with fresh
observation IDs; native failures never fall back to the legacy observation.
Pending intents produce exit code 2, while a changing or unavailable native
state refuses without a success report. Standard output adds only native
status/counts; exact identities and observations stay in the private report.
Empty selection is `no_selected_entries`, not acceptance. The existing Gmail
primary-source discovery does not establish cross-source completeness, and
individual committed documents are not an atomic batch. All four global gaps
remain; no planner acceptance, grant or mailbox effect follows. See the
[native decision contract](../../docs/SECRETARY_DOSSIER_REVIEW.md#native-state-of-a-selected-historical-decision).

`--native-message-scope` selects v3 and implies native decision checks. It
discovers only the 1–20 exact selected messages through Core's primary and
related references, including assertions whose primary source is a document
or another system. It observes at most 100 distinct entries and 16 MiB per
pass, rechecks both membership and every native decision fingerprint, and
retains final native scope receipts privately. Conflicting references,
changed/shared entries, unavailable contracts or capacity limits refuse; no
legacy whole-history scan is used as a fallback. Existing v1/v2 modes and all
four global cleanup gaps remain. Observed Core membership is not an atomic
batch, complete archive finding coverage or semantic/downstream acceptance.
See the [exact-message contract](../../docs/SECRETARY_DOSSIER_REVIEW.md#native-discovery-for-an-exact-mail-message)
for native record/response bounds. Large real archive observations still use
the heavy-work queue; this mode performs no provider action or cleanup.

`--native-finding-scope` selects v4 and implies the v3 message/decision checks.
The native archive reader verifies the exact original bytes and recorded review
metadata, returning only finding IDs/sections and hashed thread questions.
Core relates every recorded finding to exact current references and decisions;
missing references, candidates, open retained actions, pending source reviews,
different kinds and unresolved thread questions remain explicit. The client
requires matching current archive hashes/finding sets and native Core member
versions. A held finding returns exit code 2 even when the previous export
comparison matches. Unavailable or changing evidence writes no success report,
without a fallback. Reports are private and previous modes stay unchanged.
See the [recorded finding contract](../../docs/SECRETARY_DOSSIER_REVIEW.md#recorded-findings-and-current-core-decisions)
for capacities, freshness fences and the important distinction between recorded
analysis and semantic acceptance. The reader does not recalculate the complete
evidence packet, qualify analysis, verify MIME/independent copies or authorize
mailbox cleanup; all four global gaps and false execution flags remain.

`--native-restoration-checks <private-file>` selects v5 and implies v4. Its JSON
array contains exactly one retained native v2 restoration check for every saved
message: `entryId`, `requestId`, `snapshotHash`, and exact `source` (`system`,
`messageId`, `threadId`, `sourceSha256`). Missing, duplicate, additional or changed
sources refuse before network calls. This command creates no new receipt.

Core rechecks every original receipt through the existing native temporary disk
restore on both machines, requires consistent archive identities throughout
the selection, and fences all selected Core documents after the final native
call. Two complete native scope observations must agree. The client then
rechecks Core membership/decisions and local disposition pins before writing
its private report. Standard output adds only restoration status/counts.
Unavailable, changed or byte-only evidence cannot become partial success.

This composes the exact selected originals and recorded attachments, not every
archive file or one atomic snapshot. The canonical source-set hash does not
authenticate an arbitrary manifest file. All four global gaps and false/blocked
execution flags remain; exit zero means matching observations, not cleanup
permission. Existing v1–v4 reports stay unchanged. Each observation is bounded
to 20 messages, 2 MiB of response and 960 seconds without automatic retry.
Real restoration requires its own authorization and heavy-work queue; no live
corpus or instance change follows from installing this code. See the
[complete selected restoration scope](../../docs/SECRETARY_DOSSIER_REVIEW.md#complete-selected-restoration-scope).

`--native-downstream-scope` selects v6 and implies v4's existing native checks;
the v5 restoration option can be composed with it. Core rechecks only existing
linked owner souvenirs, their current fingerprints, exact source provenance and
kept context. Missing/pending/inactive notes, stale bindings and unfinished
replacements stay held. Owner text/date corrections remain untouched, and an
unlinked assertion creates no memory or commitment. No recall index is qualified.

`--native-global-downstream` selects v10 and implies the existing v6/v4 checks.
It binds two complete native global observations to the already verified
per-message downstream snapshots. Core finishes with a joined query of every
selected entry and linked note after its privacy checks, catching changes to an
earlier note during later work. Counts deduplicate shared entries and available
notes. Other v5–v9 options compose; final Core/archive fences and all four global
gaps remain. No memory, index, approval or mailbox effect follows. See the
[global linked-souvenir contract](../../docs/SECRETARY_GLOBAL_DOWNSTREAM.md).

Two native scope observations per selected message must agree with the verified
finding scope. Shared entries/notes must retain the same pins across selected
messages; final Core/archive checks precede the new immutable private report.
Standard output contains only counts, including current links and unlinked
entries; held messages return exit 2. Each reply is bounded to 1 MiB, aggregate
capture to 16 MiB and each observation to 60 seconds without automatic retry.
No note content or source-reference list is returned. All four global gaps and
false/blocked execution flags remain; original contracts/reports are unchanged.
See [current linked souvenirs](../../docs/SECRETARY_DOSSIER_REVIEW.md#current-linked-souvenirs-in-historical-reconciliation).

The shared native source reader also reopens and byte-compares every qualified
original, attachment and metadata file at each final fence. Same-size rewrites
cannot pass merely because filesystem timestamps did not advance. The initial
16 MiB source budget stays unchanged, and every additional verification pass
reads at most that same source-set bound. This grants no atomic filesystem
snapshot, mailbox approval or new write behavior.

`--native-mailbox-scope` selects v7, implies v4 and composes the existing v5/v6
options. Core reads each exact current Gmail message through the existing native
Secretary transport, with `gmail.get --format=raw`, read-only access and sending
blocked. It compares actual raw hashes, current thread/date/history IDs and
label IDs with the selected source. Two native observations must agree with
the verified Core member pins; final Core/archive fences still apply. Absence,
source/thread changes, draft, Trash and dates outside the explicit cutoff stay
held (exit 2). Provider errors never become absence without a typed not-found
failure. There is no search expansion, archive fallback, cleanup or new grant.
Reports stay private; stdout shows counts only. Previous modes and all four
global gaps remain. See the [live source contract](../../docs/SECRETARY_DOSSIER_REVIEW.md#current-live-gmail-source-in-historical-reconciliation)
for bounds, account-selector limitations and separate real mailbox acceptance.

The optional
`--native-global-decisions` mode selects v8, implies v4 and composes v5–v7.
It requires two complete native finding passes and a final Core fence over
all selected messages, including earlier members changed or erased during later
reads. Two complete HTTP observations must match the already verified finding
scopes; final Core/archive pins still apply. Reports stay private, stdout shows
counts, and all four global gaps remain. See the
[global selected decision contract](../../docs/SECRETARY_GLOBAL_DECISIONS.md).

`--native-review-restoration-checks <private-file>` selects v9 using retained
native v3 `review-restoration` receipts for every saved message. It rechecks the
current review-file graph on both machines, binds both to the same bounded local
graph and the verified finding review hashes, then refreshes final Core/archive
pins. It composes v6–v8 and is mutually exclusive with the earlier v5 restoration
option. Only private reports and count/status summaries are produced; all four
global acceptance/approval gaps remain. See the
[current graph restoration contract](../../docs/SECRETARY_REVIEW_PACKET_RESTORATION.md)
for exact scope, file/page/byte limits and separate real-corpus authorization.

`--native-review-manifest` selects v11 and requires
`--native-review-restoration-checks <private-file>` before any HTTP call. It
implies the existing global decision, global downstream, live mailbox and
current review restoration checks (v4/v6/v7/v8/v9/v10). The cutoff requires an
explicit timezone and exact milliseconds; finer precision refuses rather than
changing the selected date boundary. Previous modes keep their behavior.

After all existing Core/archive fences, the client compares two complete fresh
Core review manifests with the already verified components. Sources, retained
checks, findings, linked souvenirs, current review graphs and live mailbox pins
must match exactly; supplied local JSON never establishes native evidence. Each
observation permits at most 2 MiB of response and 960 seconds without retry;
the canonical snapshot permits at most 1 MiB. Core composes its native readers
and ends with a joined Core/note fence. This does not establish an atomic
provider/archive/Core snapshot or authenticate a person.

After the final native HTTP call, only local checks follow: dispositions
reuse the Core rows already observed, and the bounded current review graph
must still bind the manifest's retained restoration proof. Changed or
unavailable evidence writes no success report. The new immutable private report
retains exact proofs; stdout adds only `nativeReviewManifest` counts. Messages
with missing/changed live evidence or an internal date at or after the cutoff
stay held. All four global acceptance gaps remain, every review candidate and
mailbox effect remains false/zero, and v11 returns exit code 2 even when all
selected evidence agrees. No approval, cleanup, memory/index restoration or
storage acceptance follows. Real-corpus work requires separate authorization
and the heavy-work queue.

`--native-core-restoration` selects v12 and implies the existing global
downstream/finding checks (v10/v6/v4). It composes v5–v11; v11 still requires
its retained v3 review restoration checks. Two complete Core observations
must agree, with fresh identities, an exact expected binding hash from the
already verified v10 scope and the first observation's fingerprint on the
second request. Each response is bounded to 2 MiB and 240 seconds without
automatic retry; its canonical snapshot stays within 1 MiB.

Core copies only the selected current history records and directly linked
active owner souvenirs into private temporary Mongo collections, preserves
their BSON representations and supported Mongo index definitions, rereads
them and exercises its existing business queries. The client requires exact
selected bindings, matching source/restored data and index hashes, integer
counts matching distinct entries/notes, successful query verification and
confirmed temporary copy removal. Full documents, context bodies, embeddings
and collection names stay inside Core. A supplied JSON file is never native
restoration evidence.

The Core restoration observations run after the v11 manifest and earlier
HTTP calls. Without the optional v13 or v14 mode, only local disposition checks
follow, using already observed Core rows. When v9/v11 graph checks are present, the current
local graph must still bind their retained restoration proof. Changed or
unavailable evidence prevents a success report. The immutable private report
adds `nativeCoreRestoration`; stdout adds only document, byte and index counts
for history and souvenirs. v12 returns exit code 2 and retains all four global
acceptance gaps and false/blocked execution flags. This bounded mechanical
check does not establish complete Core recovery, independent storage,
vault/tombstone recovery, recall/index qualification, semantic acceptance or
cleanup approval. Canonical records are not rewritten. Real-corpus execution
requires separate authorization and the heavy-work queue; synthetic client
tests remain distinct from native Mongo and instance acceptance.

`--native-manifest-confirmation REQUEST_UUID` selects v13. It requires the
original human confirmation UUID and `--native-review-restoration-checks`
before the first HTTP request, and implies both the complete v11 manifest and
v12 Core restoration checks. The client recomposes their complete selected
proof graph, exact retained checks and canonical cutoff before reading the
receipt's current native binding. It never prepares or confirms a receipt.

Two fresh observations of
`POST /api/secretary/history/manifest-confirmations/:requestId/current` must
agree on the complete metadata snapshot. The second request carries the
first fingerprint. The original request, selection and input hashes must
match; original and current manifest/restoration/binding hashes must equal
the verified v11/v12 proofs. Human preparation and confirmation dates must
be canonical UTC milliseconds, ordered before the observation and unchanged
between reads. An expected hash alone cannot make a historical confirmation
current. Changed, unavailable or malformed evidence prevents a success report;
there is no retry or replacement identity. Each response permits at most
64 KiB and 1,200 seconds, with a 16 KiB metadata snapshot.

These are the final HTTP calls, after v11 and v12. Only the final local
disposition and current review graph fences follow. The immutable private
report adds `nativeManifestConfirmation`; stdout adds only `selectedMessages`
and `confirmationStatus` for that proof. v13 returns exit code 2, retains all
four global gaps, keeps execution false and cleanup blocked, and grants no
new approval or mailbox authority. The historical human receipt remains
unchanged. Synthetic CPU tests do not establish deployment, native instance
acceptance or permission for a real corpus.

`--native-decision-acceptance REQUEST_UUID` selects v14. It requires the
original human UUID and exact retained v3 review restoration checks before
HTTP, and implies v11/v12. If `--native-manifest-confirmation` is also supplied,
its UUID must match. Two final POSTs to
`/api/secretary/history/manifest-confirmations/:requestId/decision-acceptance`
carry the retained checks and canonical cutoff. Each response embeds the full
current v13 observation with the same observation UUID. The second request
carries separate `expected` and `expectedCurrent` fingerprints. There are no
additional `/current` requests, retries, or new human confirmations. Responses
are bounded to 128 KiB and 1,200 seconds, with a 64 KiB parent snapshot.

The client independently reconstructs the native policy from the verified
v11 graph and validates both embedded v13 envelopes. Every recorded finding
needs a current observed decision: actions, deliverables and invoices require
`resolved` or `dismissed`; facts allow `retained`, `resolved` or `dismissed`.
Existing native decision checks still require dated reasons and reject pending
intent. A retained fact may remain unlinked; selected linked souvenirs must be
current. Empty findings, unresolved thread questions, unmatched Core references
and existing manifest, finding or downstream blockers keep the selected scope
blocked, including current-mailbox and cutoff failures.
Unavailable, malformed or stale human confirmation prevents a v14 report.

The immutable private report adds `nativeDecisionAcceptance` and reuses its
nested evidence for `nativeManifestConfirmation`. An accepted selected scope
removes only `native_decision_reconciliation_unavailable` from that report's
`nativeValidationGaps`; the other three gaps remain. A blocked decision scope
keeps all four. Stdout adds acceptance counts, status and remaining gap codes,
without source IDs, hashes or private content. v14 always returns exit code 2,
keeps execution and approval binding false and cleanup blocked. This evidence
establishes recorded decisions for the exact selection; it grants no semantic,
source-completeness, preservation, mailbox or execution approval. Earlier modes
retain their existing contracts and four generic gaps. Only local disposition
and review graph fences follow the final v14 HTTP calls.

`--native-preservation-acceptance REQUEST_UUID` selects v15 and implies v11/v12.
It requires the original human confirmation UUID and exact retained v3 review
restoration checks. Any supplied v13/v14 UUID must match before HTTP. Two final
POSTs to `/api/secretary/history/manifest-confirmations/:requestId/preservation-acceptance`
embed the unchanged v14 decision/current-human proof and storage-v1 observation.
The second request carries separate parent, decision, current and storage
expectations. No standalone current, decision-acceptance or storage calls follow.
The client bounds responses to 2 MiB, snapshots to 64 KiB and requests to 1,800
seconds, without retries. It derives storage bindings directly from the verified
v11 manifest and uses pure validators for the embedded native envelopes.

Preservation requires current human confirmation, verified source/review-file
and Core roundtrips, distinct machines and disjoint whole-device unions across
all selected messages. Per-message device separation cannot hide cross-message
overlap. Unqualified topology, changing copy identities, shared machines/devices
or held storage evidence retain the preservation gap. Ambiguous, incomplete,
changed or unavailable native evidence cannot produce a successful observation.
A current human confirmation with held physical evidence can produce a held
private report. These kernel identities use the trusted native OS view; source
and temporary destination recovery and whole-archive disaster recovery remain
outside this selected acceptance.

The immutable private v15 report adds `nativePreservationAcceptance` and
`nativeStorageScope`, and reuses the nested `nativeDecisionAcceptance` and
`nativeManifestConfirmation`. Preservation and recorded-decision acceptance are
independent: a retained invoice can keep the decision gap while preservation is
accepted. Each acceptance removes only its own native gap; semantic acceptance
and manifest approval binding remain unavailable. Earlier contracts keep their
meanings and storage-v1 keeps all four gaps and physical acceptance false.
Stdout shows only counts, statuses, acceptance flags and remaining gap codes.
v15 always exits 2, with cleanup blocked, execution disabled and no mailbox
changes. The existing local disposition and review graph fences run after the
last native parent observation. Synthetic CPU checks remain separate from
installed hardware, deployment and real-corpus acceptance.

`--native-semantic-acceptance SEMANTIC_REQUEST_UUID` selects v16. It requires
`--native-manifest-confirmation MANIFEST_REQUEST_UUID` for the separate original
inspection and the retained v3 review restoration checks. Any supplied v14/v15
UUID still denotes that original manifest confirmation and must agree before
HTTP. The semantic UUID denotes the new explicit human judgement in Core;
this command neither prepares nor submits that judgement.

Two final POSTs to
`/api/secretary/history/manifest-confirmations/:manifestRequestId/semantic-acceptance`
carry the semantic UUID and exact selection. The second carries the original
parent fingerprint. Each parent embeds the unchanged v15 P/D/current/storage
envelopes as fresh `observed` children; the client independently validates their
contracts and requires their fingerprints and dates to remain stable across
the two parent reads. No standalone v13/v14/v15 or storage calls follow.
Responses are bounded to 3 MiB, semantic snapshots to 1 MiB and requests to
1,800 seconds, without retries.

The client recomposes the semantic binding from the selected original hashes,
attachment descriptors, native selected-analysis resource, current complete
manifest/Core proofs and original human confirmation. It validates the new
historical human receipt, explicit semantic purpose, native byte-delivery
coverage, dates and unchanged identity. Complete byte delivery alone does not
accept meaning: a prepared, uncertain, held or blocked human verdict retains
the semantic gap. Unresolved native thread questions remain held. The private
LAN surface records no authenticated person, and the historical receipt itself
keeps `semanticAcceptance: false`; only current native composition can accept
the selected judgement. This is human review of exact selected sources and
recorded analyses, separate from automatic Secretary qualification.

The immutable private v16 report adds `nativeSemanticAcceptance` and retains
the embedded v15 children. Semantic, preservation and decision acceptance
remain independent. The native mailbox approval binding gap always remains;
the report is review-only, always exits 2 and cannot authorize or execute a
mailbox operation. Stdout contains only counts, status/acceptance flags and
generic blocker/gap codes, without private identifiers, fingerprints or text.
Existing local disposition and review graph fences follow the final native
HTTP calls. Earlier modes retain their contracts and meanings.

Every finding needs a disposition even for bulk mail. Retained actions and
deliverables remain open (`retained_action_still_open`); local review only
considers them addressed when resolved or dismissed. Bulk mail cannot waive
thread questions, attachment images, unread pages or informational findings.
Person/important mail with no finding to decide keeps `no_owner_decision_yet`.
Missing or conflicting snapshots, changed value lanes, and changed page
receipts remain explicit blockers. `--older-than-days` sets a rolling cutoff
(midnight UTC).

Use `verify_archive.py --tree-index <pinned-native-mirror-state>` on both copies
to rehash the complete indexed archive, including metadata. Incremental mirrors
may skip unchanged size/mtime entries; that shortcut is not a fresh integrity
check. The proof records the shared index hash and only actually verified files.
The planner also checks that the current manifest, provider projection, raw
receipt and review metadata match both copies; an older snapshot holds changed
metadata until it is preserved and verified too.

The report also requires a mirror restore observation naming this exact message
ID, raw hash, size and path, with successful MIME decoding. It exposes this only
as `mirrorRestoreObservation: reported`, never as native preservation acceptance.
A count-only sample, a sample of other messages, a changed source version or a
failed read leaves `restore_evidence_missing_or_wrong_source`. No sample covers
messages absent from its source list or proves restoration of the whole corpus.
The review packet pins metadata and page-receipt bytes; concurrent changes leave
`source_changed_during_preparation`.

The planner has no provider transport or mailbox mutation. Actual cleanup still
requires its own complete native acceptance and exact-message approval contract.
Newer members of a mixed-date thread stay outside the selected message scope.
Keep manifests and all qualification/analysis receipts outside Git.
The planner creates its output exclusively and flushes it durably. A concurrent
writer cannot replace a plan that already owns that output identity.

```bash
python3 integrations/secretary/retention_plan.py --root "$GMAIL_SECRETARY_ROOT" --before "$HISTORICAL_CUTOFF" --inventory "$PRIVATE_GMAIL_INVENTORY" --primary-proof "$PRIVATE_PRIMARY_PROOF" --mirror-proof "$PRIVATE_MIRROR_PROOF" --qualification "$PRIVATE_QUALIFICATION" --decisions "$PRIVATE_ANALYSIS_RECEIPTS" --output "$PRIVATE_RETENTION_PLAN"
```

### Native storage observations

`secretary_mail_desk.py storage-evidence` binds the selected current review-file
restoration to native Linux mount/block-device observations. Core's owner-only
`POST /api/secretary/history/storage-scope` observes both configured copies in two
complete selected passes and applies a final Core/privacy fence. Unknown topology,
matching machines, shared device hashes and unequal content remain held.

The standalone `native_history_storage_scope.capture(core, saved, scopes,
review_restoration)` consumes verified native message receipts and the nested v9
review-restoration scope, then validates two complete agreeing native observations.
It adds no reconciliation CLI mode. Existing reports retain their behavior;
all four generic native gaps and false physical/semantic/approval/execution flags
remain in this observation. Kernel IDs are not hardware attestation or permission
to clean a mailbox. See [native storage evidence](../../docs/SECRETARY_STORAGE_EVIDENCE.md)
for bounds, unsupported topologies, transport and test limits.

### Labelling an approved retention batch

`retention_label.py` remains a separate legacy label-only operation. It rejects
v2 retention reports before any provider access and does not consume
`reviewProposal` as a mailbox batch or permission. With an independently approved
legacy batch it puts the Gmail label `AgentX/À retirer` on those exact messages
so the owner can browse them in Gmail before any Trash.
`prepare` reads each message again at Gmail (read-only) and holds drafts,
messages already in Trash, gone messages and changed threads. `apply` requires
the batch fingerprint the owner approved and who approved it, refuses a check
older than one hour, records its dispatch before the first change, adds only
that label to the exact ready messages (`label_gmail` allows nothing else),
and reads every message back: the effect receipt lists labelled messages and any
other label change. An uncertain answer is never retried; `reconcile` reads
back. `remove` takes the label off the same messages. It never archives,
trashes or deletes; Trash is a separate step after the owner's review.

```bash
python3 integrations/secretary/retention_label.py prepare --manifest "$PRIVATE_MANIFEST" --batch 2024-1 --out "$PRIVATE_BATCH_DIR"
python3 integrations/secretary/retention_label.py apply --out "$PRIVATE_BATCH_DIR" --approve "$BATCH_FINGERPRINT" --approved-by "$OWNER_APPROVAL" --create-label
```

### People registry

`people_import.py` records, in Core's owner people registry, the From of received
mail and the To/Cc of the owner's sent mail for person and important messages
with a preserved original, plus the vCards of Gmail attachments and of one
selected Outlook export (`structured_sources.py`). The owner's own addresses,
automated senders and malformed addresses are left out. Core finds a person
again only by an exact address or phone. A person sharing an address or phone
with another is proposed for merging; a shared full name of two words or more is
only a suggestion. Nothing merges until the owner accepts on `/dad/people`,
where a merge can be undone. Contact-card notes pass through the identifier
vault. The manifest and delivery state stay outside Git; batches replay safely.

```bash
python3 integrations/secretary/people_import.py --root "$GMAIL_SECRETARY_ROOT" --outlook-export "$OUTLOOK_EXPORT_SHA256" --manifest "$PRIVATE_PEOPLE_MANIFEST"
python3 integrations/secretary/people_import.py --root "$GMAIL_SECRETARY_ROOT" --manifest "$PRIVATE_PEOPLE_MANIFEST" --state "$PRIVATE_PEOPLE_DELIVERY" --publish
```

### Owner recall corpus

`recall_index.py` sends, per person or important message with a preserved
original, its body and the extracted or OCR text of each read attachment to
`POST /api/secretary/recall/documents`, with subject, date, people and source.
Core records provenance and indexes the text in RAG's private owner collection
(`QDRANT_OWNER_MAIL_COLLECTION`, never the shared one), reachable only with
`OWNER_MAIL_RAG_TOKEN`, which only Core holds. Core then syncs kept souvenirs and
the people registry; a souvenir or person no longer active leaves the index, and
a document the owner forgets (`DELETE /api/secretary/recall/documents/:id`) is
never indexed again. Nestor's private owner tool `mail_recall` searches it by
meaning. The general `/mcp` endpoint, Family surface and children cannot search
that corpus. Mailbox collection, human review and recall indexing have separate
progress. A successful archive sync alone does not update recall.

Use [Core's work queue](../../docs/HEAVY_WORK_QUEUE.md#custom-coding-work)
before live indexing. Keep the progress file private and use the same one
across batches. The operator supplies the original dispatch identity and
records release after independently verifying the outcome.

#### Recent mail

`recall_refresh.py` selects one bounded batch, newest first. It keeps saved
classification decisions, labels missing messages in memory using the same
rules and full correspondence, and verifies the preserved originals by
SHA-256. It accepts an optional private `--important-domains` file. The
interval includes the start and excludes the end. Both need a UTC offset.
Use fixed bounds for the run and check its next page with the same bounds.
Planning reads the archive and progress locally. It does not contact Gmail,
call Core, write classifications or change delivery state.

```bash
python3 integrations/secretary/recall_refresh.py --root "$GMAIL_SECRETARY_ROOT" \
  --state "$PRIVATE_RECALL_STATE" --since "$START" --until "$END" --max-documents 20 --plan
```

To apply, keep these arguments and replace `--plan` with
`--apply "$FINGERPRINT" --queue-id "$QUEUE_ID" --dispatch-id "$DISPATCH_ID"`.
Use the fingerprint from that preview. A busy runtime, a changed batch or a
denied dispatch stops the attempt. The command delivers only mail documents.
An accepted batch with `morePending` or a `partial` receipt leaves work open.
Resolve missing originals and conflicting records separately. A refused
forgotten document is accounted for without being restored.

#### Full archive and recovery

`recall_index.py` uses the saved classifications. Its `--plan` reports pending
documents, missing classifications and source gaps. `--max-documents` limits
pending documents after comparison to the progress file. Each attachment
counts separately. Use `--skip-sync` to leave people and souvenirs alone.
Exit statuses for execution are 0 for done, 2 for a requested stop and 3 for
partial coverage. Both commands serialize updates on the same state file.

A pending request, an unconfirmed receipt or a legacy unresolved batch blocks
automatic replay. Preserve that state and the queue identity. Compare the exact
document identities, hashes, writer state and Core/RAG evidence before deciding
whether a write completed. A timeout cannot establish a safe retry. Never drop
progress or a writer lock to start another attempt.

### Compound attachment preservation and reading

A saved ZIP/RAR or Office package does not establish preservation or review of
its interior documents. `compound_sources.py` explicitly inventories bounded
containers into `compound-sources/indexes/<attachment sha256>.json` and preserves
file members in content-addressed `compound-sources/blobs/`. Member identities
include parent identity, ordinal and original name, so duplicate names and
byte-identical files retain their distinct occurrences and parent chains.
Original MIME, outer attachments, page identities and existing reading receipts
are unchanged. No document, formula or member filename is executed.

ZIP and Office ZIP packages use the standard library. RAR, 7z and tar require
an already installed `libarchive`; no decoder is installed automatically.
ZIP archive/member comments are separate preserved sources. Decoded timestamps
remain archive metadata, not capture dates or life events. New ZIP inventories
also retain separate local-header and central-directory extra fields in member
metadata, including each tag, byte count, SHA-256 and exact base64 payload.
Printable UTF-8 payloads have an additional text representation; these are
untrusted source data, never instructions. Local-only fields are retained even
when the central directory reports no extra data. Local header bounds, names,
flags, compression, sizes and CRC values are checked before reading members;
streaming placeholders and small forced-ZIP64 local headers are supported.
Other physical ZIP records still require separate review; exposing extra fields
does not establish complete semantic reading of container metadata. Libarchive
does not expose every format-specific header or comment: those metadata need a
separate review/evidence reference, not an assertion that the decoder supplied them.
Unsupported declared containers (including MSG/EML here), encrypted data, bad
paths, special entries, malformed directories, ZIP64 central directories,
multipart archives and exceeded limits remain explicit incomplete/invalid
coverage. Partial output is preserved without accepting it as complete.
Directory entries with nonzero or unknown size also hold coverage: their payload
cannot be skipped as though the directory were empty.

Default bounds are 32 MiB input, 8 MiB/member, 64 MiB expanded, 256 entries and
three nested levels. ZIP extra fields have a 256 KiB aggregate raw-byte limit per
container; serialized member metadata has a 512 KiB limit across the complete
nested inventory. Exceeded limits hold the source rather than truncate metadata.
The inventory checks a 30-second deadline between members;
the native operator still owns process/runtime admission and timeouts. Queue
heavy or long shared work before invocation through the installed heavy-work
entrance. Indexing is never launched by collecting mail, opening the reader or
preparing a cleanup plan. An existing index is reused; explicit `--retry` retains
its exact prior bytes. Reconcile a lost native attempt before requesting a retry.
New code does not enrich or rewrite cached indexes automatically. An explicit
retry adds the metadata while retaining existing member identities, saves the
previous index verbatim and changes its hash, requiring new preservation proofs
and a new exact analysis decision.

```bash
python3 integrations/secretary/compound_sources.py --root "$GMAIL_SECRETARY_ROOT" --message-id "$ARCHIVED_MESSAGE_ID"
```

The original reader exposes cached compound scope without decompressing or
rehashing member bodies during that body read; `memberCopiesChecked` distinguishes
that projection from the planner's integrity check. The planner hashes the current
member copies and requires independent proofs for the index and every member blob.
It adds `compoundAttachments` to the exact review packet only for compound
attachments; ordinary-message packet hashes stay unchanged. A changed index or
member invalidates the previous decision. Per-message aggregate bounds also hold
oversized compound scopes rather than silently omitting excess sources.

For these messages, qualification additionally needs an actually compared
`compound_attachments` case. Analysis receipts must supply exact
`compoundMembers` dispositions keyed by every file-member ID, including nested
containers/comments, plus `compoundMetadata` keyed by every outer attachment hash.
Each needs `state: addressed` or `no_relevant_content`, a reason and an evidence
reference. The outer attachment disposition cannot substitute for these sets.
An inventory remains unread with `analysisAccepted: false`; generating it does
not settle actions, validate interpretation, confirm owner facts or authorize
mailbox changes. Private indexes, blobs, proofs and review decisions stay outside
Git and need the same independent preservation as other source evidence.

### Durable analysis attempts

The batch prompt receives an explicit analysis date, frozen per page in
`review-contexts/` before its inference intent is composed. Replays use the same
date after midnight or a restart; corrupt or mismatched contexts stop instead
of silently changing the request. Keep these small context receipts with the
archive backups. The source date never becomes the analysis date.

Source extraction records explicit requests and promises with their actual
actors. Missing linked documents, OCR work and MIME comparison stay review gaps,
and do not become personal errands. Old sources default to historical status,
which does not mean their requests are resolved. Calendar status, partial dates
and invoice/payment evidence remain attributed to their sources. These rules
improve candidate extraction; every cleanup still needs source adjudication.

The batch reviewer writes an acknowledged per-page dispatch fence before asking
Core for inference. Its stable request identity appears in Core telemetry;
the private archive retains policy/prompt hashes and a result receipt before
recording findings. A later record/write failure reuses that saved result,
including when the final completion-state write was lost. It never generates
the page again merely because its review file is absent.

Only typed Core refusals known to occur before dispatch can wait and retry the
same identity. Transport loss, unrecognized HTTP errors, malformed model output
and unreadable/corrupt receipts stop with `phase=uncertain`. Both batch review
and the native cursor hold subsequent model requests until the original native
outcome is reconciled. Status exposes `unresolvedInferenceAttempts`; no source
is marked read or fully analyzed because the model request was attempted.

Keep `review-attempts/` with the archive and its backups. Reconcile the original
correlation ID through Core/native result and release receipts; restore a
verified saved result where available. Do not delete fences, clear quarantine
or change prompts to launch a replacement. A new policy must retain the prior
attempt and its proven terminal outcome. These receipts add no model, routing,
task/memory or mailbox authority. Synthetic tests do not qualify a live campaign.

`review_recovery.py record-refusal` recovers an earlier unconfirmed attempt only
when its complete, hashed HTTP response proves a typed Core refusal before
dispatch and the exact correlation has no native inference logs. It retains
the original attempt in an immutable reconciliation before restoring its
`refused` phase. The next execution keeps the same request identity and writes
a new numbered dispatch; unknown transport outcomes remain fenced. Supply the
existing `--directory`, `--page-id`, `--request-id`, `--reason` and
`--authorization-ref` arguments. This operation invokes no model.

## Outlook mailbox export

### Reviewing existing calendar and contact sources

`structured_sources.py` reads preserved Gmail ICS/VCF attachments and, only when
explicitly selected by export SHA-256, calendar/contact conversions from an
existing Outlook inventory. It does not run `readpst`, connect to Outlook, create
calendar events/contacts or write Core. Larger source scans use the instance's
queued CPU/IO window. Original hash/size checks precede interpretation; missing,
changed, oversized, malformed or unsupported encodings remain visible gaps.

The private sidecar retains property names, groups, raw values, parameters,
component hierarchy and source occurrences. It handles UTF-8 line unfolding and
preserves multiple coordinates, nested alarms, calendar methods, sequence,
cancellation and recurrence properties. It does not expand recurrence, merge
versions/people or infer attendance. Local times retain their timezone text;
unknown/partial dates and legacy converted properties stay unnormalized. Event
dates, source timestamps and contact observations remain distinct; a dateless
contact is not assigned a meeting or import date. `structureStatus=parsed`
indicates structural reading only; `analysisComplete` remains false.

This is a bounded structural reader, not a complete calendar scheduling or vCard
implementation. The property formats are documented in
[RFC 5545](https://www.rfc-editor.org/rfc/rfc5545),
[vCard 3.0](https://www.rfc-editor.org/rfc/rfc2426) and
[vCard 4.0](https://www.rfc-editor.org/rfc/rfc6350).

```bash
python3 integrations/secretary/structured_sources.py --root "$GMAIL_SECRETARY_ROOT" --outlook-export "$SELECTED_EXISTING_EXPORT_SHA256" --output "$PRIVATE_STRUCTURED_REVIEW"
```

`outlook_import.py import <file.pst>` brings an Outlook mailbox export into the
same private archive. The PST is kept unchanged under `outlook/exports/<sha256>.pst`.
Its items are extracted with `readpst` (Debian/Ubuntu `pst-utils`; override the
binary with `SECRETARY_READPST`) into a private staging directory that is always
removed afterwards: mail becomes `.eml`, contacts `.vcf` and calendar entries
`.ics`, each stored once under `outlook/items/` by content hash, with the
folders it appeared in, in `outlook/inventory.json`. Mail is linked to the
archived Gmail message with the same Message-ID (`alsoInGmail`). Importing the
same export again adds nothing. The extracted files are readpst's conversion of
the PST, not bytes from Microsoft's servers; the PST stays the export's
original. `status` prints counts; `import-<sha>.json` reports hold counts only.

```bash
python3 integrations/secretary/outlook_import.py --root "$GMAIL_SECRETARY_ROOT" import /path/to/export.pst
python3 integrations/secretary/outlook_import.py --root "$GMAIL_SECRETARY_ROOT" status
```

## Forwarded mailbox watch

When another mailbox forwards its incoming mail into the archived Gmail
account, `forwarding_check.py` watches that the forwarding keeps working,
reading only archived headers. It distinguishes two silences and posts each to
Core's alert intake (`/api/alerts/evaluate`, source
`secretary-forwarding-check`) on every run while it lasts; Core resolves the
alert itself once runs stop reporting it:

- `mail_archive_stale`: no message reached the archive within
  `SECRETARY_ARCHIVE_STALE_HOURS` (24 by default), so the archive sync is the problem;
- `mail_forwarding_quiet`: the archive is fresh but no message addressed to
  `SECRETARY_FORWARDED_ADDRESS` arrived within `SECRETARY_FORWARD_QUIET_HOURS`
  (72 by default).

`SECRETARY_FORWARD_MARKER_HEADER` (for example the header the forwarding
provider adds) ignores mail sent to both addresses. The address is an instance
setting and never appears in the event; `SECRETARY_FORWARDED_LABEL` names the
component. Delivery (local log, Telegram) comes from the instance's alert rules
for those two metrics. `--dry-run` reports without posting; the last result is
in `forwarding-status.json`.

## Archive verification and restore drill

`verify_archive.py <copy root>` checks any copy of the archive (the live root,
an off-host mirror's `current` directory or a restored tree) without contacting
a provider or writing inside it. It re-reads every recorded file against its
SHA-256: originals (and their Message-ID against the archived thread),
attachments, Outlook items and the kept PST exports, and lists missing or
mismatched ones by id or relative path. `--sample N` restores N originals into
a disposable directory (removed afterwards unless `--restore-to` is given) and
opens each like a mail client, decoding every MIME part. Restored files are
created exclusively: an existing filename, including a symlink or hard link,
is retained unchanged and reported as a failed sample without a successful
source receipt. Choose a fresh output directory for another kept drill.
It has no dependency on the other Secretary modules, so it runs on the machine
that holds the copy.
Exit code 0 means intact; the report holds counts and identifiers only.

```bash
python3 integrations/secretary/verify_archive.py /path/to/copy --sample 50 --report /outside/the/copy/drill.json
```

## Household document discovery

`household_documents.py` searches the existing private attachment register and
archived message bodies for possible school, daycare, hockey and karate files.
It groups identical file hashes, reports source messages and extraction status,
flags obvious medical, legal and billing sources for extra review, and marks
the archive's coverage as incomplete or unknown. The ranking is only a triage
hint: a school message can contain an unrelated private attachment. It is read-only: a
candidate is not an approved document and no output is sent to RAG.

```bash
python3 integrations/secretary/household_documents.py --root "$GMAIL_SECRETARY_ROOT" --since 2026-01-01 --limit 30
python3 integrations/secretary/household_documents.py --root "$GMAIL_SECRETARY_ROOT" --query "school hockey" --include-unread
```

Run it only on the private host or a private copy of the archive. Its JSON may
contain personal filenames, subjects, short extracted previews and Gmail links;
keep results outside Git. An adult must inspect the original and select each
file before it is placed in the classified household ingestion root. Text
extraction and a matching filename do not establish that a file is current,
safe for children, or suitable for the family corpus.

## Dad desk mail actions

`secretary_mail_desk.py` lists the existing Secretary/Urgent and Secretary/Needs
Reply labels, removes only the selected label from the displayed message IDs, reads
the recent unprocessed Inbox count, and ranks the senders of recent
Secretary/Review mail (metadata only). The desk offers that ranking to create
triage rules. The metadata list groups messages by thread and returns an opaque
continuation for each page of up to 50 messages; the desk offers the following
page. Handling requires the exact selected `messageIds`. The native helper
checks their thread membership, uses `gog gmail batch modify` on those messages,
then verifies their labels. A later reply keeps its own label. It never sends
mail, reads message bodies, archives or trashes.

Install the Core bridge, desk UI and native helper together. An older desk
without a message selection is refused and must refresh. The native `gog`
installation must support `gmail messages search` with `nextPageToken` and
`gmail batch modify`; there is no whole-thread mutation fallback.

Install the sibling `integrations/google/agentx_google.py` with the desk
helper. The [shared Google connection](../../docs/PERSONAL_CALENDAR.md#shared-google-connection)
in `~/.config/agentx/google.json` supplies the credential host's settings.
Explicit CLI options take precedence over `GMAIL_SECRETARY_ACCOUNT`,
`GMAIL_SECRETARY_GOG`, `GMAIL_SECRETARY_KEYRING_FILE`, `GMAIL_SECRETARY_TIMEZONE`
and `GMAIL_SECRETARY_ROOT`, which override the file. An invalid file
refuses the request. Only when it is absent does the desk consult the
`gmail-secretary` plugin settings in `~/.openclaw/openclaw.json` or
`OPENCLAW_CONFIG_PATH`. Core keeps credentials out of SSH commands.

Core uses `SECRETARY_MAIL_SSH_TARGET` and `SECRETARY_MAIL_REMOTE_ROOT`.
The respective legacy defaults are `OPENCLAW_INVENTORY_SSH_TARGET` and
`CODING_DISPATCHER_REMOTE_ROOT`.
The root must be the canonical checkout on that host. With no native settings,
mail actions report unavailable while the rest of the desk remains usable.
Personal Secretary routes are accessible through the private LAN without a
human code. Native Gmail grants and explicit review before family publication
remain separate; the server does not authenticate a parent.
