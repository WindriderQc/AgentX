# Native recovery sets

The operations supervisor composes complete private recovery generations with
`integrations/operations/recovery-set.py`. Existing Core Mongo/config/Qdrant
backups keep their own schedule. This additional adapter covers native Hermes
and OpenClaw state, source revisions, private parameters and **all** Qdrant
collections, including collections other than the active document index.

Configuration is external; start from the synthetic
[example](../integrations/operations/recovery_set/config.example.json). No home
paths, actual host inventory, credentials or private payloads belong in public Git.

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

OpenClaw receives a
separate private source copy with coherent online SQLite snapshots, relocation
metadata and separately preserved historical trees. Its own backup/verify/restore
commands own cache and transient-state exclusions; originals remain untouched.
Required credential targets are selected explicitly in the private configuration.

Mongo is captured with native `mongodump`, never a live directory copy. Qdrant
creates one full native storage snapshot. An ambiguous snapshot response is fenced:
Qdrant does not promise idempotent snapshot creation, so it is never replayed.

Before publication, the adapter imports every Hermes archive into a fresh home
and compares durable files and SQLite contents. It receives OpenClaw's native
restore and compares workspace instruction/personality/memory files. Disposable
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
Provision their dependencies before cutting network access. An empty Hermes
home can trigger an installer even on a machine with a working gateway.
For an offline rehearsal, supply an already provisioned native import command
in the trusted rehearsal configuration and isolate its network separately.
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
replica, the offline Hermes dependency kit, the native runtime packages and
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

The exercise reconstructs the repositories, imports the two Hermes profiles
and starts Mongo, Qdrant, Core, RAG, Data, Benchmark, its empty runner, two
Hermes read APIs and an OpenClaw gateway. Only opaque session references enter
the gateway. No production channels, scheduled workers or inference providers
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
python3 -m unittest discover -s integrations/operations/tests -p 'test_recovery_set.py'
python3 -m unittest discover -s integrations/operations/tests -p 'test_recovery_schedule.py'
python3 -m unittest discover -s integrations/operations/tests -p 'test_host_jobs.py'
```

A native installation must additionally receive one full capture, isolated imports,
verified off-host transfer and scheduled-supervisor receipts before being reported
as active. Detailed private receipts are not copied into Git.
