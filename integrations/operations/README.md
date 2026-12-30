# Native operations helpers

Operations capabilities for an AgentX instance. Use the existing systemd timers and Windows tasks; this directory does
not install a scheduler or start background work. Keep instance settings, receipts,
credentials and backup generations outside the checkout.

The optional [native operations supervisor](../../docs/OPERATIONS_JOBS.md)
centralizes these schedules on a server and exposes safe controls through Core.
It installs no jobs until an operator configures its native runtime.

| Helper | External settings | Behavior |
|---|---|---|
| `codex-usage-sync.js` / `sync-codex-usage-to-prod.ps1` | Endpoint, sessions root | Sends sanitized counters only; `--dry-run` sends nothing |
| `alert-governance-sweep.js` | `AGENTX_ALERT_RULES`, Core URL, Mongo container/database, optional SSH target | Compares by default; `--apply` reconciles managed rules without deleting unrelated rules |
| `alert-telegram-relay.js` | `AGENTX_ALERT_TELEGRAM_CONFIG` (see `alert-telegram.example.json`): chat, forum topic, private token file and JSON pointer | Core's Telegram adapter: scans active alert pages, posts alerts requesting `telegram`, records delivery in Core, and posts one « Résolu » notice per relayed alert. Confirmed one-off queue sends are saved before Core delivery recording so a receipt-write failure does not resend them. Optional `quietHours` hold non-critical alerts and notices; previews without `--send` |
| `council-telegram-relay.js` | `AGENTX_COUNCIL_TELEGRAM_CONFIG` (default `~/.config/agentx/council-telegram.json`): `chatId`, `topicId`, `tokenFile`/`tokenPointer`, optional `councilUrl`, `all`, `lookbackHours`, `maxPerRun` | Mirrors Council sessions that seat OpenClaw agents (or all with `"all": true`) to one forum topic: header with the question, each turn under the speaker's name, then the synthesis, each once and in order. A mirror only: interjections and the chair's decision stay on `/council`. `--create-topic NAME` creates the topic once; previews without `--send` |
| `sync-openclaw-schedule.js` | Core URL and native OpenClaw inventory | Mirrors official jobs; never creates native jobs or copies prompts |
| `verify-native-data-collectors.js` | Data URL, expected scanner IDs, optional `--expect-gpu` collector IDs | Checks current or advancing heartbeat evidence |
| `backup-critical-runtime-state.sh` | `BACKUP_ROOT`, `CRITICAL_BACKUP_VOLUMES`, optional `CRITICAL_BACKUP_MYSQL_CONTAINER` | Archives selected Docker volumes and optional transactional SQL, with SHA-256 evidence |
| `restore-drill-critical-runtime-state.sh` | Exact archive path | Restores into disposable volumes/MySQL and removes only those disposable resources |
| `offhost-backup-replication.ps1` | Required `SourceHost`, `SourceRoot`, private `DestinationRoot` | Copies Mongo, configuration, Qdrant and native-state archives; verifies hashes; retention is opt-in |
| `host_jobs_control.py` / `host_job_worker.py` | External native configuration and state roots | Server recurrence, bounded workstation adapters, replay-safe receipts and inventory |
| `benchmark-public-publish.js` | Outbox; for `--send`: `AGENTX_PUBLIC_SCOREBOARD_TARGET`, `_SSH_KEY`, `_KNOWN_HOSTS`; optional `_EXCLUDE`, `BENCHMARK_SERVICE_URL` | Pushes an allow-listed public copy of the Benchmark scoreboard (machine names, no addresses) by rsync over SSH; previews without `--send`. See [public scoreboard](../../docs/PUBLIC_SCOREBOARD.md) |
| `bundle_delivery.py` | Published source, private staging and local destination | Verified non-destructive delivery into a local workspace |
| `session_archive.py` | `--host-label`, one `--source label=path` per directory or file, `--destination-host`, existing `--destination-root`, private `--state-dir`; optional `--dry-run` | Append-only push of local Claude Code / Codex session transcripts from the host that holds them (`collect` starts it from the archive host); verifies each file by SHA-256 on arrival, replaces a session that only grew, keeps any other replaced version, never deletes, never reads credential files |
| `archive_mirror.py` | Required `--source-host`, `--source-root`, private `--destination`; optional `--latest-zfs-snapshot`, `--remote-receipt` | Append-only pull of a private archive directory (for example the Secretary evidence archive); copies new and changed files, verifies each by SHA-256, keeps replaced versions, never deletes |

## Telegram message quarantine

The alert relay can hold a single uncertain message while continuing its
batch. This option needs Linux, local storage, and `/usr/bin/flock`.
Install `telegram-quarantine.js` beside every copy of
`alert-telegram-relay.js`, including copies imported by Council or report
helpers. The option applies only to alert and resolution messages.

Use one private file for each relay destination. Add an absolute
`quarantineFile` path to the relay config so direct invocations see the
same holds. The service can supply `AGENTX_ALERT_TELEGRAM_QUARANTINE_FILE`.
If both are present, they must match. Add `--require-quarantine` to the
service command to refuse a missing setting. Without either setting or
flag, the original delivery policy remains in effect.

Initialize once with the sender idle. For a new installation with no
outstanding ambiguity, omit the last two arguments. For an existing
uncertain delivery, use its **full Core alert ID** from the private log.
Do not substitute a worker request, queue request, or Telegram message ID.

```sh
node integrations/operations/telegram-quarantine.js init "$QUARANTINE_FILE" --hold-alert "$ALERT_ID"
```

The parent directory must already exist, belong to the relay user and be
writable only by that user. Initialization creates a private file and
refuses to replace it. Never bootstrap over a lost file. Restore it with
the matching delivery state and reconcile the gap first. A preview reads
the ledger without creating a lock or writing it.

The sender locks before reading Core. Before each Telegram attempt it
durably reserves the alert ID and message kind. A crash leaves `pending`.
A missing, inconsistent or malformed acknowledgement leaves `unconfirmed`.
A matching chat, configured topic and positive message ID establish
`acknowledged`. This entry remains until the relay saves local state and,
for an alert, Core acknowledges the delivery update. A failure in these
writes still fails the job. A matching explicit Telegram 4xx rejection
remains a failed delivery. Held messages receive no invented Core status.

Holds have no expiry and are filtered before the batch limit. A queue
outcome or manual hold covers the alert ID. For recurring alerts, only
a higher Core `notificationCount` establishes a new notification. A
resolution has a separate identity and requires a confirmed original send.
The guarded one-minute sender budgets 50 seconds, reserving two 15-second
requests before starting another delivery. Unattempted work remains
eligible under the normal age and quiet-hours policy.

The JSON summary includes the total `quarantined` count. An invocation
with only durably contained uncertainties and otherwise successful work
exits zero. This verifies processing, not receipt of every message.
[Operations](../../docs/OPERATIONS_JOBS.md#installed-local-schedules)
can show this count. Only the private ledger contains per-message evidence.
Keep the sender idle during operator review, retain a private copy, and
compare the matching Core notification, local state and destination.
Leave inconclusive entries intact. After a decision, reconcile confirmed
delivery before removing its hold. Release for another attempt only with
proof of non-delivery and authorization. Preserve all other entries and
replace the file atomically with owner-only permissions. Never replay a
fenced worker request to inspect a hold.

## Core read failures in alert and Council jobs

Install `core-read-refusal.js` beside both Telegram relays and the alert
governance sweep. Update Core before the Council relay. It reads the ten
latest sessions via `GET /api/roundtable/mirror/recent`. This read skips
the stale-session writes performed by the ordinary list. The relay never
falls back to that list.

The relays return exit 2 if the initial Core list read
fails, including a later page before delivery. The sweep can return 2 for
a failed Core read until it attempts its first write. A lost response to a
Core write remains exit 1. The optional per-message quarantine above
handles missing Telegram replies separately. The sweep also returns 1
for remaining drift after recording its report, since it has already
written a receipt.

A [local wrapper](../../docs/OPERATIONS_JOBS.md#installed-local-schedules)
must verify the exit of this invocation before forwarding a refusal.
A service manager's own failure status cannot establish the child exit code.

## Reconciling a stopped Secretary triage pass

The local Gmail triage worker accepts a confirmed failure only after the
runner exits with code 3 and returns a single UTF-8 JSON object on stdout
of at most 1,024 bytes. The object must contain exactly the following fields,
each once. The phase is `rules-check`, `classification-validation` or
`review-validation`.

```json
{"kind":"gmail-triage","requestId":"<same request UUID>","verified":false,"state":"failed","phase":"review-validation","pendingWrite":false,"pendingModel":false}
```

The worker records `failed` with code `TRIAGE_CONFIRMED_FAILURE`. This
counts toward the normal consecutive failure limit. If the supervisor loses
the reply, reconciliation reads that worker receipt under the original
identity. It never launches that occurrence again. A missing or ambiguous
exit-3 proof, a signal or a timeout leaves the request unresolved.

The local operator can close two specific failures. First check the
scheduled request in both Operations and the retained worker. Inspect the
private Gmail audit, outstanding journal, page reviews and inference receipts.
Confirm that the worker exited, all label and journal writes are accounted
for, and no card, proposal or other action needs reconciliation. Keep the
original receipts. Run the following from this directory on the worker host
with the installed triage configuration.

```sh
python3 -B -m host_jobs.triage_recovery --root "$WORKER_ROOT" --config "$TRIAGE_CONFIG" --request "$REQUEST_ID" --actor "$OPERATOR"
```

The preview accepts only the following cases.

- An interrupted attachment review requires three finished Hermes turns, one
  journaled non-action classification, one recorded page without actions, and
  one outstanding attachment. The Secretary refuses task proposals from attachments.
- A scheduled rules refusal requires exactly one audited backlog error for
  unverified Core rules, the initial transport receipt, and no turn directory.
  The rules check precedes Gmail selection but follows the journal retry.
  Any retry writes a cursor first, so the outbox must exist, be empty and
  have both modification and change times predating the pass. If investigating
  a Core restart, independently compare the run window with the container
  creation and start times. The refusal alone cannot identify the outage cause.

Other patterns stay unresolved. Confirm the reviewed preview by adding
`--confirm "$SHA256"` to the same command. This records a failure under the
original worker identity. The supervisor reads that result on its next
tick or through `host_jobs_control.py --root "$OPERATIONS_ROOT" reconcile --request "$REQUEST_ID"`.
It retains the normal schedule. The tool leaves the unverified transport
receipt, pending attachment, mailbox, approvals and delivery records intact.
After a lost response, read the same worker identity before proceeding.

## Session transcript archive

`session_archive.py send` runs on the host where the transcripts live (Windows or
Linux) and needs only Python and SSH to the archive host, whose `python3` runs the
receiving half of the same file, sent with each call. Each source has a label:

```
python3 session_archive.py send --host-label dev-host \
  --source claude-projects=$HOME/.claude/projects \
  --source codex-sessions=$HOME/.codex/sessions \
  --source codex-archived=$HOME/.codex/archived_sessions \
  --source codex-history=$HOME/.codex/history.jsonl \
  --destination-host archive-host --destination-root /archive/agent-sessions \
  --state-dir $HOME/.local/state/agentx/session-archive
```

The archive root must already exist. The tool writes `live/<host>/<label>/<path>`
(the current copy), `versions/<host>/<run>/<path>` (a copy replaced by a
non-append change) and `receipts/<host>/<run>.json` plus `latest-run.json`;
directories are `0700` and files `0600`. A file that disappeared at the source,
for example through a client's own transcript retention, stays archived and is
counted as `missingAtSource`. `.credentials.json`, `credentials.json`, `auth.json`
and `*.tmp`/`*.partial`/`*.lock` files are never read. The local state directory
keeps the size and modification time already archived, so an unchanged file is
not read again; delete it only to force a full re-verification. Transcripts are
verbatim and may contain secrets: keep the archive owner-only and out of RAG.

To keep a source host free of installed code and timers, run `collect` on the
archive host instead: it starts `send` on the source over SSH from this same
file, and the files come back over the source host's SSH to the archive host.
`--state-dir` is then a directory on the source host.

```
python3 session_archive.py collect --host-label dev-host \
  --source-host dev-host --return-host archive-host \
  --source claude-projects=/home/owner/.claude/projects ... \
  --destination-root /archive/agent-sessions \
  --state-dir /home/owner/.agentx/session-archive/state
```

On a Windows workstation the operations worker runs `send` as the
`session-archive` handler. For a Linux source, schedule `collect` from the
archive host's user timer, for example hourly (`OnCalendar=hourly`,
`Persistent=true`).

Core defaults to loopback port 3180; Data defaults to 3183. Linux helpers on the
same host use the internal/loopback endpoint. Windows consumers may use the private
HTTPS LAN entry without a human code. Usage sync sends no parental bearer and
requires an explicit API acceptance receipt. Remove obsolete access-code arguments
from existing tasks/wrappers. Redirects are rejected. Trust the instance CA through
normal Node configuration; never disable TLS verification.

For a Windows usage task running in the signed-in user's session, set its executable
to `%SystemRoot%\System32\wscript.exe` and its arguments to
`//B //Nologo "<operations-dir>\sync-codex-usage-hidden.vbs" -Endpoint "<endpoint>" -LookbackDays 7`.
Keep the VBS launcher beside `sync-codex-usage-to-prod.ps1` and `codex-usage-sync.js`.
It starts PowerShell hidden from creation and waits for its exit code, preserving
Task Scheduler's result and overlap policy. Starting PowerShell directly with
`-WindowStyle Hidden` can briefly show a console and interrupt typing.

Other interactive background tasks can use `run-hidden.vbs` with one private
UTF-16 command file. That file contains the original quoted executable and argument
string on one line, without a trailing newline. Set the task executable to
`%SystemRoot%\System32\wscript.exe`, with arguments
`//B //Nologo "<operations-dir>\run-hidden.vbs" "<private-command-file>"`.
Preserve the task's working directory, user, triggers and settings. The launcher
passes the configured command unchanged, starts it hidden and waits for its exit
code. Missing or invalid configuration returns 2; a launch failure returns 1.

The alert example is disabled and uses local logging. Preserve the live instance's
rule IDs, delivery channels and cadence when copying its private configuration.
The alert protocol accepts the `aiops-operator` authority and its matching
drift-event identity; preserving that identity avoids duplicate alerts. Mongo
container/database must be explicitly updated for the selected canonical project; the defaults match `agentx` / `agentx_product`.

For native backups, set `BACKUP_ROOT` to an external absolute directory and
`CRITICAL_BACKUP_VOLUMES` to the existing space-separated volume list in the unit's
external environment file. MySQL is optional; when selected its existing
`MYSQL_DATABASE` and `MYSQL_ROOT_PASSWORD` environment are used inside the container.
No live MySQL data directory is archived. New archive manifests include checksums;
restore drills also accept the old version-1 manifest and logical SQL filename.
Off-host receipts live at
`<SourceRoot>/latest-offhost-receipt.json` and are not restore acceptance.

Before updating a native task/unit, snapshot its executable, arguments, environment
file paths, identity, triggers and enabled/running state. Change paths/settings
within that same supervisor, preserving the cadence. Disabled retired tasks stay
disabled. Deployment uses the `agentx` launcher; there is no auto-push or
auto-deploy script.

Validation: 35 Node checks cover counters, access-code transport, alert evidence,
schedule projection and collectors. Bash and PowerShell syntax parse locally.
The existing Linux Compose CI job runs `tests/backup-roundtrip.sh` with disposable
volumes and MySQL: full backup/restore, old archive compatibility, volume-only
restore and rejection of corrupt payloads. Native task activation and real backup
acceptance are per-instance work.

`archive_mirror.py` mirrors a directory that only grows, such as the Secretary
evidence archive, to another machine. It lists the source over SSH, transfers
new or changed files as one tar stream per batch, and accepts a file only when
its SHA-256 equals the source's. A file that changed at the source moves the
previous local copy to `versions/<run>/`; a file that disappeared at the source
is only counted (`missingAtSource`). Transient paths (`downloads/*`, `*.tmp`,
`*.partial`, `backfill.lock`) are skipped. With `--latest-zfs-snapshot` it reads
the newest snapshot under `<source-root>/.zfs/snapshot`, so listing, hashes and
content come from one consistent point in time. Files live under
`<destination>/current`; `latest-run.json` and `runs/` hold counts only, and
`--remote-receipt` writes the same counts back to the source host so its age can
be watched there. On Windows the destination gets an owner, SYSTEM and
Administrators ACL without inheritance. Schedule it with an existing Windows task
or systemd timer; a missed run is caught up on the next one.

The transfer copies only requested regular-file bytes with the listed size;
tar links, metadata and unrequested paths are ignored. It does not require the
`tarfile` extraction filter added in Python 3.11.4.

## Bounded ranking runs

`ranking_operator.py` is a Linux operator for an already approved
ranking plan. It calls Benchmark's normal batch and completion APIs and
[Core's operator protocol](../../docs/HEAVY_WORK_QUEUE.md#stopping-one-benchmark-batch).
It never enables the general coverage job or changes the judge default.
Python 3.11+, SSH with a verified host key, and a remote Linux queue wrapper
with access to a private receipt directory are required.

Install the operator with its sibling modules `ranking_plan.py`,
`ranking_queue.py` and `ranking_repairs.py`.

For host-local restoration, callers can pass the matching Core queue record
as `host_job` to `snapshot`. This checks hostnames, physical device aliases
and active controls. An active batch without a matching runtime workload
still blocks restoration. Always acquire the native lease through Core's stop
route and verify the terminal receipt and the original pin before finishing
the queue request. Ordinary ranking runs keep the default batch guard.

Create a private directory containing `plan.json` and an empty `receipts/`.
The plan comes from a reviewed installation inventory. Keep the directory
outside Git. Invoke the script with the directory for a read-only preview.
An explicit `--tick` follows one outstanding dispatch or starts at most one
new batch. A user timer may repeat that command on the same directory.
Use a single durable directory per campaign, including across upgrades.

| Plan fields | Source and purpose |
|---|---|
| `origin`, `actor`, `key`, `source` | Private gateway origin, stable caller, lowercase campaign prefix, Core coding source with session ref and task or issue |
| `ssh`, `wrapper`, `bucket` | SSH alias, absolute queue wrapper path and remote private receipt directory |
| `targets` | For local execution, ordered entries with unique `id`, ascending numeric `priority`, `host` URL, `hostId`, `model`, `digest`, `mode` (on/off), optional `runtime`, `cpu` and `protected`. Set `prior` to the map of cohort to covered count returned by `rows_for` and each row's catalog progress. These existing series remain separate. |
| `execution` | Reviewed per-mode local execution settings, including `think`, one repeat, disabled early stop and verified `force_num_ctx` |
| `pins`, `judge` | Host URL to `pins_of` snapshot of host preferences. The judge uses the resident host, hostId, model, digest, runtime fingerprint in `runtime` and pin window in `context`. Protect this endpoint in both services. |
| `judge.qualificationContract` | Optional exact `qualification_contract_fingerprint` from the reviewed judge record. A different contract cannot launch, even before the first batch. |
| `catalog`, `scoringProfile` | `ranking_plan.catalog_hash` of the prompts response and `ranking_plan.fingerprint` of the scoring profile, both on the API data objects |
| `scorer`, `references`, `referenceCount` | Approved scoring version, reference fingerprint and count from the native full judge qualification |
| `maxJudgeTokens`, `maxJudgeTimeout` | Maximum judge output tokens and timeout in milliseconds |
| `repair` | Optional frozen map from local target IDs to ordered question IDs. An approved repair uses a fresh series and one generation per job. |
| `reviewedLimits` | Optional map from a held repair job key to its verified Core release receipt SHA-256. After reviewing an otherwise valid, scored output that reached the requested limit, record the digest to advance to the next question. The operator rechecks the batch, response, controls and budget before reservation and again before dispatch. This leaves the hold, grade and original plan fingerprint intact. Other failures remain held. |
| `strictPilotRecord` | Optional reviewed qualification ID for the resident pin. A failed qualification permits only strict deterministic numeric and JSON items without semantic fallback. Without this field the operator waits for a qualified judge. |

A first batch uses one question. Later batches use at most four, with
one question for slow runs or a reasoning judge. With a complete native
timeline, the size estimate counts loading and restoration once per batch.
It measures the interval from first test through last grade and uses the
slowest observed rate. The four-minute sizing target never releases a claim.
An incomplete timeline uses the entire recorded duration. The operator waits at
least two minutes after actual release. Without a qualifying configuration
the local pilot only requests explicit strict items. An ordinary deterministic mismatch
can fall through to a judge, so those items wait. The first passing full
qualification can open a separate series if its settings differ from
the strict pilot. The operator never merges these series. Once judge-based
grading starts, a changed judge contract requires review. A scorer, catalog
or protected pin change also needs review.

Before a judge-dependent series starts or resumes, the operator checks
the decisive qualification record and requires a different model family
using Benchmark’s name-based family rule. A completion token can select
any remaining question. The judge must therefore have passing reference
cases in every category that can invoke it, including the scoring category
when it differs from the catalog category. A strict pilot uses explicit
question IDs and excludes conflicting scoring plans and semantic validators.
The operator repeats these checks after reservation and before dispatch.

### One isolated subscription model

A standalone subscription plan uses a private directory, unique `key`,
`actor` and remote receipt bucket. Keep the reviewed local
judge, its exact `qualificationContract`, host pins, prompt catalogue,
scoring protocol and stop signal. Set `execution` to `{}` and construct
`targets` from the exact entry approved for this run. For example, with
the API data object from `GET /benchmark/api/benchmark/targets` and the
reviewed target ID, use

```python
from ranking_plan import subscription_target

profile, = [t for t in catalog["targets"] if t["id"] == approved_id]
plan["targets"] = [subscription_target(profile)]
```

An existing local campaign may append one approved subscription target
to its target list under its lock, retaining its local execution settings.
After pinned local work, selection alternates between that target and the
highest priority eligible local contender. An unavailable target yields to
other work. Both share one timer, journal, stop signal and cooldown.
Each batch contains only one candidate.

The operator checks that the broker still offers the same isolated model,
with included billing, no paid grant or fallback, and server-side sampling.
It requests reasoning, one call per prompt and a three-minute timeout.
The receipt identifies the provider's native output ceiling. The operator
accepts a result only if the worker reports at most 16,384 output tokens.
This post-call check cannot limit actual subscription consumption.
Only the shared judge host is scheduled in Core. Acquisition and release
events must both confirm zero exclusive claims.

Benchmark's completion endpoint serves local models. For subscriptions
the operator requests explicit prompt IDs, starting with the same
`ranking-v2` suite and then covering the rest of the general catalogue.
Each release binds worker receipt fingerprints to the selected model and
questions. Before continuing, the operator checks that the distinct IDs
in its ledger agree with the leaderboard count for this cohort. It parks
the series on changed identity, unqualified judge or inconsistent evidence.

### Stop and reconciliation

Create `STOP` in the plan directory (or the optional absolute `stopFile`)
to prevent more launches. Leave the observer running until Core accepts the
receipt. Check `status.json`, the last selection in `series.json` and
the exact request, dispatch, batch, claim timeline and receipt in
`receipts/`. A native stop or failed progress parks the affected target.
An unresolved dispatch, invalid release or unexpected exclusive judge
claim fences the campaign. The observer reconciles lost launch responses
by the original batch tag or completion token. If it cannot identify one
matching batch, investigate that exact request before any more work.
Never remove a sent marker or create a replacement request to bypass it.

Run the isolated Python tests with
`python3 -B -m unittest discover -s integrations/operations/tests -p 'test_ranking_*.py'`.

## Scheduled reports

The supervisor owns each calendar and dispatches a named local producer.
During migration, keep the former cron disabled. The worker verifies its identity,
idle state and destination before starting a scheduled run. Set the worker's
`legacyDeliveryMode` to match the preserved Telegram setting (`announce` or
`none`). Import a silenced cron with explicit `deliveryMuted: true` in the
supervisor job. This preserves normal generation without sending reports or
failure notices. Manual runs are previews and never send.

After permanently stopping the old scheduler, check for running, unresolved
and already delivered occurrences. Preserve the supervisor and worker state
directories and their occurrence records. For each transferred job remove
`legacyTask` from the supervisor, retain its enabled state and schedule, and
set `deliveryMuted` explicitly. On the local worker set `options.ownership`
to `operations` and remove `legacyJobId`, `legacyDeliveryMode` and `openclaw`.
For Telegram reports, keep a private `deliveryConfig` with a standalone
`tokenFile` and optional JSON `tokenPointer`. Bind `options.deliveryIdentity`
to exactly its `accountId`, `chatId` and optional `topicId`. The worker
checks the recipient before generation and each send. The standalone shared
drive Janitor is always silent and omits both delivery settings.

Install `host_jobs` with its siblings `alert-telegram-relay.js`,
`telegram-quarantine.js` and `core-read-refusal.js`.
The deterministic producers still live under the historical
`productRoot/integrations/openclaw/jobs` path. Include the reports,
Janitor and subscriptions scripts, including `subscription-audit.js`.
Keep the subscription audit workspace outside any retired runtime and
preserve its audit state. Verify with a manual preview before resuming
any paused job. The supervisor only sends a new scheduled occurrence.

The operator can patch `deliveryMuted` alone with the native supervisor
and current revision. Turning delivery back on leaves completed occurrences
alone. A mute during a long scan prevents sending. If a part was already
confirmed, reconcile the private acknowledgements before any intervention.
Use `lastScheduledRun` for the scheduled result. Only a verified
`metrics.delivered` proves a send. A muted run and an empty exception-only
briefing have separate `deliveryMuted` and `suppressed` flags.

## Council team mirror

With `all` off, the Telegram mirror follows discussions with a seated team
member. It recognizes the existing OpenClaw seats and their named Hermes
equivalents. A chair alone, an unrelated reader, a Codex participant or a
model-only panel does not qualify a discussion.

After retirement, Core offers only equivalent Hermes members explicitly
configured for read access with runtime participation enabled. Each turn
uses a stable consultation ID derived from the Council, member and round.
The advisory instructions and the most recent transcript share the 8,000
character consultation limit. Reconcile an uncertain turn in its original
journal. Keep the mirror's existing delivery state when updating it.

Run `node --test integrations/operations/tests/council-telegram-relay.test.js`
to verify filtering and delivery bookkeeping without a Telegram send.

## Reconciling a capture check refused before dispatch

An interrupted capture can leave a preparing receipt after releasing its
process lock. A different scheduled check with no work directory defers
without taking ownership. It cannot start a backup until the original receipt
becomes terminal. Missing or unknown native outcomes remain fenced.

For older workers a refused check may itself be recorded as unknown. First
reconcile the interrupted predecessor with its native owner, including
temporary databases and the original Core release. Confirm that no process
or native effect remains outstanding. Save the original queue response from
Core (the JSON envelope containing data and its releaseReceipt). For a
failed predecessor whose recorded lifetime spans the check, preview from
the operations directory on the local worker host.

```sh
python3 -B -m host_jobs.capture_recovery --root "$WORKER_ROOT" \
  --supervisor-root "$OPERATIONS_ROOT" --request "$REFUSED_CHECK" \
  --previous "$FAILED_CAPTURE" --core-receipt "$SAVED_CORE_RESPONSE" --actor "$ACTOR"
```

Inspect the matching identities, times and release receipt. Repeat the same
command with --confirm and the returned digest only for a proven refusal.
This retains the original worker record inside a terminal failure. It never
publishes a generation, releases a runtime or launches work. Use the normal
supervisor reconcile command on the refused check and verify the next due
capture, isolated imports, native release and off-host copy. An unreadable
or conflicting record needs native investigation.
