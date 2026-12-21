# Native recovery sets

The operations supervisor composes complete private recovery generations with
`integrations/operations/recovery-set.py`. Existing Core Mongo/config/Qdrant
backups keep their own schedule. This adapter covers native Hermes homes,
source revisions, private parameters and **all** Qdrant
collections, including collections other than the active document index.

Start the external configuration from the synthetic
[example](../integrations/operations/recovery_set/config.example.json). No home
paths, actual host inventory, credentials or private payloads belong in public Git.

## Independent Hermes profiles

Set `hermesRuntimeRoot` to a trusted, pinned installation on Linux with Python
3.11+ and bubblewrap. Include that root in `privatePaths`. It contains a
40-character Git `revision`, `workspace/hermes_cli/backup.py` and a relocatable
`venv/bin/python` whose interpreter lives under that root. Keep its source
revision and offline dependency kit aligned for standby. Omit `openclaw` and
remove retired homes from private and consistency inputs.

Give each physical Hermes root a distinct archive `id` and absolute `home`.
List its physical child profiles under `nestedProfiles` by name. The parent
ZIP already covers those children. Declare symlinked homes separately by
their physical root. Include each external credential target as an explicit
file in `privatePaths`, along with deployment configuration, private service
units, provider state and the installed operations release. Keep recurring
worker state needed to reconcile delivery and deduplication.

Run the read-only preflight before switching both worker scripts.

```sh
python3 -B recovery-set.py inspect --config "$CONFIG"
```

It reports counts and the pinned revision. It checks declared roots,
nested profiles, mandatory files, linked keys and consistency inputs.
It neither discovers unconfigured independent roots nor verifies a backup.
Compare the declared roots with the instance inventory.

In this mode each native backup and import runs in a separate filesystem
and network namespace. A fresh import gets one archive, the trusted runtime
and an empty home. Gateway revival is disabled. No global launcher, installer,
provider, external credential mount or delivery service is used for a drill.
The sealed inventory ties profile instructions, configuration, native database
snapshots, memories and external credential links to each generation.
Validation also reads explicitly selected private files back from the private
archive and checks their digests without following archived links.

## Native capture and validation

A named `recovery-capture` job uses Core's heavy-work operator admission before
native backup, snapshot and isolated restore operations. The configured `source`
links the authorized recurring work to its session/task or issue. Every occurrence
retains one native supervisor UUID, queue key, dispatch ID and terminal release
receipt. It never loads a model or takes a maintenance lease for the capture.
An instance can set `queue.archiveTerminalAtCount` below Core's queue capacity.
At that threshold, Core's native archive preserves/verifies terminal receipts
and keeps original IDs/keys readable; active or uncertain work is never cleared.

Hermes owns backup/import and process-marker exclusions. A failed backup can be
recreated once within the original admission if Hermes reports only the loss
of its own temporary gateway heartbeat during the read. The rejected ZIP is
discarded, both logs are retained and the replacement must pass all normal
archive and import checks. Missing durable files still fail the capture.

For a legacy configuration only, OpenClaw receives a
separate private source copy with coherent online SQLite snapshots, relocation
metadata and separately preserved historical trees. Its own backup/verify/restore
commands own cache and transient-state exclusions; originals remain untouched.
Required credential targets are selected explicitly in the private configuration.

Mongo is captured with native `mongodump`, never a live directory copy. Qdrant
creates one full native storage snapshot. An ambiguous snapshot response is fenced:
Qdrant does not promise idempotent snapshot creation, so it is never replayed.

Before publication, the adapter imports every Hermes archive into a fresh home
and compares durable files and SQLite contents. Legacy generations additionally
require OpenClaw's native restore and workspace comparisons. Disposable
Mongo and Qdrant containers use `--network none`, no published ports and no live
volume mounts. The Mongo critical owner/catalog collections must match; every RAG
point, vector and payload must have the same canonical digest after restoration.
Native backup exclusions and OpenClaw's operational audit migrations still apply.

Critical owner notes, catalog history, embedding profile and configured files/trees
must remain stable across capture. Each store owns its native snapshot; this is
not a cross-store transaction or continuous replication. Histories, forgotten states
and IDs stay in the original stores instead of being reimported as new memory.
No receipt claims a fresh conversation/model-turn acceptance.

## Rehearsing a sealed generation

Use the operator queue before running a rehearsal on shared resources.
Obtain the manifest SHA-256 independently from the source receipt or the
verified replica pointer. Use the original generation UUID, a fresh dispatch
UUID for the work directory and a trusted local configuration. Keep the work
directory outside the archive. From `integrations/operations`, run

```sh
python3 -B -m recovery_set.drill --config "$TRUSTED_CONFIG" \
  --generation "$RECOVERY_ROOT/generations/$GENERATION" \
  --manifest-sha256 "$MANIFEST_SHA256" --work "$PRIVATE_STAGING/$DISPATCH_ID"
```

The command verifies the generation, stages the required archives privately
and recovers the comparison baselines from the sealed native receipts. It
uses the locally configured native importers and Docker image references.
For independent generations retain the original profile IDs, home strings
and nested profile lists as scope metadata, even during relocation. The drill
requires a matching trusted runtime revision. It reads the sealed inventory
and private archive without accessing live profiles. For historical generations
use matching legacy scope and provision native commands fully offline before
cutting network access. An empty home can trigger a global launcher's installer.
Allow space for the archives and expanded databases. The database containers
have no network access. Each receives only its own read-only archive.

Check `drill.private.json`, native import results and container removal before
finishing the operator request. Exit 3 requires reconciliation under the same
identity. Keep failed evidence private. Mongo restores the full database
with stop-on-error, compares the configured critical collections and reports
an estimated total document count. Qdrant compares every point. Reconstruct
repositories, external links, service settings and credentials separately
using the packaged restore instructions. A successful drill starts no agents
and makes no claim about provider access or delivery of external messages.

## Starting a disposable full profile

Use `recovery_set.boot` on a trusted Linux spare with an existing released
replica, the archived offline Hermes dependency kit and
local images for both databases. The host needs a local Docker daemon, Python
3.11+, Node, bubblewrap, Git, tar and permission to enter the Docker network
namespace using non-interactive sudo. Only the namespace transition is privileged.
Build from a reviewed Git commit while dependency sources are available.
The build uses the product archive alone. The five image digests are published
as a set under the private state directory after a successful build.

The instance supplies a JSON configuration outside the product tree. Set
`spareHost` to the local hostname, `resource` to the normalized host URL with
port used by Cluster Schedule, `coreOrigin` to the operator origin, `replica`
and `state` to distinct private directories and `hermesKit` to the archived
absolute directory containing profile.json and the two hashed dependencies.
Set `stores.mongo` and `stores.qdrant` to local image IDs including the sha256
prefix, `staleAfterSeconds` to the allowed age from capture start and
`minimumFreeBytes` to the scratch space threshold. From integrations/operations run

```sh
python3 -B -m recovery_set.boot --config "$SPARE" build "$PRODUCT_SHA"
python3 -B -m recovery_set.boot --config "$SPARE" status
python3 -B -m recovery_set.boot --config "$SPARE" run "$QUEUE_REQUEST_ID" "$DISPATCH_ID"
```

Status reads local readiness and the source release. Only the run verifies
every sealed artifact. The run needs a current diagnostic operator dispatch
for the spare in [Cluster Schedule](HEAVY_WORK_QUEUE.md). An expired grant or
a reused dispatch stops the exercise. Collect the private result under
`state/dispatches/<dispatch>/result.json` and finish the operator request
with the same identity after confirming removal. Reconcile an incomplete
shutdown under that identity. Never repeat an ambiguous invocation.

The exercise checks sealed coverage for all declared Hermes archives and
reconstructs the repositories. It imports `hermes-nestor` and `hermes-default`
as disposable read APIs for the history test. It starts Mongo, Qdrant, Core,
RAG, Data, Benchmark and its empty runner. Only a historical generation with
an explicit OpenClaw section also requires its packaged runtime and starts
a disposable gateway with opaque session references. No production channels, scheduled workers or inference providers
are enabled. The HTTP services use `AGENTX_ISOLATED_BOOT=1` inside a Docker
network namespace with only loopback. This flag suppresses background recovery
and schedules. The applications can write to their copies, so the launcher
must supply fresh stores and keep every live volume out of the namespace.

The smoke test checks the personal page, catalog, profile, native histories
and vector-backed status, kills the disposable Core and reads the same empty
personal session after restart. It checks queue fingerprints and container
removal. It does not qualify inference, live tools, model-assisted RAG,
external delivery or promotion. The exercised image revisions can differ
from the captured sources. Check both revisions before a real cutover.

## Publication, transfer and retention

Only a fully verified generation is renamed into `generations/<UUID>` and made
`latest.private.json`. Failed or incomplete copies never replace that pointer.
The manifest freezes artifact lengths, SHA-256 values, sources and capture evidence.
The generation contains its private configuration and [restore procedure](../integrations/operations/recovery_set/RESTORE.md).

A separate named `recovery-replica` job uses existing SSH credentials/host keys
and rsync. It resumes the same incoming generation after interruption. The destination
reads and checks every artifact before atomic publication. A lost commit reply is
reconciled against the same manifest, not a new generation. Unchanged complete
copies are reverified without another upload. With
`requireReleaseReceipt: true`, transfer also requires the exact operator terminal
receipt acknowledged by Core. The destination preserves its original bytes and
Core's matching SHA-256 acknowledgment in sibling `source-releases/` files.
These post-capture receipts do not mutate the sealed generation and retain the
identity needed for native queue reconciliation after a Core recovery. Automatic
retention is confined to owned UUID generations and protects the latest good copy. Source pruning requires
a verified off-host receipt; an unreachable destination never destroys the source.

Set bounded source/destination `keep` counts (at least two), a destination free-space
reserve and an explicit freshness threshold. Source runs and uncertain evidence stay
private beside their native receipts. An external `health` setting may publish a
numeric freshness event to existing Core alert intake; alert rules/delivery remain
instance configuration and no mail/Telegram action is added by this adapter.

## Supervision and recovery

Use the **existing native operations supervisor**, not another writable schedule.
Add `recovery-capture` and `recovery-replica` jobs with `python`, `script`, `config`
and `stateRoot` options in the private worker configuration. `transport: "local"`
runs the named worker beside the server data; workstation jobs retain their existing
SSH transport. The same private server recurrence appears in Automations.

Deploy `recovery-set.py`, `recovery_set/`, `host_jobs/`, `host_job_worker.py`
and `host_jobs_control.py` together. Point the local recovery host's worker
root and both jobs' script options at the same release. Preserve the existing
authority, state root and cadence. A manual supervisor run uses that same path.
For a one-off refresh outside cadence, an operator may use
`python3 -B recovery-set.py capture --config "$CONFIG" --request-id "$UUID" --force-capture`.
The flag retains locks, request identity, Core admission and release checks.
Capture submits its own operator request. `queue.startWindowMinutes` sets its
permitted dispatch window, ten minutes by default. Inspect `attemptState`,
`attemptVerified`, the generated manifest and the terminal release receipt.
The check's exit code alone cannot confirm publication.

By default an hourly capture check uses `minimumCaptureIntervalSeconds`
measured from the last completed capture. To keep fixed local hours, set
`captureSchedule` on the recovery profile. For example,
`{"timezone":"Europe/Paris","hours":[0,6,12,18],"acceptEarlyMinutes":45}`
replaces the interval check with four local starts. Keep the existing
supervisor check hourly. Each check considers only the latest elapsed slot.
A deferred attempt retries on the next check. A completed capture covers
the slot even if another attempt was missed. A repeated hour occurs once,
and a skipped hour becomes due after the clock moves forward.

The optional `acceptEarlyMinutes` (0–60, default 0) allows a recently
completed backup to satisfy the upcoming slot. Choose the hours and early
allowance with enough time for off-host transfer before the freshness
threshold, including clock changes. In both modes `refreshOnCriticalChange`
still checks for changed instructions, local memories, owner notes or catalog
records when a scheduled capture is unnecessary. Replication can retry hourly.
`staleAfterSeconds` measures the age of the **captured state** on the off-host copy,
not the date of the latest attempted transfer. Choose all times in the instance.

Deferred, proven failures/offline transfers stay explicit in `attemptState`,
`attemptVerified` and `fresh`; the next normal occurrence retries. The supervisor's
successful check means the check ran, not that a deferred backup was verified.
An ambiguous native effect exits 3, preserves its original queue/worker fences and
blocks replacement. Reconcile its original native result; never clear a quarantine
or delete coordination records to resume. A queue terminal response is required
before capture cleanup. The native [job protocol](OPERATIONS_JOBS.md) and
[heavy-work protocol](HEAVY_WORK_QUEUE.md) retain their authority.

Validate with synthetic tests:

```
python3 -m unittest discover -s integrations/operations/tests -p 'test_recovery*.py'
python3 -m unittest discover -s integrations/operations/tests -p 'test_isolated_boot.py'
python3 -m unittest discover -s integrations/operations/tests -p 'test_host_jobs.py'
```

A native installation must additionally receive one full capture, isolated imports,
verified off-host transfer and scheduled-supervisor receipts before being reported
as active. Detailed private receipts are not copied into Git.
