# Native operational jobs

`/automations` is Core's shared operations hub. Its catalogue and calendar combine
the Operations supervisor and the Core backup scheduler. The catalogue also
shows external schedules declared to Operations. Their native clocks stay on
the originating machines.
The shared System navigation has one entry. `/operations-jobs` redirects here.
`/cluster-schedule` redirects to `/automations?view=calendar` for placement,
measured usage and the heavy-work queue. The explicit `?view=screen` form
renders the embedded schedule. Agent Ops retains agent dossiers,
responsibilities, attention and documented obligations.

`GET /api/automations` returns the `agentx.automations/v1` catalogue in
`data`. Only native Operations definitions, its external declarations and the
Core backup appear in `jobs`. This includes paused definitions. A host inventory
row, an agent heartbeat or a calendar mirror cannot add a job. OpenClaw mirrors
appear only in `archives` as disabled references. Core never polls the retired
runtime here. A runtime with no scheduled jobs has no catalogue source.

| Job fields | Meaning |
| --- | --- |
| `owner`, `id`, `nativeId` | Supervisor IDs remain usable by existing controls. An external declaration uses a stable opaque ID derived from its host label and native ID. Its original identity is available on the owner page only. |
| `scope`, `hostId` | Fleet jobs have a null host. A unique machine label identifies a host, VM or edge node in the ecosystem composition. Core backup follows the Core service placement. An explicit host scope without a match keeps a null ID. The default without either is fleet. |
| `cadenceSeconds`, `nextRunAt` | Nominal frequency and the scheduler's upcoming UTC occurrence. Missing values are null. Weekday jobs have a nominal daily cadence. |
| `lastRun.startedAt`, `lastRun.result` | Confirmed UTC start and `success`, `failure`, `missed`, `fenced` or `unknown`. A missed slot has no start. `fenced` marks a supervisor run whose outcome is uncertain and held until reconciliation; it confirms no start. A dedicated scheduled receipt takes precedence. `lastNativeRun` preserves the original supervisor receipt for troubleshooting and reconciliation. |
| `observed`, `observedAt`, `stale` | A fresh source confirms an execution. Source time and run time are distinct. Unconfirmed starts, simulations and manual previews cannot confirm a scheduled run. An unavailable, undated, future or two-minute-old source cannot certify a run or next occurrence. |

Only enabled jobs feed the [orbit view](ECOSYSTEM_LIVE.md#automation-orbits).
Both reads leave calendar synchronization to the existing observer. Neither
read starts work or changes a schedule. Core's Backup screen owns its policy.
Existing host-job actions use `/api/operations/jobs` with native revision and
request fences. Declarations and archives have no execution controls.

The Calendar view reuses the existing Cluster Schedule page and its
`/api/cluster/schedule` timeline, host, queue, placement and utilization APIs.
There is one calendar controller and recurrence resolver. Task/host switches,
search and owner filters share that view. Measured utilization is an expandable
section of the same page. The former Resources URL redirects here; there is no
parallel agenda or second calendar API. Core backup recurrence is a read-only
virtual entry from its native scheduler, without another persisted schedule.
The History tab contains supervisor receipts. The Backup screen retains
Core backup history. Windows inventory and local execution retain
their source boundaries. This full-profile capability adds no Nestor or family
grants.

The native server supervisor owns one configuration, occurrence state and dispatch
receipts outside Git. Core calls its named entrance over SSH; cadence and pause
changes are revision-fenced writes to that same authority. Cluster Schedule mirrors
its safe projection rather than owning another executable schedule. No command,
credential, executable path or source path is accepted from a browser.

## Placement

Collectors execute beside local sessions; backup and archive copies execute beside
the off-host destination. Published bundles are delivered through verified SSH
transfer into a local workspace, retaining existing files. The server schedules
these named adapters. Its systemd timer continues when Core is unavailable; an
acknowledged complete backup marker may be cached for recovery transfer.

Supported handlers are usage counters, submit-only memory collection, off-host
backup replication, archive mirroring, session transcript archiving, bundle
delivery and [native recovery sets](RECOVERY_SETS.md). Local transport runs
recovery beside the server data; other jobs retain their installed SSH transport.
The memory handler
preserves the native source filters and watermarks and never synthesizes or applies
memory. Existing synthesis remains under its native owner. These handlers do not
invoke inference or change model pins. Heavy coding/qualification work still uses
[the heavy-work queue](HEAVY_WORK_QUEUE.md) and existing native ownership.

### Installed local schedules

A `local-wrapper` runs only for a new scheduled occurrence. Install a local
worker with a separate state root. Its only options are `supervisorRoot` and
the absolute path `executable` owned by the worker user or root, executable
and not writable by group or others. The supervisor passes no arguments.
On success print only the JSON object
`{"kind":"local-wrapper","requestId":"<AGENTX_OPERATION_REQUEST_ID>","verified":true}`
and exit zero. An alert wrapper may add one optional top-level integer
`telegramQuarantined` from 0 to 1,000,000, measured from the
[private relay ledger](../integrations/operations/README.md#telegram-message-quarantine)
after verifying its fresh systemd invocation ID. Update the worker before
the wrapper. Older workers reject extra fields. Only the count reaches
Operations. The card and history show a warning for a positive count on a
verified completed scheduled run. Completion confirms the relay pass and
may include held messages.

Exit 2 means a confirmed refusal before effects. A confirmed
deferral after release may return exit 3 with exactly
`{"kind":"local-wrapper","requestId":"<AGENTX_OPERATION_REQUEST_ID>","state":"deferred"}`.
It records a failed occurrence with `LOCAL_DEFERRED` and allows the next slot.
Other
nonzero exits and uncertain results fence the request until reconciliation.
A read-only fetch can set `continueOnFailure: true` in the supervisor job to
keep future occurrences after repeated refusals. It never retries a lost reply.

Install the schedule locally. Besides the regular cadences, only this kind
allows a one-minute interval. An interval can restrict its local hours with
`activeHours: [4, 24]` (inclusive start, exclusive end). Use an exact UTC minute
as `anchorAt` and an interval that divides the hour and aligns with the UTC
offset. A missed slot cannot trigger a run outside that window. Start disabled,
stop the old timer while its service is idle, then enable with the current
revision. The first due slot is the next one. Manual runs and cadence changes
through Core are refused.

Use a top-level `declarations` list for schedules still owned by other hosts.
Operations exposes only `hostLabel`, `nativeId` and `cadence` for each entry.
Declarations have no worker, recurrence in the supervisor or launch controls.

An optional private `AGENTX_INSTANCE_ROOT/config/automation-scopes.json`
annotates existing rows. Use `fleetOperations` for work that covers several
machines even when its executor is local. Match declarations by exact host
label and native ID. A changed cadence string invalidates the annotated
seconds until reviewed. Declarations have no observed run or next occurrence.
The file cannot install a schedule, create a row or supply a receipt.

```json
{
  "version": 1,
  "fleetOperations": ["replicate"],
  "declarations": [{
    "hostLabel": "Lab", "nativeId": "audit.timer", "cadence": "daily",
    "scope": "host", "cadenceSeconds": 86400, "name": "Audit"
  }]
}
```

To transfer the Finance inbox clock, set `FINANCE_INBOX_SCHEDULE_ENABLED=false`
while keeping the existing paths. Verify that Core reports an enabled inbox
with no internal timer before enabling the local schedule. The worker posts
its UUID v4 as `operationRequestId` to `POST /api/finance/inbox/scan` once.
Only the active singleton accepts this mode. Check HTTP 200 and the matching
`data.requestId`, `started: true` and `completedAt` after Finance releases
its lock. HTTP 409 with `FINANCE_SCAN_DEFERRED` and the matching receipt
confirms deferral after release. No file details are returned. A normal interactive request still
returns HTTP 202. To restore polling, pause the job, reconcile any accepted
scan, then remove the override.

### Scheduled reports

The local `scheduled-report` worker runs the existing named report producers.
The job ID must match a name in `host_jobs/report_commands.py`. The supervisor
owns the installed daily, weekdays or weekly schedule, including its time zone.
The supervisor's `legacyTask` and worker's `legacyJobId` identify the same
paused OpenClaw command. The worker checks the previous owner, account, chat
and optional topic before starting work and before sending. Keep the paused
record until the handover check is retired.

Use a private worker root and separate private Telegram settings for each
destination. Settings reference the bot token file and pointer and contain
`accountId`, `chatId` and, for a forum, `topicId`. Worker options include
`supervisorRoot`, `deliveryConfig`, `productRoot`, `python`, `openclaw`,
`node` and `report`. Install the Operations package and the matching report
producers together. The worker timeout covers generation. Allow additional
supervisor time for two CLI checks, credential validation and all message parts.

1. Stage disabled. Run a manual preview with a UUID. It creates no Telegram
   messages, updates no personal reminder receipt and uses a temporary
   subscription workspace. The storage preview renders the saved assessment
   without requesting a new scan or publishing a strategy. Only scheduled
   runs request the normal inventory refresh.
2. Compare the preview, the legacy receipt, the registered destination and
   next occurrence. Prove the previous job idle, pause it and verify its
   state before enabling Operations. Resuming skips paused occurrences.
   Replaying the same UUID returns the existing receipt.
3. Inspect `lastScheduledRun` independently of manual previews. Delivery
   requires positive acknowledgements for every plain-text part. An empty
   exception-only briefing records `suppressed`. Only these two outcomes
   confirm a successful scheduled report. Optional repeated failure notices
   use the configured topic after two failures with a six-hour cooldown.
4. On ambiguous delivery, the worker retains the occurrence, private digest
   and acknowledged message IDs. The request stays fenced. Inspect those
   records and the target conversation before any recovery. Never replay
   the report because a reply is missing. For rollback pause Operations,
   resolve every accepted request, then resume the native job only for a
   future occurrence that has no previous delivery.

### Secretary health

The optional `secretary-health` job runs a read-only Gmail check, verifies
triage evidence and maintains the existing native triage cadence and recovery
policy. Triage remains a separate OpenClaw job. The worker's private options
are `python`, `productRoot`, `account`, `gog`, `openclaw`, `triageJobId` and
`legacyWatchdogId`. Keep the worker deadline above the combined bounded
subprocess deadlines. Use the ID `gmail-secretary-health-watchdog` for the
Secretary desk. The desk checks recent verified Operations receipts and
reports conflicting active schedules or a stale observer.

Stage the job paused, retaining the interval and anchor. Pause the original
watchdog and confirm it is idle. Check one manual run by request ID, enable
recurrence, then verify a scheduled receipt. To roll back, pause Operations
and prove the last execution terminal before resuming the original watchdog.
Keep its native record for the handover check.

This health check continues through acknowledged failures. The supervisor's
optional private `failureAlert` contains `node` and `config`, an absolute path
to a dedicated Telegram relay settings file with a required topic. After two
consecutive failures, a failed scheduled run can trigger a fixed notice.
The supervisor reserves delivery before sending, limits reminders to one
per six hours and records `sent` or `unknown` in private state. An uncertain
execution still fences further starts.

### Mint/APT qualification

The `apt-maintenance-plan` handler runs as an **unprivileged** Linux user and
has only a simulation action. `apt-maintenance-plan.py` imports Mint's installed
security classifier, resolves the complete dependency batch with python-apt and
calls APT with fixed `--simulate --no-remove --only-upgrade` arguments. It never
refreshes indexes, downloads packages, applies changes, closes applications,
restarts services or reboots. No configuration or browser field enables an apply
action. It requires Linux Mint's installed `mintupdate`, `python3-apt` and Gio.

The versioned local policy explicitly allows source packages and trusted origin
names. Exclusions win over the allowlist, including dependencies. Removals,
downgrades, new packages, holds, unexpected origins, priority update-tool changes
and oversized batches refuse qualification. Dpkg audit, real APT exit status for a nonempty batch and
unchanged package/index/configuration inputs condition the completed receipt.
The native index-success marker is reported separately: its absence or age never
becomes proof of fresh signed indexes. A completed simulation is not installation
coverage, a refreshed index or confirmation that an already running browser uses
the candidate version.

### Linux patch coverage

Automations shows coverage for the POSIX hosts registered with the operations supervisor, including hosts awaiting a first observation. A native `apt-patch-observation` job on a Debian-family host reads the installed python3-apt cache, the periodic APT success marker, the reboot marker and up to 2 MiB at the end of the current dpkg log. Its worker options are `python` (the system Python with python3-apt) and `stateRoot`. The job uses the regular host-job schedule and immutable request identity.

The private receipt under `stateRoot/observations/<requestId>.json` includes held and pending package names and versions of logged upgrades confirmed against installed versions. Core receives aggregate counts. Held packages and the dated exclusions from a Mint policy simulation are separate. The absence of a reboot marker reports only that observation. Missing log access leaves installed-upgrade coverage unknown. Core ages both the latest observation and the APT success marker using the host's `patchMaxAgeHours` (default 24). An unavailable producer or an old or missing marker leaves current update availability unknown. Opening the page reads saved receipts without contacting package managers. The existing Operations Watch includes unknown coverage, available updates or a reported reboot marker for hosts with an enabled observation job.

### Configuring the Mint planner

Start with `host_jobs/apt-plan.policy.example.json` and a disabled native job:

```json
{"id":"security-plan","kind":"apt-maintenance-plan","hostId":"terminal",
 "enabled":false,"schedule":{"type":"weekly","weekday":6,"at":"04:00","timezone":"UTC"},
 "timeoutSeconds":300}
```

The worker job adds only local options `python`, `policy` and `stateRoot`.
The server host sets `platform: "posix"`, `sshTarget`, `python`, `root` and
`stateRoot`; Windows remains the default transport. POSIX arguments are quoted
and only named worker verbs and validated identities cross SSH. Worker runs keep
the existing stable-request receipts and unresolved-outcome fences. Weekly days
are Monday (0) to Sunday (6); local time follows the configured time zone.

For an executor without an existing trusted SSH entrance, authorize the server's
public key with an OpenSSH forced command rather than a general login. Use
`restrict,from="<server-address>",command="/usr/bin/python3 <operations-root>/host_job_ssh.py --root <private-state-root>"`
before the public key in `authorized_keys`. Verify the executor's host key through
an independently trusted channel before adding it to the server's known hosts.
The forced entry accepts only the exact configured Python/worker/state prefix
and `run`, `status` or `inventory` with bounded identifiers. Shells, extra paths,
duplicate parameters and arbitrary commands refuse before worker state is opened.
It delegates to the same worker and adds no scheduler, privilege or apply action.

The existing operations supervisor is the sole owner of this proposed cadence.
Keep any native Mint automatic-installer timer disabled rather than duplicating
the same occurrence. The planner checks its policy's real weekly window before
reading package inputs and again before accepting success, including resume or
offline catch-up. Direct qualification without `--enforce-window` is read-only
and reports whether it occurred inside that window. Installation into a runtime
and enabling its recurrence remain separate operator actions.

Private per-request manifests stay beside the native worker. Core's existing
operations hub/history/calendar show only the simulation flag, candidate,
selected and excluded counts, freshness indication and receipt dates. No package
manifest, policy path or executor privilege is exposed to a browser.

Session transcript archiving runs beside the transcripts and pushes only new or
changed files; it has no source gate because its own state skips unchanged files.
Backup copies require a recorded complete Core backup. Archive mirroring requires
an available snapshot; bundle delivery requires a published manifest. An unchanged
source does not cause another scheduled copy. Manual runs retain the source gate.

## Installation

Copy the product helpers and their `host_jobs` package to stable, versioned native
runtime directories. Configure `host_job_worker.py` on the workstation with a
private `state/config.json`: job IDs, their named handler options, local paths and
existing state/watermark locations. Configure `host_jobs_control.py` on the server
with a separate private root and its server-owned `config.json`. Both use version 1;
the server configuration declares hosts and recurrence, and the worker configuration
declares the allowed local adapters. Instance settings never belong in product Git.

Start from the disabled synthetic example in
`integrations/operations/host_jobs/config.example.json`. Adapt the supplied service
and timer to the native user. The external environment file supplies
`AGENTX_OPERATIONS_CONTROL` and `AGENTX_OPERATIONS_ROOT`. Authorize and verify SSH
host keys in both directions. A Windows task depending on desktop SMB credentials
needs a tested transfer adapter before switching to SSH execution.

Core receives these external environment settings:

- `AGENTX_OPERATIONS_SSH_TARGET`: native server SSH target; unset disables the bridge.
- `AGENTX_OPERATIONS_ROOT`: absolute server state/configuration root.
- `AGENTX_OPERATIONS_CONTROL`: absolute native `host_jobs_control.py` path.

Core uses its existing native SSH key/known-host configuration with strict host-key
checking. Source controls must remain protected by the existing private LAN entry
and browser-origin guard. No new grants are added to Nestor or family consumers.

Snapshot the existing Windows definitions and compare source filters, credentials,
retention and destinations before migration. Validate the native adapters, ensure
old jobs are idle, and disable their old recurrence before activating the server
supervisor. Keep original XML and qualification receipts outside Git. Disabled
standby launchers remain disabled. A paused native job may be run explicitly;
pausing affects future automatic starts and preserves accepted execution identities.

## Execution and recovery

`accepted → running → completed/failed`; a host unavailable before SSH command
acceptance becomes `waiting-host`. The supervisor retries that same identity when
the host returns. Uncertain command acceptance or a lost result becomes `unknown`
and remains fenced. Reconcile the same request through the native worker receipt;
never replace it because a response, process or file is missing. The UI preserves
an unresolved manual request across refresh and reports unknown outcomes explicitly.

Installation establishes the next occurrence rather than replaying all past jobs.
Missed occurrences coalesce into one current execution. Except for the
[Secretary health check](#secretary-health) and [scheduled reports](#scheduled-reports), three proven handler
failures stop automatic starts until an operator resumes or successfully runs the
job. A worker deadline preserves uncertainty rather than claiming termination.
Private stdout, stderr, configurations and immutable run receipts remain native.
Core displays only safe status, counts, dates and verification evidence.

The CLI accepts `status`, `tick`, `run`, `execute`, `reconcile`, `patch` and
`inventory`. `run` requires an exact UUID request ID. Browser edits accept only
`enabled` and a bounded daily/interval schedule, with the current revision.

Validation distinguishes synthetic concurrency/replay, API and browser checks from
native task cutover and actual off-host transfer acceptance. An archive hash receipt
is not a restore rehearsal.
