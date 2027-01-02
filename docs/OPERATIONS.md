# Operations

[Foundation](#local-foundation) · [Tests](#tests) · [Integrations](#optional-surface-integrations) · [Inference hosts](#inference-hosts) · [Model pins](#resident-model-pins) · [Embeddings](#switching-the-embedding-model) · [Backups](#backup-schedule) · [Profiler recovery](#profiler-restoration-and-unknown-recovery)

The conversation storage primitives retain a durable writer token
when a worker dies or a Mongo mutation has an unknown outcome. An erasure call
then reports `CONVERSATION_ERASURE_PENDING` or
`CONVERSATION_WRITE_RECOVERY_REQUIRED`; it has not completed. The erasure barrier
continues to reject new content writes. A successful erasure means the prior
writer settled and all of that owner's content was deleted with acknowledged
Mongo writes. Other owners remain independent.

Playground chat records accepted requests and response bytes before delivering
them. Its recovery disclosure lists refused, interrupted or unassociated
exchanges from Core in pages of 50, including older copies. Downloading a saved exchange never sends its
request again. `GET /api/history/receipts/:receiptId` and the corresponding
`DELETE` stay in the server-resolved Playground owner scope and use no-store
responses. Erasing a recovery copy leaves an already saved conversation intact;
erasing that conversation purges its associated copies and rejects late writes.
Household and external consumer routes keep their existing contracts.

`Conversation` keeps an atomic reference to immutable transcript pages and
complete payload chunks. Existing embedded histories remain readable and move
on their next content write; no bulk migration is required. Content and search
metadata have integrity checks. A missing page, chunk or search index projection
returns `CONVERSATION_TRANSCRIPT_UNAVAILABLE`, never a partial history or export.
A whitespace-delimited search token larger than the safe index row (8 MiB)
also refuses search explicitly; its full content remains readable and exportable.
Queries requiring an oversized field's bounded index projection refuse with
`CONVERSATION_QUERY_REQUIRES_FULL_CONTENT`. Partial message selections cannot
replace a full transcript. Query upserts, update pipelines and raw/unordered
bulk inserts have no transcript implementation and refuse explicitly.

There is no automatic fence takeover or recovery endpoint. Never clear a writer
token merely because it is old, or report erasure complete after an uncertain
database command. Recovery requires independent proof that the exact writer and
its database operations have settled, followed by a retry of the requested
erasure. Receipts and runtime evidence belong outside Git.

For the screen labels, inspection steps and evidence disclosures used by Pipeline,
Nerve Center and Profiler, see [operational screens](OPERATOR_UI.md).

For a first installation and local Ollama setup, follow [installation](INSTALLATION.md).

The optional [local image service](LOCAL_IMAGES.md) documents worker isolation,
external profiles, GPU restoration and explicit recovery.

## Local foundation

`agentx.ps1` (Windows) and `agentx` (Linux) manage the same Compose definition.
`doctor`, `up`, `health`, `status`, `logs`, `rebuild` and `down` operate on the
selected project (`agentx` by default). `AGENTX_PROJECT_NAME` selects another
instance; its containers, network and volumes are isolated. Default volume names
remain `agentx_canonical_*`. `down` preserves data. `reset` has a project-specific
destructive confirmation.

Container output goes to Docker's `json-file` driver (`agentx logs`, `docker compose
logs`), bounded at three 10 MB files per service. Core, Benchmark and RAG also write
`error.log` and `combined.log` to their `*_logs` volume (`/app/logs`), rotated at five
5 MB files each. Core request logs record the path without its query string.

Default application ports: Core 3180, Benchmark 3181, RAG 3182, bound to 127.0.0.1.
Benchmark and RAG pages live under a path prefix, `http://127.0.0.1:3181/benchmark/`
and `http://127.0.0.1:3182/rag/`, so that one gateway address can serve the three
services ([private LAN access](PARENTAL_ACCESS.md)); their APIs and `/health` answer
under the prefix and at the root of their own port.
MongoDB and Qdrant are internal. Browsers on a foreign site cannot read or mutate
AgentX APIs: Core, Benchmark, RAG and Data answer CORS only for the origins of
`CORE_PUBLIC_URL`, `BENCHMARK_PUBLIC_URL` and `RAG_PUBLIC_URL` (plus their loopback
variants), plus exact additional origins in `AGENTX_BROWSER_ORIGINS`. Use this
comma-separated setting for private gateway aliases such as a DNS recovery
entry; paths, credentials and wildcards are refused at startup. Requests other
than GET, HEAD and OPTIONS receive 403 when marked
`Sec-Fetch-Site: cross-site` or carrying an `Origin` outside that list, including
same-site origins on other ports or subdomains. Configured browser origins and
clients that send no browser headers (harnesses, curl, service calls) retain
their existing access. The checked-in `config/agentx.env` contains only
generic defaults. `AGENTX_ENV_FILE` selects an external instance env file, and
shell variables override its values. `AGENTX_COMPOSE_OVERRIDE` optionally selects
one external Compose override for private mounts or additional service settings.
Launchers read ports and container IDs from Compose, including optional Data;
they do not execute an env file as shell code. Keep actual operator configuration
and secrets outside the checkout; never copy production volumes into Git.

### Settings catalog and Configuration view

`AGENTX_EMBEDDING_HOST_CHAIN` optionally restricts the embedding proxy and native
runtime embedding clients (including OpenClaw's `/api/embed` bridge) to an
ordered JSON array of registered host IDs or allowlisted URLs, for example
`["primary","secondary","cpu-embed"]`. It replaces the default routed-host
plus fleet fallback for implicit embedding requests. An exhausted chain refuses
rather than loading an excluded host; malformed or unregistered entries refuse
before inference. Explicit allowlisted host overrides remain single-host requests.
Install the same embedding artifact on every candidate and preserve its vector
dimensions. Configure model residency and native admission separately; naming a
host in this chain does not reserve resources or authorize model installation.
Native runtime clients advance after a proven refusal before dispatch, an
unreachable host probe or a terminal model-missing reply. An uncertain dispatch,
timeout or failed completion remains with its native owner for reconciliation.

`shared/envCatalog.json` lists every setting an instance can give the services.
It has two kinds of entries:
- variables `docker-compose.yml` forwards from the instance env file (`forwarded: true`, with their compose default);
- variables the code reads but compose does not forward, which only an instance override can set.

Each entry has a category, a secret flag and a purpose. `node scripts/env-catalog.cjs`
compares the catalog with compose and the code, and the shared test suite fails on drift. When
you add or remove a variable, run `node scripts/env-catalog.cjs --write`, then describe
each new forwarded entry.

The [Nerve Center settings console](NERVE_SETTINGS.md) combines the filtered
environment inventory with owner-only diagnostics, native preferences,
Operations schedules, comparison, review and history. Core, Benchmark, RAG
and Data report the settings they recognize. Missing reports stay unknown.
Secret values and free-form process values remain hidden. Deployment changes
require a reviewed instance change and service recreation.

The same launcher is the deployment path: select a reviewed checkout and external
instance configuration, then run `./agentx up --build` (or `./agentx.ps1 up --build`).
It waits for container and published HTTP health. Builds receive the Git revision,
with a dirty suffix when appropriate, unless the operator supplies an explicit
build revision. This checkout has no automatic production pull/deploy scheduler.
Configure [private LAN access](PARENTAL_ACCESS.md) at the HTTPS gateway. The network
protects ordinary human interfaces. The settings console also verifies owner access.

### Playground configuration

In the Playground header, **Configuration AgentX → Conversation** opens the controls
for upcoming turns. **Outils et services** searches the current profile’s workspaces,
service consoles and installed runtime launchers. Compatible editors open inside
Playground. Native runtimes and dedicated workspaces open in another tab, so the
conversation and its draft stay available. **Outils de la conversation Famille**
edits the tools offered in future Family turns through the parental preferences.
**Autorisations des outils de Famille** opens the deployment’s read-only grant inventory.

### Conversation context and performance

**Contexte et performance** edits optional work without recreating Core. Each
interface has an independent persisted preference scope:

| Interface | Entry | Optional work |
| --- | --- | --- |
| Playground | Conversation header | Profile and model history; its existing precision controls hold RAG, web search, thinking and model parameters. |
| Nestor | Private conversation settings | Core history, selected notes, confirmed point, approved documents, family context, review advice, recap drafts and background review with its delay and optional deeper review. |
| Famille | Performance settings in Nestor's private parental space | Separate Core history and its token budget, notes, approved documents, routines, review advice and background review with its delay. |

**Allégé** disables the applicable optional switches; **Par défaut** removes
saved overrides. Both are drafts until **Enregistrer les réglages**. Concurrent
editors receive a conflict and can reload. Current instance environment values
supply initial defaults; stored overrides survive restarts. A disabled context
source stays stored, but is omitted from subsequent model context. A disabled
background feature stops scheduling new inference and invalidates obsolete
results. Access checks,
transcript integrity and deterministic crisis protections stay active. A recap
can still be written manually with its model-generated proposal disabled.
Native OpenClaw history, memory and tools are configured in OpenClaw; the panel
links to that interface and the Nerve Center's model/routing settings.

On Family turns using Core inference with history enabled, **Conversation
history budget** selects the newest whole exchanges from the current session
within an estimated token budget, including written replies and screen text.
The default is 4,096 tokens and the parental setting accepts 256 to 8,192.
The store reads at most 24 previous exchanges. When the selected pin has less
room, routing chooses a shorter suffix after reserving space for instructions,
tools, the current request and output. The spoken dialogue uses the same
selection when it fits its input budget and takes the full turn path for larger
history. The guardian also applies its own input limit to whole exchanges.

### Coding Team autonomous corrections

Pipeline's disabled-by-default correction loop uses explicitly reviewed tasks,
exact file scopes and an approved operator heavy-work campaign. See the
[authorization, budgets, pause/stop, qualification and rollback procedure](CODING_AUTONOMY.md).
Its root executor may coordinate a Core-owned code-step DAG across other
registered autonomous executors. Each child stays on its selected host and
harness, transfers only a verified immutable Git bundle, and consumes the
parent task's aggregate budget. The root remains active for heartbeats,
incremental adoption, final tests and the one publication. A terminal or
uncertain child is reconciled by its saved request identity; do not launch a
replacement or move its worktree between hosts.
Manual one-task launch remains available. Merge, installation and persistent
activation remain separate operator decisions.

### Personal Google Calendar

The existing private Core MCP bus exposes `personal_calendar` to explicitly
granted personal runtimes. Its bounded host helper reuses native gog Google
authorization; no account token enters Core. Install the helper from the same
reviewed product checkout (all Calendar helper modules together) and publish
the shared agentx skill. Conditional writes require Linux anonymous
memory descriptors and a current native gog token; they fail closed when
unavailable. Core's durable operation journal has no TTL; never clear uncertain
receipts to retry a mutation. Calendar scope, runtime grants and provider/device
acceptance are separate observations.
Connection settings, retry identities and repeating task behavior are described
in [personal calendar](PERSONAL_CALENDAR.md).

### Bounded maintenance actions

`./agentx action <name>` runs one action from a closed list on a running
instance, never a free shell. It reads the instance from `AGENTX_ENV_FILE`,
`AGENTX_PROJECT_NAME` and `AGENTX_COMPOSE_OVERRIDE` and refuses to guess them.
A mutating action needs `AGENTX_LEAD_FILE` (the instance's `LEAD.md`) and
`--actor <who>`, a stable session identifier. It prints a JSON receipt
(`agentx.maintenance-action/v1`) and saves it under `AGENTX_ACTION_RECEIPTS_DIR`
when configured. Exit codes are 0 for completion, 1 for failure, 2 for usage,
3 for an unknown outcome and 4 for refusal. For a preview, check
`result.available` even on exit 0.

| Action | Effect |
|---|---|
| `status` | Shows the checkout and served revisions, active coordination, lease holder and running deploys. |
| `lease --dry-run [--actor NAME] [--resources LIST]` | Inspects conflicts. Omit resources to see all holders. |
| `lease --actor NAME --claim NOTE [--resources LIST] [--estimate-minutes 5] [--queue-minutes 10]` | Claims all requested resources together and keeps them until release. Omitting resources requests the legacy global lease. |
| `lease --actor NAME --release NOTE [--lease-id UUID]` | Releases only the actor's current lease and preserves earlier notes. Scoped leases require the exact UUID. |
| `deploy --services core,benchmark[,...] --dry-run` | Previews conflicts for the product checkout and target services. |
| `deploy --actor NAME --services core,benchmark[,...] [--revision origin/main] [--wait-minutes 10] [--queue-minutes 0]` | Manages its own lease and checks the served revisions. See [Deployment checks](#deployment-checks). |
| `reload-openclaw --request-id <stable-id> [--wait-minutes 5]` | Takes LEAD, then uses the configured native OpenClaw suspension fence to pause new scheduling and drain existing work, preserving terminals. Renews one native suspension while waiting, resumes it and refuses at the deadline. Once idle, sends one predecessor-bound native restart with an indefinite drain, never systemctl or force. Readiness requires a new lock owner and HTTP healthz/readyz. Persisted intent prevents redispatch after any uncertain result. Requires `AGENTX_OPENCLAW_LOCK_FILE` (the installed native lock path), `AGENTX_ACTION_RECEIPTS_DIR`, and optionally `AGENTX_OPENCLAW_COMMAND` (default `openclaw`). Queue live work separately before use. Missing native support refuses; no fallback to plain restart. |
| `reload-openclaw-status --request-id <original-id> [--wait-minutes 0]` | Reads the original reload receipt and observes readiness without an actor, LEAD, native RPC, dispatch or receipt write. Waits from 0 to 15 minutes for a different native lock owner on the same port, both HTTP healthz/readyz checks and a stable lock recheck. Requires the original accepted/emitted restart ACK. Returns the maintenance receipt with `result.operationOutcome`, `result.reason` and separate `result.observedReadiness` (`runtimeReady`, and `targetAfter` when ready). An accepted request stays unknown (exit 3): v1 has no native completion receipt binding the successor to its request. An original completed receipt is historical completion, independently of current readiness. Lost ACKs and missing or mismatched receipts stay unknown. Repeated reads preserve all original receipts and the lease release. |
| `recover-quarantine --host <ollama url>` | For an UNKNOWN inference on a local Ollama: refuses while an inference or a workload is active there, restarts the unit named for that host in `AGENTX_ACTION_OLLAMA_UNITS` (`{"<url>": {"unit": "...", "scope": "system"\|"user"}}`, `sudo -n` for system units), checks a new process answers, then attests each UNKNOWN admission with `recover-runtime-restart`. Workloads keep the profiler procedure below. |
| `reconcile-quarantine --host <ollama url>` | Reconciles an already-restarted, explicitly configured Windows Ollama endpoint. Uses strict SSH host-key verification, a fresh native OS boot and same-listener observations bracketing the live version read. Only Core pin warm/restore admissions older than the boot qualify. Cannot restart a service, change a pin, recover a workload or retry a job. |
| `recalibrate-judges [--host <url> --model <name>]` | Runs Benchmark's quick judge calibration (the default judge when no target is given) and returns its report. |
| `benchmark-batch-prepare --host <ollama url> --model <name> --categories coding,agent [--levels 1,2,3,4,5] [--repeats 1-5] [--judge-host <url> --judge-model <name>] [--name <run name>] [--tag <tag>]` | Starts nothing and takes no lease. Checks the request against Benchmark as it is now and records a plan: see "Benchmark batches from an action" below. |
| `benchmark-batch-start --plan <reference>` | Starts exactly the prepared plan, once, under the lease, and returns Benchmark's batch id. The lease is released when Benchmark has answered, not when the batch ends. |
| `benchmark-batch-status --id <batch id>` | Read-only, no actor, no lease, no receipt file: Benchmark's own record of a batch (state, tests planned, completed and failed, judging counters, mean score per category once judged). |

An instance can install a small wrapper that exports these variables, so an
operator session or agent calls a single command.

For Windows observations, set `AGENTX_ACTION_WINDOWS_OLLAMA_OBSERVERS` to
a map of exact HTTP IPv4 endpoints (with a port) to pinned-key SSH aliases,
for example `{"http://192.0.2.12:11434":{"ssh":"workstation"}}`.
Use only the configured address of a directly bound native Ollama listener.
Run under the instance operator account, not in the web server. The approved
operator scheduler can run the action periodically for those same endpoints;
a check that does not acquire the lease writes no action receipt. An
unavailable host, a missing or ambiguous listener, an old boot, or active
work on an overlapping resource leaves the hold intact. A service restart
on the same boot, a network reconnect, a progressing long job, idle GPU,
and a responsive API alone do not qualify. Core's normal pin reconciler may
restore the configured pin after release; the action never replays the
original request. Nerve Center shows a held endpoint separately from its
reachability and links to its alerts. Other admissions still use the
existing operator or native executor recovery paths.
Coordination GETs may retry one dropped transport within their original
ten-second probe budget. They require a complete successful Core snapshot;
an unavailable or incomplete response never establishes idle state. This read
retry does not repeat a maintenance mutation.
An accepted reload can outlast its initial three-minute readiness observation
while native graceful shutdown and cold startup continue. Read its original
identity with `reload-openclaw-status`; the observation deadline never cancels
the native operation or authorizes another restart. The native lock may be absent
during handoff. Observation waits use a monotonic clock; a final pair of bounded
two-second HTTP probes can extend the wait by up to two seconds. No model
call is involved. A healthy gateway alone does not recover a lost restart ACK.
The OpenClaw plugin `integrations/openclaw/agentx-maintenance` exposes status,
deployment, quarantine recovery, judge calibration and Benchmark batches to
configured operator agents as one tool, `agentx_maintenance_action`: no shell,
validated arguments, a closed subset of actions per agent, and the actor is
always `openclaw:<agent>`. A batch start passes the runtime's approval hook.
See its README for the configuration and for what local tests do not prove.

#### Maintenance leases

Declare every resource the operation changes or depends on, including
checkouts, services and profiles. Use the global lease if scope is uncertain.
Resource names are exact. The accepted names have no aliases.

| Scope | Accepted names |
|---|---|
| Repository | `checkout:product`, `checkout:instance`, or `checkout` for both |
| Service | `service:core`, `service:benchmark` (includes the runner), `service:rag`, `service:data`, or `service` for all services |
| Hermes | `hermes:<profile-id>` (1–63 lowercase letters, digits or hyphens, no leading hyphen) or `hermes` for all profiles |
| Other | `telegram`, `networkx`, `gmail`, `operations`, `skills` |

A family conflicts with every member. Independent scopes can run concurrently.
One actor can hold only one lease. For example, preview a profile and its
Telegram connection before claiming them together.

```sh
./agentx action lease --dry-run --actor session-17 --resources hermes:alpha,telegram
./agentx action deploy --services core --dry-run
```

A valid preview exits 0, acquires nothing and writes no receipt.
`result.available` is a boolean. Each entry in `result.blockers` identifies
the holder (`actor`), `purpose`, held `resources`, overlapping `conflicts`
and the estimated end (`estimatedEnd`) when known. `result.unblocked` lists
resources without a conflict. Claim that subset separately only if the
work is genuinely independent. A preview grants no permission or reservation.

```sh
./agentx action lease --actor session-17 --claim "Update profile connection" --resources hermes:alpha,telegram --estimate-minutes 5 --queue-minutes 10
# After the work, use the UUID from result.leaseId of the successful claim.
./agentx action lease --actor session-17 --release "Connection verified" --lease-id "$LEASE_ID"
```

Verify `result.resources` against the intended scope. Estimates apply only to
named resources and never expire a lease or permit takeover. A claim or deploy refuses a
conflict immediately by default. Use `--queue-minutes` for a bounded wait in
one process with one final receipt. Avoid external polling loops. After
SIGINT or a lost reply, check `lease --dry-run --actor NAME` for your own
lease ID and inspect any original receipt before retrying or releasing.

Writers serialize updates through `LEAD.md.writer-lock` and replace `LEAD.md`
atomically. Its `held_by` stays occupied while any lease is active so older
clients still see a busy instance. A leftover writer lock blocks changes.
Verify the writer and its filesystem operation have stopped before recovery.

Benchmark starts and judge recalibration claim `service:core,service:benchmark`.
Judge control also claims `checkout:product`. A new queued batch acquires
its scope before Core records dispatch. A conflict leaves the reservation
untouched. Preparation and reconciliation of an existing launch do not
start another batch. If cleanup reports `leaseReleaseError`, preserve the
original outcome and native ID, verify the owner and use the matching lease
ID to release after work stops. Other unclassified mutations remain global.

#### Deployment checks

A deploy claims `checkout:product` and the target services automatically.
Deploys still serialize on the shared checkout. Runtime admission, native
leases and idle checks remain in force. The preview checks only maintenance
leases and competing deployments.

- Before taking a lease, a queued deploy can finish with `alreadyServed: true`
  when the checkout contains the requested revision and every target is
  current. A target must report the revision, a descendant or an equivalent
  build, and its container must be newer than the instance environment and
  override files. Build equivalence compares copied inputs, the Dockerfile,
  Compose file and `.dockerignore`. The runner reports no revision.
- Otherwise the action requires a clean tree, a revision on `origin/main` and
  a fast-forward. It fetches again and advances to the latest fetched main.
  If every image is still current, it returns `alreadyServed: true`.
- The action builds before recreating with `./agentx up --no-deps`. The separate
  `--wait-minutes` budget covers idle checks and runtime lease retries every
  10 seconds. A timeout returns exit 4 with the checkout advanced and images
  built. Other launcher failures stop immediately. The action checks service
  health every two seconds for up to 60 seconds and reports the last reading
  on failure.

#### Cancel a legacy standalone calibration without restarting

`agentx action judge-calibration-control --actor <owner> --operation cancel|settle
--file <private prepared-cancellation.json>` applies the same strict cancellation
as the API, from a disposable Core command container. It builds reviewed `main`
source under the existing operator lease and never recreates a running service.
The manifest uses `agentx.prepared-judge-cancellation/v1`, with the exact admission,
workload, stable request UUID and reason in `scope` and `http.body`, and
`execution.noRestart: true`. Keep this instance manifest and receipts outside Git.

The operator recognizes both legacy UUID calibrations and the queue-bound
request IDs of accuracy series slices. Use the exact slice workload from
its native receipt, never the series ID. The admission ID and the stable
cancellation request ID must both be UUIDs. Cancellation does not advance
the series cursor, publish a qualification or schedule a replacement.

Use `cancel` when the installed Core predates the cancellation API or
cannot recognize an accuracy series slice. After recording
the stop, Core's existing `MUTATING → UNKNOWN` transition fences the original
heartbeat and hands authority to native recovery. A cancellation acknowledgement
is not completion. Repeating the same request observes that original handoff.

`settle` cannot create a cancellation. It keeps a live owner or an unsupported
unknown outcome fenced. An expired, explicitly cancelled standalone judge may
use the existing closed-connection recovery proof: the exact parent/child
generation, the full settle window, two stable runtime-residency reads and an
atomic guard against other work on that host. Only that child's quarantine is
released; Benchmark retains its parent journal, restoration and release duties.
No runtime restart, model invocation, pin change or manual quarantine clearing is
performed. Wait for native parent release before a normal deployment.

#### Benchmark batches from an action

The three batch actions cover one model on one registered local Ollama host:
prepare, start, read. Stopping or resuming a batch stays an operator route
(`POST /api/benchmark/batch/:id/stop`). They need `AGENTX_ACTION_RECEIPTS_DIR`:
each plan is one file under its `benchmark-batch/` directory.

- **Closed request.** Categories come from `shared/benchmarkCategories.js`,
  levels are 1 to 5 (all by default), repeats 1 to 5 (1 by default). The name is
  at most 60 characters and the tag 40. Any other option is a usage error:
  there is no request body, prompt text, judge prompt, `paid_approval`, harness
  target or `multi_judge`, and a model under Ollama's `cloud` tag is refused as
  candidate and as judge. `shared/benchmarkBatchPlan.cjs` holds this contract
  for the action and for the plugin.
- **Prepare.** The host, and the judge host when one is named, must be among
  the hosts of `GET /api/benchmark/judge/readiness`. Without a named judge the
  plan pins that route's `preferred_target`; with none ready it refuses. Fixed
  reads of each registered host's `/api/tags` verify installed model identities
  and reject `remote_host`/`remote_model` aliases before any preflight probe. The
  categories are resolved to `prompt_ids` from `GET /api/benchmark/prompts`; a
  category with no prompt at the chosen levels, or more than 100 prompts,
  refuses. `POST /api/benchmark/preflight` then gives Benchmark's verdict on the
  installed model, the judge and the prompts. Its warnings also name the
  pinned models the batch affects: an execution host's are unloaded and
  restored after it; a separate judge host's keep serving, since the batch
  holds that host as shared and takes no claim on it. A candidate pinned at a
  context wider than its profile verifies is refused by preflight with the
  launch's own message (`Context <n> is not verified ...`). The action then
  reads `GET /api/benchmark/coverage/execution-config` and prepares the batch
  with the coverage job's settings for that pair: the verified context
  (`force_num_ctx`), no thinking, the answer budget and the per-test timeout
  the job would use. The plan says so in `context` (`pinned`, `verified`) and
  in its first warning. A pair outside the coverage scope, or without a
  verified context, keeps the refusal. The receipt carries the plan
  reference, the exact launch body, the projection (prompts, repeats, tests,
  prompts per category) and the `start` object that names the plan.
- **Plan identity.** A reference is `bp-<id>-<digest>`; the digest covers the
  id and every request value, including the pinned judge. A start may restate
  the values (the plugin always does): values that do not reproduce the digest
  are a usage error, as is a plan file that no longer matches its reference.
- **Start.** Under the lease, the action reads the same three routes again. A
  launch body that differs from the prepared one refuses with `PLAN_STALE`. It
  then marks the plan dispatched and sends one `POST /api/benchmark/batch`.
  Benchmark's own launch rules decide. A success returns `batchId` and
  `totalTests`. A 409 or 423 is a refusal with `verdict: conflict`; a 400, 422
  or 503 error is a refusal with `verdict: not-admitted`. The exact pre-insert
  errors `WORKLOAD_ADMISSION_REJECTED`, `WORKLOAD_ADMISSION_CONFLICT` and
  `WORKLOAD_RECOVERY_ARM_REJECTED` are also refusals, even when returned as 500.
  Core's own refusal to admit the workload (another workload or a maintenance
  lease holds a host) is a 409 with `WORKLOAD_ADMISSION_REJECTED`.
  These verdicts carry Benchmark's
  answer. The plan can be started again only when Benchmark also lists no batch
  for it (`planStartable: true`).
- **Unknown.** A lost connection, a timeout or any other answer, including a
  500 not identified as a pre-insert refusal, leaves the launch unknown (exit 3).
  A dispatched plan is never posted again. The launched
  batch carries the tag `agentx-plan-<id>`, so the same start run again looks it
  up with `GET /api/benchmark/batches?tag=`: one batch found completes with
  `recovered: true` and its id; none found stays unknown. An unknown plan is
  held until reconciled. Do not prepare a replacement launch to work around an
  unknown outcome: admission alone cannot prevent a duplicate after the first
  batch finishes. If an error response accompanies a stored batch, its ID and
  original error remain explicit and execution stays unknown even on replay;
  a running row does not prove admission hand-off succeeded. A plan already
  confirmed launched replays its batch id without a request.
- **What tests prove.** The action tests run against a loopback stand-in for
  these routes. They do not run Benchmark, Ollama or a judge.

### Benchmark batch launch contract

A batch freezes the selected prompt IDs, order and execution/scoring inputs
at launch. Resume verifies this plan before taking admission and derives
settled cells from saved results, even if a crash left the progress counter or
checkpoint behind. It queues pending judging again for saved answers.

`POST /api/benchmark/batch` (route `benchmark/routes/benchmark/coreBatchLaunch.js`)
starts a batch. The Benchmark page and the batch action both use it.

| Field | Rule |
|---|---|
| `targets`, or `host` + `models` | Required. `targets` are provider-neutral Benchmark targets; `host` and `models` name Ollama models on one host. At most 50 targets. A local host must be a configured host that answers its inventory with every model installed (422 otherwise). |
| `levels` | Required array, at most 5 values from 1 to 5. With `prompt_ids`, the stored levels are those of the selected prompts. |
| `prompt_ids` | Optional, at most 100 prompt ids. This is how categories are chosen: the route has no category field. Unknown ids give 422. Without it, every prompt of the levels runs, sampled by `depth_config` when given. |
| `judge_config` | Optional. `host` and `model` go together and name a configured host with that model installed; without them Benchmark takes the selected ready judge. No ready judge gives 503 `JUDGE_NOT_READY`. Tuning fields: `temperature`, `num_predict` (safe integer, at least 100), `num_ctx`, `max_retries`, `timeout` (integer milliseconds, 5,000–2,147,483,647), `voting_count`; values above 4,096 tokens or 120 s are kept and listed in `data.warnings`. `think` is false unless the operator sets `true`: the judge then reasons before each verdict, the launch warns that reasoning shares `num_predict` with the verdict, and the results form their own quality cohort. A `target` of kind `harness` selects an isolated-model harness judge. |
| `execution_config` | Optional. `repeats` (1 to 5), timeouts, `think` and `response_mode` within the route's bounds. |
| `multi_judge` | Optional rule (`off`, `l4l5`, `low_confidence`, `always`) or object. Absent means off. |
| `run_name`, `description`, `tags` | Optional: 200 and 2000 characters, 20 tags of 50 characters. `GET /api/benchmark/batches?tag=` filters on one tag. |
| `execution_mode`, `depth_config`, `paid_approval` | Optional: `latency` (default) or `throughput`; prompt sampling; the approval a paid target needs. |

The route answers in this order: 400 for a malformed body, 422 for a target that
cannot be a candidate, 503 when no judge is ready, 422 for an unusable execution
host, 409 when a batch is already active (`active_batch`) or when the host is
profiling (`EXECUTION_HOST_PROFILING`), 422 when the judge model or the
preflight fails (`issues`, `preflight`). Creating the batch then takes Core's
workload admission; an error from that step carries its own status when it has
one and 500 otherwise, so a 500 does not say whether a batch exists. A success
returns `batch_id`, `total_tests`, the execution `plan` and the `preflight`
report. One batch is active at a time. The route has no request identity: a
caller that loses the answer must not post again, and finds its batch through
a tag it set.

### Replacing the source checkout

Use a separate clean checkout when replacing an instance's source checkout.
Select the same external env/override and project name, and rebuild through the
launcher. Coordinate the deployment with the instance owner and preserve
verified backups. Docker volumes and external configuration remain
instance-owned; replacing source does not copy or reset application data.
Keep private sound packs in the external read-only mount described in
[installation](INSTALLATION.md#private-sound-packs). Validate active delivery
references in instance configuration before resuming an automated worker.
When the source Git lineage differs, keep the checkouts separate rather than
merging their histories.

### Updating a running instance

Deployment is manual and triggered by the operator after a merge to `main`. The
source repository is public, so the host fetches it over HTTPS and holds no
GitHub credential. On the host, in the instance checkout (`origin` set to
`https://github.com/WindriderQc/AgentX.git`), with the tree clean and no build
running:

```bash
git fetch origin
git merge --ff-only origin/main
AGENTX_ENV_FILE=<instance.env> AGENTX_PROJECT_NAME=<project> \
AGENTX_COMPOSE_OVERRIDE=<instance.compose.json> ./agentx up --build --no-deps core
```

Rebuild only the services whose code changed (`core`, `benchmark` with
`benchmark-runner`, `rag`, `data`); `--no-deps` leaves the other containers
running. Always pass the instance's project name: without it the launcher uses
the default `agentx` project. When `up` or `rebuild` would recreate Core or
Benchmark on a running instance, Core decides from what that recreate would
cut, and the launcher prints its verdict:

- Core alone takes Core's `core-recreate` maintenance lease. A running Profiler
  workload does not block it: its writer is in Benchmark, it reaches Ollama
  directly, Core keeps its admission through the restart and Benchmark keeps
  heartbeating once Core answers again (it waits while Core is down, within the
  admission Core last confirmed). While the lease is held the profile keeps
  its own inference through Core, which drains admitted requests before it
  exits. Core inference, batches and judges (which go
  through Core inference), a workload in recovery or about to expire, and another
  maintenance lease block it.
  A photo-processing batch also holds a durable Core writer through projection,
  indexing, every image and export. The Bash launcher drains that full active
  batch while its monitor admits no new one. Completion and settled indexing
  release the writer; the maintenance lease protects the subsequent recreate.
  A timeout refuses the recreate and lets processing continue. Unknown writer
  outcomes retain their fence. See [photo draining and first installation](PHOTO_PROCESSING.md#draining-before-core-maintenance).
- Benchmark alone (`benchmark`, `benchmark-runner`) owns every workload writer:
  it takes no lease (conversations go from Core to Ollama) and waits until Core
  reports no workload.
- Both, or every service when none is named, take the global `runtime-deploy`
  lease, refused while any workload or inference is active.

For both `core-recreate` and `runtime-deploy`, Core checks the voice
surface's quiet signal just before attempting a new lease. The same
`conversation` blocker appears in the deployment verdict. With the voice
surface enabled, wait a full minute from startup or the end of the last
transcription, family turn or synthesis request. An open stream keeps
the gate closed. The check covers pauses between turns even when no
inference is running. The signal is local to the Core process and cannot
see speech before the first request reaches Core. A new turn that starts
after the check may still encounter maintenance. Keep scheduled interactive
tests outside deployment windows.

For other instance activity such as a scheduled job between tool calls,
the Bash launcher accepts `AGENTX_RUNTIME_DEPLOY_GUARD` in its environment.
Set it to an absolute path to a trusted executable. Before each lease
attempt, including retries after a build or drain, the launcher passes
the lease scope and published Core base URL as separate arguments.
Use a read-only check. Exit zero to allow the normal Core lease request.
A refusal, invalid executable, missing `timeout` command or timeout
(15 seconds, then up to two seconds for termination) blocks the attempt.
Guard output is discarded. Leave the variable unset to omit the check.
The guard applies to `agentx action deploy` through the Bash launcher.
First startup without Core, a Benchmark-only verdict, operator recovery
with `--force-runtime` and the PowerShell launcher do not invoke this hook.

Restarting or upgrading one Ollama machine takes a host lease instead:
`POST /api/nerve-center/maintenance-leases` with
`{ "scope": "host", "hosts": ["http://<host>:11434"], "requestId": "…" }`.
Core grants it when no workload or inference runs on those endpoints or on
another endpoint of the same machine (`AGENTX_RUNTIME_RESOURCES_JSON`), and
while it is held refuses new inference only there; other hosts keep serving.
New workloads and other maintenance leases still wait for it. Release it with
the usual `DELETE …/maintenance-leases/:leaseId`; the pin reconciler then warms
the host's pins back.

`POST /api/models/ollama/start` and `POST /api/models/ollama/stop` take this
same host lease for the validated target, through Ollama's terminal load or
unload receipt: they change only what that host's device holds in memory.
Existing workloads on independent resources can continue, and a load or an
unload that does not verify leaves `UNKNOWN` only that host and its device.
A pull or a delete changes the host's model store, which an endpoint on
another device may read (a CPU instance pointed at the GPU instance's
`OLLAMA_MODELS`). When `AGENTX_OLLAMA_MODEL_STORES_JSON` names the target's
store, the operation takes one host lease over every endpoint of that store:
it needs them and their devices idle, refuses new inference only there, and an
outcome that does not verify leaves `UNKNOWN` only them. On an endpoint no
declared store names, pull and delete still take global maintenance, since
nothing says who else reads that store. For an unload, only a 409 with
`code: RUNTIME_MUTATION_LEASE_DENIED` proves that Core refused it before
dispatch. If a response is lost or the terminal receipt is invalid, reconcile
the original operation before retrying.

Every route that changes one host under `…/host-preferences/:hostUrl` takes
the same host lease: `PUT` on the host itself, `POST …/swap`, `POST …/reload`,
`POST …/restore` and the pin routes (`POST`, `PUT`, `PATCH` and `DELETE …/pin`,
`POST …/pin/context`). They need only their own host idle, and other hosts
keep serving while the lease is held. The lease is released when the request
is refused before its first write (`HOST_MODEL_SWAP_IN_PROGRESS` for a swap, a
`HOST_PIN_*` refusal for a pin route, `HOST_PIN_INVALID` or
`HOST_PIN_CAPACITY` for an update), when a pin that failed to load was rolled
back to verified pins, and when a reload or a restore returns its per-model
result, failed or not. Any other failure (a lost write, an expired Ollama
request, a swap or a rollback that did not verify) leaves the lease `UNKNOWN`:
inference is then refused on that host and its device only, while new
workloads and other maintenance leases wait everywhere until
`POST …/maintenance-leases/:leaseId/recover`
reconciles it. The watchdog and the principal-model selection still take global
maintenance.

Changing task routes (`PUT /api/router/config`,
`PUT /api/router/config/tasks/:taskType` and
`PUT /api/nerve-center/inference/routing-config/:taskType`) takes global
maintenance. Every change in the request is validated before the first write.
An unknown task or host, an invalid target or the rebuild-only embeddings task
refuses the whole request, writes nothing and releases the lease. A failure
once a write has started leaves the lease `UNKNOWN`.

A refusal stops with exit code 4 without touching a container and names each
blocker (kind, id, hosts, owner, start, reason) with its clean cancel route:
the Profiler panel or `POST /api/profiler/pipeline/profile/:profileId/cancel`,
`POST /api/profiler/pipeline/profile-host/:queueId/cancel`,
`POST /api/profiler/hosts/test/run-fleet/:queueId/cancel` or
`POST /api/benchmark/batch/:id/stop` on Benchmark. Core serves the same verdict
at `/api/nerve-center/runtime-coordination/deploy-blockers?service=core|benchmark|all`.

#### Cancelling a standalone judge calibration

Core exposes `GET /api/nerve-center/judge-calibrations` and
`GET /api/nerve-center/judge-calibrations/:admissionId`. The owner MCP tool
`judge_calibration` offers the same `list`, `show` and `cancel` operations;
it is absent from general, memory and family tool buses. These reads start
no model and report native ownership separately from release.

After the owner requests a stop, send
`POST /api/nerve-center/judge-calibrations/:admissionId/cancel` with
`{ "workloadId": "<exact ID from the read>", "requestId": "<stable UUID>",
"reason": "<owner intent, at most 300 characters>" }`.
Only Benchmark-owned standalone quick, accuracy and matrix calibrations are
eligible. Batch and Profiler controls retain their existing owners.

HTTP 202 means **cancellation requested**, never that the model stopped or
resources were released. Core durably fences new inference for that exact
admission and refuses its next workload heartbeat. Benchmark aborts its
writer and hands uncertain work to native recovery. Other admissions and
hosts retain their existing controls. The stop request survives Core
restarts and is retained in the native release receipt; after a lost reply,
read the original admission or retry the same UUID and arguments. Reusing
that UUID for another calibration or changing the reason refuses.

Poll `show` for native release and inspect the linked queue's own result and
release receipt separately. Expiry, an empty model inventory and an accepted
stop do not prove terminality. Child inference quarantines remain intact;
only native verification/restoration can release them. Cancellation neither
restarts a service nor authorizes a deployment, model load or queue closure.
An older installation without this route needs the reviewed code installed
through its normal deployment gate; do not clear coordination or hot-patch a
running process to make the route available.

When the only blockers are background inference (`inference-automated`, or
Core's own `watchdog-probe`), the launcher does not refuse at once. It posts a
drain request (`POST /api/nerve-center/runtime-coordination/drain`), which
`/runtime-coordination/active` reports as `drain`, and retries the lease for up
to `AGENTX_RUNTIME_LEASE_DRAIN_SECONDS` (120 by default, 0 disables the wait).
A resumable job that reads coordination before each unit, such as the Secretary
mail catch-up, pauses on it, so the launcher waits for at most the unit in
flight. The request is advisory, lives in the Core process and is withdrawn
when the wait ends. Interactive, benchmark and maintenance blockers refuse
immediately, as before.
The bounded action wrapper delegates a Core-only recreate to this launcher
gate, so back-to-back background calls cannot prevent the drain request from
being sent. Other or mixed service selections retain the full idle wait.

Images are built first (`up --build` included), so the lease, which keeps new
work out, covers only the recreate: it is heartbeated and released once health
is green. Recreating mid-batch would otherwise cut the workload and quarantine
its host for the rest of its admission. `--force-runtime` (or
`AGENTX_FORCE_RUNTIME=1`) skips the lease for an operator recovery only; with
Core not running, no lease is needed. A Core container that exists but does
not answer its health check makes the launcher stop (exit code 4), since
another recreate may be in progress. Recreate
Core or Benchmark on a running instance only through the launcher
(`./agentx rebuild --no-deps core` or `./agentx up --build --no-deps core`): a
direct `docker compose up` bypasses the lease. Still coordinate with other
operators of the instance. A new setting (for example
`HOUSEHOLD_BRAIN_ENABLED`) is added to the external env file by hand; code
deployment never changes instance configuration. The service `/health`
responses report the deployed `revision`.

Services rebuilt at different revisions of one product version read as mixed
builds on the home page, the Playground cockpit and the Nerve Center
Services / Build widget, which lists the revisions. That state is expected
after a partial deployment and raises no operational finding. Different product
versions or profiles, or a service that reports no identity, are a deployment
mismatch: service health is degraded and the finding names the cause.

### Code runner

Benchmark scores a coding prompt that carries `reference_tests` by running the
candidate's program instead of asking a judge to read it. The Compose project
includes `benchmark-runner` for that: a sidecar with no network, a read-only
image, a tmpfs scratch, one CPU, 512 MB, 128 processes, and jobs run as
`nobody`. It only sees the `benchmark_jobs` volume, where Benchmark writes a
job (interpreter, budgets, files) and reads the answer back (exit code, capped
output). The interpreters it can start are exactly `python3` and `node`.

`BENCHMARK_CODE_RUNNER` selects the mode on the Benchmark service: `volume`
(the Compose default) hands jobs to the sidecar; `local` runs the same executor
inside the Benchmark process and is refused when `NODE_ENV` is production;
`off` answers every job as unavailable. Without a runner, a coding response
with reference tests is not scored: the row asks for review instead of
carrying a penalty. Infrastructure is never recorded as a candidate failure.

After the first build of the sidecar on a host, check its isolation before
trusting executed scores: the `code runner started` line of
`docker compose logs benchmark-runner` must show `"root":true` (so jobs drop to
`run_as_uid`) and `"prlimit":true` (so per-job limits apply), and
`GET /api/benchmark/judge/readiness?refresh=1` must report `execution_scored`
as available. If either flag is false, jobs still run inside the container
limits but without the per-job uid drop or rlimits.

`npm run test:drivers --prefix benchmark` runs the tests that execute generated
drivers and the daemon with the local interpreters; CI runs it through
Benchmark's `test:surfaces`, and it takes a few seconds. The regular suite skips
them unless `BENCHMARK_DRIVER_SMOKE=1` is set.

## Tests

Run `npm run setup`, then `npm run test:prepare` and `npm test` at the root.
Core and Benchmark record completed launcher evidence under `test-results/`;
only a final zero exit code is a pass. RAG uses its existing Jest command.
Do not add forceExit to hide open resources or use application MongoDB for tests.
The disposable MongoDB binary is prepared locally. Tests do not prove inference
against real Ollama, Qdrant ingestion, browser rendering or device audio.

`npm run test:surfaces --prefix core` covers Household, Data toolbox, DiskX,
GraphysX and runtime bridges, then the root integration and shared tests.
Core's regular suite also covers HTTP/Mongo integration. The Compose smoke
checks the built application. Read the assertions and job selection before
attributing a result to a specific surface.

`.github/workflows/ci.yml` runs on selected pull request events targeting
`main`, on every push to `main` and on manual dispatch. Drafts generally skip
jobs except for branches starting with `agentx/coding-task-`. File selection
in `scripts/ci-scope.cjs` excludes ordinary documentation. Bundled
`skills/agentx/` references and Obsidian vault templates trigger service
checks even for Markdown changes.
Core and Data changes run `node --test test/prepared-weather-journey.test.cjs`.
Public jobs use `ubuntu-latest`. Private repositories may select `AGENTX_CI_RUNNER`.

A pull request runs only the scopes its files select. A merge to `main` runs
every scope on the merged revision, which is what tests two merges together.
One run of `main` is active at a time and it always finishes; while it runs,
only the newest merge waits behind it, so a burst of merges gets a result
about once per run duration and the last merge is always tested.
`gh workflow run agentx-ci --ref <branch>` requests the same full run by
hand: check the revision, job results and skipped steps.

`scripts/test-file-coverage.test.cjs` (in `npm run test:shared`) fails when a
tracked test file is run by no CI launcher. Wire a new test file into a
launcher, or record in `NOT_RUN_IN_CI` (`scripts/test-file-coverage.cjs`) why
CI cannot run it. `node scripts/test-file-coverage.cjs` lists such files.

## Optional surface integrations

Data is available through Compose profile `data`. Set `COMPOSE_PROFILES=data`
and `AGENTX_PROFILE=full`, then use the existing `up` command. Startup waits for
Data's Mongo-backed health endpoint too. The Core portal links to `/data-toolbox`;
the UI exposes read routes plus nine kinds of write: a network device's record, a
network scan request, an MQTT message published by hand, a storage scan
request, the Janitor's duplicate-review decisions, and the generation and the
deletion of a report, an IoT device's owner metadata, and an explicit GPIO or
reboot command. **Système → Appareils IoT** opens `/data-toolbox#iot`; it
reads cards and live/history curves without publishing commands automatically.
Native collectors require explicit external
targets/roots. Background jobs are disabled unless
`DATA_BACKGROUND_JOBS_ENABLED=true`. The optional Obsidian inventory requires
an external `OBSIDIAN_VAULT_POLICY_PATH` and read-only mount. The historical
instance policy is intentionally not shipped. See [Data](../data/README.md).

Data treats each registered network collector as expected until explicitly
archived. Stop and disable its native service first. After five minutes
without a heartbeat, run `node scripts/retire-network-scanner.js <id>`
inside Data with its configured, named database. The command is idempotent.
It only sets `network_scanners.retiredAt`. It never deletes devices, earlier
reports, history or watch records. Keep a backup and verify the registry
before and after. To undo, unset only that field for the exact id and
retirement timestamp in the private database before restarting the agent.
Archived ids cannot poll for work or submit results (HTTP 410).

`GET /api/v1/network/agents` returns the registry and coverage. Covered
means a heartbeat within 90 seconds and a successful observation within
Data's online window. Zero expected collectors means unconfigured. The
same Core watch raises a local `network-collector-unavailable` incident
per expected id after five minutes without a heartbeat or one online
window without a successful scan. The next verified healthy reading or
explicit retirement resolves it. Registry errors do not imply recovery.

Set `NETWORK_DEVICE_WATCH_MS` (for example `300000`) to let Core check the
network inventory and raise the `network-new-device` alert once per unknown
device. With current Data, the watch waits for two consistent observations
from one collector or fresh corroboration from two collectors. Unconfirmed,
conflicting and stale observations stay pending. A failed evaluation releases
its claim. An interrupted worker's claim expires after five minutes. IP
moves, reassignments, departures, returns and identity conflicts are activity
events, with no new notification channel. See [network history and rollout](../data/README.md#network-identity-coverage-and-history).
The first check accepts the current inventory as the baseline. Name a
device or mark it known in the Data Toolbox to acknowledge it. The rule
targets `telegram`, so the operations relay delivers it when configured. The
alert carries a guess of what the device is and a suggested name, asked from
the `ops_watch` task's model with the vendor, hostname and address; it is a
hint, never applied by itself, and a missing answer never delays the alert
beyond three minutes.

A task route without a stored route follows its host's pin when its
deployment default (`AGENTX_*_MODEL`) names a model pinned on no host: it
uses the host's first pinned chat model, or its first pinned embedding model
for an embedding default. A default pinned on another host still follows its
model there, and stored routes and explicit callers keep priority. The router
config marks such a task `followsHostPin`; the principal switch moves it
without storing a route. So a new route never needs a hand-written model name,
and an instance does not need to repeat its pin in compose defaults.
`AGENTX_ROUTE_DEFAULTS_FOLLOW_HOST_PIN=false` restores the plain defaults.

Core compares the routes, the runtime export and the installed OpenClaw
config with the host pins every 15 minutes (`PIN_DRIFT_CHECK_MS`, `0`
disables) and raises the `pin-drift` alert when one names a model or context
the pin does not own. `GET /api/nerve-center/agent-runtime-config/drift` shows
the last result (`?refresh=true` checks now). The installed OpenClaw config is
read through the inventory SSH target, projected on the host to provider
endpoints, model ids and agent model references. The export names the pinned
principal `agentx-primary`, as the installed config does.

With [OpenClaw retired](../core/integrations/runtime-bridges/README.md)
(`AGENTX_OPENCLAW_RETIRED=true`), the periodic comparison still checks
the routes and export lanes. The result reports `openclaw.status=retired`
and skips the installed config and inventory SSH. Missing installation
evidence on an instance still using OpenClaw continues to report `partial`.

Switch the operations watch on in the Nerve Center, section "Operations
watch", which also shows the latest report, checks on demand and sets the
interval and the report language. Core stores these settings; `OPS_WATCH_MS`
and `OPS_WATCH_LANGUAGE` apply only until they are saved there. Core takes what its rules already flag (the ecosystem snapshot's operational
issues and the active alerts) and asks the `ops_watch` task's model for one
short report: findings by severity, impact, next action. The model runs only
when the set of findings changes, never decides what is wrong, and cannot hide
a finding: when it is unavailable the report carries the plain list. One
`ops-watch-report` incident (`telegram`) stays open as the findings change,
notifies once when the finding set changes, and resolves only after a completed
check finds no current findings. Acknowledged reports remain quiet. Silence,
disabled checks and failed reads do not prove recovery. Pipeline escalations
for tasks whose current diagnosis is closed stay in the operator's alert
registry but are omitted from this current report; unavailable diagnoses stay
visible. Legacy reports are retired after the current report is recorded,
without a recovery notice. The relay labels generic `auto-stale` closures as
expired signals, with recovery unverified. `GET /api/nerve-center/ops-watch` returns
the latest report and the settings. The input is small
and nothing waits on the answer, so route `ops_watch` to a CPU-resident host in
the Nerve Center routing table. Any task routed to a CPU-resident host stays on
that host (the table shows "Stays on this host"): each CPU instance is a lane
filled on purpose, so two background tasks routed to two CPU hosts never end up
on the same one. A task routed to a GPU host may follow its model to another
GPU host, never to a host of the other residency.

`config/obsidian-vault/` holds generic household note templates (appliance,
routine, recipe, procedure, plant) and `Maison.base`, an Obsidian Base listing
appliances with their warranty dates, routines, recipes and plants under
`Docs/Maison`. A published plant card can be exported from the Plants page:
Core files a `Plante — <name>` note with the template's properties in the
vault inbox (`VAULT_INBOX_PATH`). Moving it to `Docs/Maison` keeps it and makes
it eligible for retrieval; the Core card stays the reference, and editing the
note does not change it. Copy `Templates/` beside the documents folder, not inside it, so
templates are never ingested; point Obsidian's Templates plugin at it. Note
properties such as `garantie_fin` are indexed with the note's first chunk.

Data classifies shared-drive files by directory role (backups, install media,
mail stores, source trees, games, models…). A deployment whose share uses other
folder names lists them in an out-of-Git JSON file kept in the instance
directory, named by `DATA_PATH_ROLE_ALIASES_FILE` and mounted read-only into
the Data container. Shape: `{ "version": 1, "roles": { "BACKUP_DIR":
["nas-mirror"], "MAIL_DIR": ["re:archive-\\d+"] } }`. Keys are the role sets
in `data/utils/fileMetadataRoles.js`; each entry is matched as whole path
segments (a literal may contain `/`), case-insensitively, as a literal unless
prefixed `re:`; at most 200 entries per role and 64 characters each. When the
variable is unset the file is never read. An unreadable or invalid file logs
one warning naming the file and the problem, and Data runs with the built-in
roles only. No sample with real folder names is shipped.

Live GPU values (Nerve Center machine and pin cards, Profiler hardware evidence) come
from `integrations/data-collectors/gpu-agent.js`, a native process on the Core
host: Data publishes only on loopback, so the collector runs beside it and
reaches the GPU hosts itself. Each cycle runs
`nvidia-smi --query-gpu=... --format=csv,noheader,nounits` read-only, locally
for `"local": true` hosts and over `ssh -o BatchMode=yes -o ConnectTimeout=5`
for the others, all hosts in parallel with a per-host timeout, and posts the
results to `/api/v1/hardware/samples`. Nothing is installed on a GPU host.
The same cycle reads each host's processor, memory and uptime, read-only, so
the Nerve Center machine card shows work running on the processor: a fixed
`cat /proc/stat /proc/meminfo /proc/loadavg /proc/uptime` on Linux, and on a
host whose `ollamaService` is `windows` one fixed `Get-CimInstance` query sent
as `powershell -EncodedCommand`. Linux processor use is measured between two
cycles, so it appears from the second cycle after a collector start. A failed
reading is reported beside the GPU result and never fails the host.

1. Authorize the collector user's SSH key on every remote GPU host and record
   their host keys in its `known_hosts`: batch mode never prompts, so a missing
   key or unknown host key is reported as that host's error. A Windows host
   without an authorized key is unsupported; it stays "not collected".
2. Copy `gpu-hosts.example.json` outside Git and list the hosts:
   `[{"id":"gpu-a","name":"GPU A","ssh":"user@gpu-a","ollamaUrl":"http://gpu-a:11434"},{"id":"core","local":true}]`.
   Optional per host: `sshPort`, `nvidiaSmi` (executable path), and
   `ollamaService` (below). `ollamaUrl` must equal the Ollama URL Core and
   Benchmark use for that host: it is how they find the host's GPUs.
3. Copy `gpu-agent.env.example` (set `DATA_URL=http://127.0.0.1:<DATA_PORT>`)
   and `gpu-agent.service.example` into the user's systemd directory, then
   enable the unit. `GPU_AGENT_HOSTS_JSON` may replace the file.
   `GPU_AGENT_INTERVAL_MS` (default 30 s, 5 s to 10 min) and
   `GPU_AGENT_HOST_TIMEOUT_MS` (default 10 s) bound the work.
4. Check once with `GPU_AGENT_ONCE=1 node gpu-agent.js` (non-zero exit when a
   host or the post failed), then
   `node integrations/operations/verify-native-data-collectors.js --expect-gpu <GPU_AGENT_ID>`.

Below the cluster cards, the Nerve Center shows GPU occupancy over a window
(1 h, 6 h, 24 h, 7 d or 30 d) from the same samples
(`GET /api/nerve-center/inference/gpu-occupancy?window=`, read from Data's
`/api/v1/hardware/occupancy`). For each physical GPU it gives the busy share
(utilization of at least 10 %, or `busyAtPct=`), mean utilization, VRAM used
p95 and maximum against the total, mean and p95 power against the limit, the
throttled share, and the sample count with its coverage of the window. Every
share is of the time samples cover: a stretch without samples (collector or
host down, Data unreachable) is reported as missing, never as idle. Each
collector host names the configured Ollama hosts it matches by `ollamaUrl`.
When `AGENTX_RUNTIME_RESOURCES_JSON` is set, a GPU is linked to its physical
resource, and so to every endpoint that uses it (Ollama, voice, images), when
the resource `id` is the GPU's UUID or PCI bus id as `nvidia-smi` reports them,
or when the resource lists the Ollama URL of a collector host that has a single
GPU. Resources linked to no sampled GPU are named; on a host with several GPUs,
name each resource after its GPU's UUID to link it, changing the map only as
[Physical GPU admission](#physical-gpu-admission) requires.

Some Ollama behaviour is set by the server's environment, not by a request:
the KV cache type, flash attention, parallel requests, resident model slots,
GPU spreading and visible devices. Name a host's Ollama service with
`ollamaService` and the collector also reads these settings, read-only, every
`GPU_AGENT_OLLAMA_ENV_INTERVAL_MS` (default 10 min, 1 min to 24 h):

- a systemd unit name, such as `"ollama.service"` or `"ollama-cpu.service"`:
  `systemctl show <unit>` with the unit's `Environment`, load and active state,
  main-process start time, `NeedDaemonReload` and whether it also reads an
  `EnvironmentFile`. A user that is not root can run it.
- `"windows"`: `reg query` of the machine environment, then of the SSH user's
  environment (the user's values win). The SSH user should be the one running
  Ollama.

Only `OLLAMA_KV_CACHE_TYPE`, `OLLAMA_FLASH_ATTENTION`, `OLLAMA_NUM_PARALLEL`,
`OLLAMA_MAX_LOADED_MODELS`, `OLLAMA_MAX_QUEUE`, `OLLAMA_SCHED_SPREAD`,
`OLLAMA_KEEP_ALIVE`, `OLLAMA_CONTEXT_LENGTH`, `OLLAMA_GPU_OVERHEAD`,
`OLLAMA_LLM_LIBRARY`, `OLLAMA_VULKAN` and `CUDA_VISIBLE_DEVICES` are kept, with
plain values of at most 64 characters (`shared/ollamaServiceEnvironment.js`);
every other variable is discarded where it is read. A listed key with an
unexpected value is reported by name only. An unset key means Ollama's
default. What is observed is the configuration: a systemd unit shows what
systemd has loaded, values in an `EnvironmentFile` are not seen, and a service
not restarted since a change still runs the previous values (compare the
start time). Data keeps the latest observation per host; a cycle without a
fresh read leaves it unchanged, and a failed read is stored as that
observation's error.

Core's Nerve Center reads `/api/v1/hardware/latest` through `DATAAPI_BASE_URL`
and shows a fresh sample's values with its age; a stale, failing or uncollected
host shows that state instead of numbers. A host card also shows the latest
Ollama server settings the collector read, with their source and age, whatever
the GPU sample's freshness: an unset key reads as Ollama's default (`f16` for
the KV cache), and a failed read says so instead of showing defaults. Benchmark reads the same projection
(its `DATAAPI_BASE_URL`, default `http://data:3083` in Compose) to fill
`agentx.profiler-hardware-collector/v1`. When it resolves an artifact's
identity (at most every 5 minutes per host), it records on the host profile
the settings that change what a profile measures: KV cache type, flash
attention, `CUDA_VISIBLE_DEVICES`, `OLLAMA_SCHED_SPREAD` and the GPU count
Ollama sees. Fresh hardware samples also retain every GPU's identity and VRAM
on the host profile, alongside the legacy aggregate GPU field. Inventory order,
utilization and sample time do not change the identity; replacing either GPU does.
The inventory describes the machine; the observed visible-device setting describes
which devices the endpoint can use. A stale or failed sample preserves the last
observed inventory. The collector does not observe the runtime's actual split mode;
spreading settings alone do not establish placement. These facts become part of
the runtime fingerprint, so a profile,
context result or benchmark qualification measured under other settings
stops matching, and preflight or a sweep asks to profile the host again. Only
a successful observation changes them, and none while the unit waits for
`daemon-reload`; a host never observed keeps the fingerprint it had.
The Ollama version is not part of the fingerprint. Each context profile,
performance profile and tool qualification records the version (from
`/api/version`) and the GPU driver it was measured on, the driver only when
the collector reports one. The native GPU collector queries `driver_version`;
Data keeps it on the latest snapshot and history, and `readHostHardware` carries
it to `HostProfile.gpuDriverObservation` with the collector sample time, source, availability and Data freshness window.
Before explicit host activation, collector driver values do not overwrite drivers
in the identity inventory (`gpus`) or legacy `gpu` field, so first discovery and
subsequent driver observations keep existing fingerprints. Physical inventory
and Ollama settings still change identity normally. New measurements use the
observed complete driver set in `measuredRuntime.gpuDriver` only while Data's
freshness window still covers the measurement time and the latest read is observed.
A stale/unavailable read keeps the inventory for inspection but makes the driver
unknown on new measurements. An unknown or
partial set records `null`, without substituting historical drivers. Existing
proofs are neither rewritten nor re-keyed. The [GPU driver transition](GPU_DRIVER_TRANSITION.md) freezes
the complete native qualified scope and collects new evidence without replacing
current readiness. Its explicit atomic activation requires new compatible proof
for that complete scope, a native journal and confirmed Core cache invalidation
before reservation release. After activation, a known changed driver updates
identity normally; missing telemetry retains identity without inventing fresh
measurement metadata. Native abandonment permits a new preparation only after
the original operation is resolved; uncertain activations require native recovery.
When the installed version differs, the evidence
stays in use and the drift is shown: `qualification.runtimeDrift`
(`{measured, installed}`) in the inference contract, a badge on the Profiler
model, and a warning on the lane card, whose "Measure tonight" queues a Full
profile. `measured: null` marks evidence written before versions were recorded.
A [manual pinned-context fit](PROFILER_CONTEXT.md#pinned-context-fit-after-ollama-drift)
can observe allocation and full GPU residency at the exact current pin through
Core's queue. It preserves the pin on failure and keeps its dated receipt
separate from historical qualification and general runtime drift warnings.
A retired host-report agent still
running on a GPU host is removed by hand on that host; Core has no
host-report route.

Data's existing suites, real Mongo index regression and HTTP capability smoke
run through `npm test --prefix data` with a launcher-owned disposable MongoDB.
The existing service CI matrix and Compose smoke cover the optional Data image.

Agents file Markdown notes into the owner's Obsidian vault inbox when Core's
`VAULT_INBOX_PATH` names an absolute directory, mounted read-write through the
instance Compose override; unset, the capability answers "not configured".
External agents use the `write_vault_note` tool on `/mcp`; Nestor uses the
`vault_note` OpenClaw tool, backed by `/api/consumers/nestor/v1/vault/notes`.
Notes are named `YYYY-MM-DD Title.md`, carry `author`, `created` and
`status: inbox` frontmatter, and never overwrite an existing file. Keep the
inbox outside approved ingestion roots (e.g. `RAG/Inbox` beside `RAG/Docs`):
moving a note into the documents folder is the owner's approval.

External agents reach the owner's durable memory through the same `/mcp`
endpoint, available through the private LAN gateway or trusted loopback/Docker
callers: `memory_search` searches the
owner's personal notes and `memory_remember` saves or corrects one fact,
preference or decision. They use the store Nestor and the memory editor use,
labelled owner/private, refuse secret-like text and record `mcp-agent` as the
source of new notes. They never read or write family notes. Infrastructure
knowledge belongs in the docs or a vault note, not in owner memory; RAG
documents are searched with `rag_search`.

`/mcp/memory` is a narrower view of that same bus for memory consumers. It lists
and executes only `memory_search`, `memory_remember` and `rag_search`; guessed
calls to the other product tools refuse. It preserves the same private-LAN
access and owner scope, not a separate authentication mechanism. DSH Studio can
opt in through [its existing launch overlay](DSH_RESUMPTION.md#optional-prior-session-recall-and-shared-memory).

Nestor answers questions about the house's storage, files, GPUs and the latest
Janitor duplicate report from the optional Data service, through Core. Four
read-only tools join `network_devices`, each with a French `summary` sentence
the agent relays:

| Core MCP tool and catalogue | Nestor plugin tool | Answers | Bounds |
|---|---|---|---|
| `storage_summary` (/mcp) | `nestor_storage` | Indexed files and size, each storage root, scan outcome and age, hash coverage, collector alive or not; dated observations plus policy-based reserve, backup-verification and conditional copy advice | No argument; 8 roots, 8 collectors; assessment/advice: 8 sources, 8 volumes, at most 64 pairs each, omitted counts |
| `find_files` (owner bus) | `nestor_files` | Files whose name contains a fragment: name, folder, size, modified date, newest first, with the total matched and a `truncated` flag | `query` 2-80 characters; `extension` or `category`; `root` must be a source Data declares; `limit` 10 by default, 25 at most |
| `gpu_status` (/mcp) | `nestor_gpus` | Per host its freshness and sample age; per GPU its name, utilisation, video memory, temperature and power; on request the busy share over 24 hours | Optional `host`; 8 hosts, 8 GPUs each |
| `janitor_report_view` (owner bus) | `nestor_janitor_report` | The latest stored shared-drive strategy report: status and age, verified duplicate groups and files, proven logical savings, executable actions, pending policy decisions, the survivor rule, and the DiskX link (`/diskx?janitor=latest[&group=…]`, absolute under `CORE_PUBLIC_URL` when set) | Optional `group` (one SHA-256); counts and bytes only, no path |

They read the index the storage collector last wrote, never the disks, and say
so with the age of that scan; a partial, failed or interrupted last scan and a
silent collector are stated in the sentence. A GPU host Data calls stale or
without data is returned with its state and age and no values. When Data is
unreachable or slow the tool fails with `DATA_UNAVAILABLE`; a refused argument
fails with `INVALID_ARGUMENTS`. None of them writes, starts a scan, or returns
file contents, hashes or database ids.

`janitor_report_view` says in every answer that the report's survivor rule is
the copy it would keep, never an authorization, and that its savings are logical
bytes: the physical space freed is not measured. It reads the stored report and
never scans, runs or generates a report, approves, moves or deletes anything.

`storage_summary` reads Data's stored `/storage/assessment` alongside the index.
An older or unavailable assessment leaves the index usable and says capacity,
copies and placement are unknown. Its bounded projection omits mount paths,
hashes and scan ids. A dated SHA-256 match across configured sources is a lower
bound, never an independent or complete backup. A capacity fit assumes an
additional full logical copy, one pair at a time, with no reserve or growth;
it is not a suitable or recommended destination. Dates and ages do not choose
an acceptable-freshness policy. Recommendations stay withheld with the missing
evidence. Optional explicit Data policy adds a separate bounded `advice` view:
reserve deficits, independent-copy/restoration/retention evidence to verify, and
conditional candidates for an additional full logical copy. Candidates require
complete fresh source evidence, fresh target capacity, explicit reserve/growth,
an allowed destination and distinct declared failure domains. Reasons and
missing inputs are retained; declarations do not certify physical independence,
destination access or restoration. No threshold, retention or priority is
inferred, and no definitive destination or backup coverage is certified. This
read neither launches a scan nor changes any instance setting.
See [Data's assessment contract](../data/README.md).

`find_files` returns the owner's file names and paths and `janitor_report_view`
links the page that draws them. Core answers both on `tools/call` but never
lists them in `tools/list`, so no MCP client is offered them. The
`super-dad-memory` plugin offers the four `nestor_*` tools to the
private owner context only (agent `main`, not sandboxed, in the owner's
Household or allowed Telegram direct session): the family agent, the other team
members and scheduled job sessions do not receive them. They are optional
plugin tools, so an instance enables them by adding `nestor_storage`,
`nestor_files`, `nestor_gpus` and `nestor_janitor_report` to the
`tools.alsoAllow` list of the `main` agent only, then reloading the plugin.
Leave `find_files` and `janitor_report_view` out of any
`mcp.servers.<name>.toolFilter.include` list and out of every other agent's
grants. Core's `/mcp` endpoint identifies no caller: reaching it is bounded by
the private network ([LAN access](LAN_ACCESS_SCOPE.md)), which already serves
the same index to the Data Toolbox.

The same endpoint lets a lead agent supervise Benchmark's coverage without
running it. `benchmark_coverage` reads the matrix (profile state and catalog
prompts scored for each model pinned or routed on a host) and what the
automatic measurement job is waiting for. `benchmark_results` reads the recent
scores, speeds and judge failures of one pair, never the answer text.
`benchmark_request_measurement` asks for a pair to be measured before the
others, with a reason and a priority, or withdraws the request. A request only
reorders the queue: Benchmark starts the measurement itself, in its quiet
hours, when the runtime is idle. The agent chooses what, Benchmark chooses
when.

`iss_passes` answers "when does the ISS pass?" from Data's on-demand TLE route,
which reads its stored feed or cached CelesTrak source. During a rolling
upgrade, a 404 for that route uses the legacy `satellites/latest` feed. The
observer location is rounded to 0.01°. Optional `lat` and `lon` together take
priority over the household weather location. If no usable location is known,
`OBSERVER_DEFAULT_LOCATION_JSON` supplies an optional instance default
(`lat`, `lon`, optional `name`); no city is built into the product. Invalid or
partial explicit coordinates refuse instead of falling back. The returned
`observer.source`, `label` and `defaulted` distinguish supplied coordinates,
known weather location and default; announce the default rather than claiming
to know the person's position. The same validation and selection are used by
Data's on-demand weather and tides routes. Core contacts only Data; Data may
refresh CelesTrak on demand. The tool omits coordinates unless the instance explicitly enables the viewer fragment handoff described below.
Each pass has local rise, culmination and set
times (in `PLANNING_TIME_ZONE`), directions and height, and is classified as
observable to the naked eye (at least 10° high, station sunlit, Sun at -6° or
lower at the house) or only geometric, with the reason. Weather, obstacles,
light pollution and brightness are not modelled. The answer carries the TLE
epoch and retrieval time and flags elements older than three days or not
renewed for 18 hours. Missing elements or location fail with
`ISS_DATA_UNAVAILABLE` rather than an estimate. Arguments: `hours` (1-108,
default 72), `visible_only`, `max_passes` (1-12, default 8). `ISS_VIEW_URL`
(HTTPS) adds a link to a page that shows the passes. `ISS_VIEW_OBSERVER_MODE=fragment-v1` opts into a compatible viewer’s `#passages?observer=v1:<lat>,<lon>` contract using the same rounded observer as Core. Enable only after qualifying that viewer: it must validate the pair, apply it to both globe and pass list, consume the fragment with `history.replaceState`, and keep it out of requests and persistent storage. The fragment is not sent in HTTP requests or Referer headers, but remains part of the tool result and initially the browser URL; it is not secret storage. `view.observerSynchronized` reports whether this handoff was applied. The viewer recalculates times; independently refreshed elements or windows can differ. Unset keeps the static link and its separately configured location. Pass times match PyEphem
within 3 seconds and 0.3° in `core/tests/unit/mcpIssTools.test.js`.

`iss_passes` is one Core capability, available through the same MCP bus to
Hermes, OpenClaw and other clients. Runtime allowlists select exposure; they
do not replace server-side authorization. The answer carries no coordinates
and ISS passes are public information for this product: every channel uses the
same Core tool by its name, with no per-session adapter.
Only compare passes within the returned `window`, even when the list is shorter.

OpenClaw agents reach it through the `agentx` MCP connection as
`agentx__iss_passes` (`iss_passes` in `mcp.servers.agentx.toolFilter.include`
and `agentx__iss_passes` in the agent's `tools.alsoAllow`); Hermes lists
`iss_passes` in its `agentx-core` include list. The former `nestor_iss` plugin
adapter is removed. See the
[shared capability contract](SHARED_AGENT_CAPABILITIES.md).

OpenClaw's `tools.toolSearch` directory mode lists only native OpenClaw tools to
the model; MCP tools such as `agentx__iss_passes` are reachable only through
`tool_search`. The `agentx-core` skill therefore names `iss_passes` for ISS
questions and asks to search for it first, and the tool's description starts
with "ISS (International Space Station, station spatiale)" so that search finds
it. Install the updated skill in each runtime after a change.

Every `iss_passes` answer also carries `visiblePasses`: all naked-eye passes of
the window (up to 24, with `visiblePassesComplete`), independent of
`visible_only` and `max_passes`, so a truncated geometric `passes` list is never
read as the only visible passes.

Famille conversations on the AgentX engine can call Core tools. Core lists the
family-eligible tools in `core/surfaces/household/family-tools.js`.
The instance selects them with `HOUSEHOLD_FAMILY_TOOLS`
(comma-separated). The tools are offered to the model with the turn; a tool
call runs the corresponding Core handler, its result goes back to the model, and
the model answers from it (at most two tool rounds, three calls per round; the
last request offers no tool). A reply without a tool call streams exactly as
before. Famille's `iss_passes` has no `lat`/`lon`: it always answers for the
household location. With `family_plant_show`, Famille can show one published
plant card when a child asks about a plant; Core picks the plant, never the
model. A Famille agent on OpenClaw does the same with the `get_plant` MCP tool,
when its native configuration lists the AgentX MCP server. The turn records `tools.status: observed` with one receipt
per call. When the model runtime refuses tools, the turn is answered without
them and recorded as `not_supported`. Unset, Famille is offered no tool and the
prompt keeps saying so.

With `source_read` granted, local Famille turns read weather on a model call.
Set `HOUSEHOLD_FAMILY_PREPARED_WEATHER_CONTEXT=true` in Core to attach
available dated weather before the model answers. Set
`LIVEDATA_EC_WEATHER_PREPARE_ENABLED=true` in Data to keep the bulletin warm
while Data background jobs, Live Data and the weather feed are enabled.

The personal finance capability is described for a new maintainer in
[FINANCE.md](FINANCE.md). The personal finance ledger ingests bank and credit-card statements dropped in
`FINANCE_INBOX_PATH`. Core reads the PDF text layer (`pdftotext -layout`), a
local model returns the accounts and rows as JSON (a PDF with almost no text
layer is a scan: each page is rendered at 200 dpi and read by the vision model
one page at a time), and a statement is accepted
only when every account reconciles to the cent, including each printed running
balance; on a mismatch the model gets the failing row and retries
(`FINANCE_EXTRACTION_RETRIES`, default 3, at most 5). Accepted files move to `FINANCE_ARCHIVE_PATH/<year>/` and write
`finance_statements` / `finance_transactions`; others move to
`FINANCE_REVIEW_PATH` (default `<inbox>/a-verifier`) and write no transaction.
Statements dropped in `<inbox>/corp/` go to a separate corporate ledger
(`ledger: corp`, archived under `<archive>/corp/<year>/`); every finance query takes
`ledger=corp`, and the plan, simulations and alerts stay personal.
A busy inference host leaves the file for the next scan
(`FINANCE_INBOX_POLL_MS`, default 15 minutes). `FINANCE_EXTRACTION_MODEL` pins
a model; otherwise the `analysis` route applies. The three paths must be
absolute and mounted through the instance Compose override; the inbox stays
off otherwise. Keep them outside every approved RAG ingestion root: owner RAG
search has no exclusion filter. `/api/finance` (statements, balances,
transactions, monthly summary, top outgoing descriptions, inbox status and
scan) and the `/finance` page (balances, monthly in/out, where the money goes,
a "how much at…" search and statement status) use the private LAN HTTPS entry without a code. The network boundary is
responsible for human access.
Transactions get a category from a fixed list and free tags through rules the
owner teaches (`/api/finance/rules`: description contains a pattern, the longest
pattern wins); rules apply to past and future rows, and `/api/finance/uncategorized`
lists what is left, largest amounts first. The category "Virements internes"
can be excluded from every summary so transfers between the owner's accounts
are not counted twice. `/api/finance/summary/yearly` totals each calendar year
(multi-year questions by tag, category or search), `/api/finance/insights`
computes the advice material (monthly savings rate, stable recurring charges,
category trends, large recent expenses) and `/api/finance/export.csv` exports
the filtered transactions with their totals for a spreadsheet.
Deterministic alerts are recomputed after each scan that ingests something and
on `GET /api/finance/alerts`: statement to review, no statement for an account
statement series (issuer and account or card last four, one alert whatever its
sub-accounts) for more than `FINANCE_ALERT_STALE_DAYS` (45); beyond
`FINANCE_ALERT_DORMANT_DAYS` (180) the series is dormant and raises one info
alert instead. A series the plan marks `closed` (`seriesStatus`) raises nothing.
Balance of `FINANCE_ALERT_MIN_BALANCE_ACCOUNTS`
(EOP) under `FINANCE_ALERT_MIN_BALANCE_CENTS` (off when unset), expense over
`FINANCE_ALERT_LARGE_EXPENSE_CENTS` (1 000 $) in the last 45 days, new stable
recurring charge, and a category up 50 % and `FINANCE_ALERT_CATEGORY_SPIKE_CENTS`
(100 $) a month, and dated plan items (`watch` and `openItems` with `dueDate`):
upcoming 7 days before, due the day before or the day itself, overdue after.
A dated item keeps alerting every day until its `dueDate` is moved forward. A
pending alert is reported once; standing conditions (stale data, deadlines, low
balance) stay listed on `GET` while they hold. `POST /api/finance/alerts/report`
returns the pending alerts and marks them reported for a delivery job.
Finance date coverage checks the plan's expected accounts in each book across
the requested interval, including months without operations. An unconfirmed
inventory remains unknown; an account filter does not bypass coverage. Missing
evidence and unavailable averages stay null. `complete`, `fullYear`, per-account
dates and structured `coverage` qualify the result. Core measures carry their
exact months, denominator and unit; native clients quote `display` and
`scopeText`. See [Finance](FINANCE.md#account-and-period-coverage) for the owner
inventory, historical limits and Core/plugin rollout order.
The OpenClaw finance agent (`comptable`) reads it through the `finance_ledger` tool of the
`integrations/openclaw/finance-ledger` plugin (loopback Core URL, visible only
to the configured finance agent); amounts arrive as cents plus a formatted
string so the model never converts or sums them. `finance_categorize` saves
rules the owner confirmed in the conversation; `finance_plan` applies the
owner's explicit changes to the Core plan. `finance_alerts` can mark alerts
reported in an authorized delivery workflow. These bounded Core writes grant
no financial transaction, workbook edit or general filesystem permission.

Full profile serves the Voice workshop at `/voice-lab` in Workshop. It owns the
advanced voice test/configuration UI; Nestor and Reading retain their daily
controls and contextual access. Its STT-only mode never dispatches Main or writes
a conversation. The service settings view is read-only. Browser capture settings
apply to new microphone openings and keep their scope; saving does not edit the
speech host environment or restart a model. See [workshop boundaries](AGENTS_AND_VOICE.md#voice-workshop).

Full profile serves `/dad`, `/panel`, `/kids/sounds` and `/lecture`. The normal
Core inference configuration is sufficient for text conversation. OpenClaw needs
explicit `OPENCLAW_GATEWAY_URL` and `OPENCLAW_GATEWAY_TOKEN` in the instance;
`HOUSEHOLD_CONVERSATION_BACKEND` accepts auto, agentx or openclaw. Auto selects
OpenClaw only when both values exist. Do not copy runtime credentials into Git.

`HOUSEHOLD_FAMILY_CONVERSATION_BACKEND` optionally gives Family its own engine:
`agentx` (Core inference) or `openclaw`. When set, every new child-safe
conversation (Famille, Kids Room, Lecture and native Family voice) uses it,
whatever the page requested; unset, or any other value, leaves
`HOUSEHOLD_CONVERSATION_BACKEND` in charge. It is read when a conversation is
created: an existing conversation keeps its engine, so changing the setting
never replays a turn on the other one. A new Family Forge with no requested
engine also uses the configured `agentx` family engine when the general engine is
`auto` and native engines accept explicit human input only. A scene turn includes
a world observation. All other Forge selections and Super Dad retain their own
engine selection. On `agentx` a family turn has no native agent tools; routines,
idea and reminder capture, the math picture and animal sounds come from Core
and work on both engines.

`HOUSEHOLD_VOICE_TASK` names the router task of a spoken turn on Core inference
(the `agentx` engine), in any pack; the default is `voice_persona_chat`. Typed
turns and LLMx scenes keep their pack's task (`general_chat`,
`nestor_answer_light`, `voice_persona_reader`). Assign that task's model and
host in the router like any other task; the reply still streams and thinking
stays off.

`HOUSEHOLD_VOICE_MODEL` optionally selects a native `provider/model` per run for
personal Nestor voice on the main agent. The agent, session history, selected
notes and tools stay the same. Blank preserves native model policy. Explicit
Open selection, text conversation, specialist agents and family conversations
retain their existing model choice. Set this only after qualifying the selected
model's conversation continuity and tools; it is not a reasoning-quality guarantee.

Every turn, on both engines, carries what was selected for it (notes, household
members, approved knowledge, routines, save receipts, the sound note, the reply
language, a team member's last exchange and the reviewer's advice) as labelled
reference data beside the request. With the same pack, mode and personality,
the system message and native instructions keep a stable prefix. This supports
prompt reuse; history reconstruction, runner options and competing callers can
still prevent a cache hit. LLMx scene instructions remain variable. Core's
canonical transcript contains the submitted user text only. See
[voice qualification](AGENTS_AND_VOICE.md#measure-the-path-that-the-person-experiences).

`HOUSEHOLD_PERSONA_VOICES` optionally gives personas an instance voice without
editing the shared catalog: a JSON object maps a persona id, or `"*"` for every
persona, to `provider|voice` (`kokoro`, `windows_sapi` or `voxcpm`), for example
a VoxCPM2 voice cloned on the voice host. A personality voice saved through Workshop › Voice workshop
outranks this map; an explicit browser voice selection wins over both. Catalog
snapshots carry the effective voice, and server replies resolve the instance map
again for each reply. Invalid map entries keep the catalog voice. See
[personality selection and authoring](AGENTS_AND_VOICE.md#personality-selection-and-attribution).
Kids Room and Lecture create their conversation with the Nestor personality and
read replies through the same voice ladder, so Nestor's instance voice applies
there too; the reading voice chosen on that browser ("Voix des lectures") wins.
On the Household browser conversation page (Super Dad or Famille), replies use
`core/public/js/voice/speech-ladder.js`: the selected voice, the personality's
presentation voice, its declared catalog fallback when present, then the
browser's own speech where permitted. Duplicate choices are skipped, and a
rejected synthesis request advances to the next rung. A failure before audio is
scheduled permits one clause retry below the failed voice, at most once per turn.
A partially scheduled clause is terminal and requires explicit replay. Invalid
requests and access refusals do not advance the ladder. Interruption never starts
that retry. The reply can remain unspoken if every
voice fails. Server replies
do not use browser `speechSynthesis`.
Conversation, jokes, stories and explanations are spoken completely, without
a sentence or character cutoff. Long documents and lists have a useful spoken
summary plus their complete screen content. Explicit reading and Listen replay
keep all requested content, including document blocks; secrets remain excluded. See
[shared speech behavior](AGENTS_AND_VOICE.md#shared-speech-behavior).

`HOUSEHOLD_TEAM_MEMBERS` optionally lets the owner address a team member
directly in Super Dad: a JSON object maps an OpenClaw agent id to the names it
answers to. A personal turn that starts with that name, or asks to "ask" or
"demande à" it, runs in that agent's own native session (its model, tools and
memory; the conversation agent's session key is never replaced), shows its name
on the reply and speaks with the catalog personality that declares the agent.
The next turn returns to the conversation's agent, which receives that exchange
once as reference data. Family turns never use it.

In a spoken conversation the page says the handoff at once ("Je passe ta
question à …"). Speaking again while the member works does not cancel it: the
member's turn detaches, the conversation's agent takes the new turn and is told
the member is still working, and the member's reply is recorded as usual and
said at the next pause (`GET /private/sessions/:id/member-reply`). A member
already working is not asked a second question; the conversation's agent
answers and says so. Only a stop (the spoken stop or the stop control) cancels
a member, in flight or in the background. Detached work lives in Core's memory:
a page that never collects the reply still finds it in the history, and the
conversation's agent receives it as reference data on its next turn.

With `HOUSEHOLD_VOICE_WARMUP=true` (off by default: its first real use was
followed by a turn that produced no deliverable text, and that link is not
ruled out), a new spoken personal conversation warms its own prompt while the page speaks
its greeting (`POST /private/sessions/:id/warm`). A model with sliding-window
attention resumes its prompt cache only near the end of the previous prompt,
and a new native session changes a late section of the agent's system prompt,
so the first spoken turn used to read the whole prompt again. Core runs one
small turn in the conversation's native session, with the instructions of an
ordinary spoken turn: it tells the agent that it has just greeted the owner, and
the first real turn then only appends to a cached prompt. The warm-up is not a
turn of the conversation (nothing recorded, spoken or shown), never runs once
someone has spoken, ends after 60 s at most, and a failure is only a warning.
Any other call to the same model before the first turn takes the cache back.

With `HOUSEHOLD_FAMILY_PROMPT_PRIME=true` (off by default), a full Family voice
reply on Core inference prepares its follow-up while it is spoken. The final
message of a turn carries the context selected for it and the history keeps
only the request, so the next prompt changes where that message began; a model
that resumes its prompt cache only near the end of the previous prompt then
reads everything again before the first word of every follow-up, and the turn's
inference record reads `reread`. Once the reply is written, Core sends the
model the beginning the next turn will have (the same system message, tools and
reference, the history, then this request and its reply) and discards the
single output token. When Core confirms the primary, the preparation can
also include the fixed opening delimiter for selected context. The next
turn still selects its own notes, sources, clock and instructions. A local
timer offer checks permission again and describes the just-completed
exchange. Disabling history also disables preparation.
That request is recorded with the caller
`agentx-household/prompt-prime/<pack>`; the first one of a conversation reads
its whole prompt (`reread`), the next ones and each follow-up are `warm` with a
short prompt read. It is not a turn (nothing recorded, spoken or shown, no tool can run). It goes to
the host, model and context size that answered the turn, only while that host
is idle and without retry, so it loads no model and waits in front of nobody; a
relayed reply, a written turn, an attachment or a temporary conversation
prepares nothing. A Household reply that arrives while a preparation runs lets
it finish; one still running 5 s after it began is cancelled, and every
preparation ends after 20 s at most. The follow-up reads again from the first
difference when the weather bulletin, the offered tools or the history window
changed in between, or when another call to the same model came first.

Live voice transcribes through VoiX. `HOUSEHOLD_BROWSER_STT_FALLBACK` optionally
lets Super Dad (`personal`) or both spaces (`true`) fall back to the browser's own
speech recognition when VoiX is unreachable (transcription 502/503/504, a network
error, or `/api/voix/health` down at start). The default `false` hides it: in
Chrome and Edge that recognition sends the microphone audio to the browser
vendor's cloud service, which breaks the local-only default. Even when allowed it
never starts on its own: the page shows a French notice with that warning and a
button, the choice is remembered per space in that browser and revocable under
Réglages › Écoute, and a banner stays visible while it is in use. The recognizer
only replaces transcription; wake word, Stop, echo and interruption handling are
unchanged. Leave it `false` or `personal` when the family space must stay local.

VoiX requires `VOIX_BASE_URL` for speech and native devices. `DATAAPI_BASE_URL` is optional. Email actions require
`LEANTIME_BASE_URL`, `LEANTIME_API_KEY`, `LEANTIME_EMAIL_ACTION_PROJECT_ID` and
`LEANTIME_EMAIL_ACTION_USER_ID`; no owner project/user IDs are shipped.
Provide these through external runtime configuration/Compose overrides.
`VOIX_FALLBACK_URL` optionally names a backup VoiX for the shared Core stateless
voice routes used by Household:
transcription, synthesis (whole and streamed), the voice catalog and the player
script. Core probes `VOIX_BASE_URL/health` every 15 s with a 1.5 s timeout and
uses the backup while the probe fails. A primary network error or 502/503/504 is retried
once on the backup; a 4xx is not. Answers carry `X-Voix-Upstream: primary|fallback`,
`GET /api/voix/upstream` reports the active upstream, and the conversation page
shows "Voix de secours (serveur principal indisponible) : réponses plus lentes."
while the backup answers. Caller disconnects cancel transcription and synthesis;
no backup starts after cancellation. Deadlines cover body reads; both surfaces
reject a synthesis error event before streaming audio.
On a GPU speech host with a qualified backup, `WHISPER_CPU_FALLBACK=false`
returns retryable HTTP 503 on CUDA failure and during its recovery interval.
Core can then use the configured backup without waiting for local CPU decoding.
The default remains true for speech installations without a backup; an explicitly
configured CPU host retains its CPU decoder.
The optional [spoken-controls adapter](../integrations/voix/README.md) adds local
Stop/silence recognition on the same VoiX process before Whisper transcription.
`VOIX_SPOKEN_CONTROLS_ENABLED=true` selects that shared upload endpoint for Household only after the
instance installs and qualifies its model. False preserves ordinary transcription.
Recognized controls never launch Whisper. Interrupt candidates also skip the
browser's GPU warm-up; normal conversation capture retains it.
In Nestor browser replies, energy is not speech: a sound the microphone hears
over a reply is a candidate, and the reply keeps playing. A candidate that goes
on for 0.8 s is recognized as far as it was heard, and every candidate is
recognized when it ends. Words hold the reply, reversibly, until the whole
utterance is recognized; confirmed speech or a Stop control then cancels the old
turn before another starts, and anything else resumes the remaining audio. A
click, a keyboard or a door never pauses a reply. A reply that has not started
yet waits for a candidate to be recognized, a moment, so it does not begin over
a person who is speaking.
A slow ordinary answer stays in the visual thinking state. In both the
personal and Family conversations, a voice reply with no text five seconds after
the request also gets one neutral spoken phrase. Specific admitted-work notices can still be spoken.
An adapter that explicitly configures a holding phrase keeps its echo rejection. Cancelling an OpenClaw turn before it
streamed content, a tool call or reasoning settles at once; after that, Core waits
for the run's native end and otherwise pauses the conversation with a French notice.
A native stream has 3 s to close after its matching completion row or after
Core reads its verified final answer. Core then delivers that answer or reports
that it could not retrieve it; the gateway has another 30 s to close HTTP.
GraphysX waits for its completion row, which carries the browser tool call,
before this grace applies. Silence without completion or readable final evidence
keeps the existing run deadline and does not establish native termination.
A successful observation that invalidates a final answer before Core accepts
its grace withdraws that deadline. A later verified answer receives a fresh
3 s grace; a matching native completion remains terminal. An invalidation read
after the grace has been accepted prevents answer delivery but does not reopen
the stream or withdraw its drain.
If the continuity endpoint cannot be read, Core retains final text already
verified for this run, with model/provider and tool evidence unavailable. A successful newer
observation invalidates or replaces that text; cancellation and late stream
row errors still prevent delivery. A partial native projection explicitly marked
`answerObservation.reason: read_failed` for the same session/run also preserves
only that verified text and its existing grace. Fresh run/tool receipts remain
visible, while the final model/provider stays unknown until a new verified answer
is read. The adapter emits this mark only when reading the transcript throws;
missing readers, malformed histories and successful non-final observations do
not qualify. Older projections or incompatible marks invalidate the retained
text. Core image actions keep their receipt
recovery path; GraphysX continues to require its completion row.
Each native continuity read has a 10 s timeout. The native adapter compares
tool arguments and results internally and projects only successful tool names
and confirmed repetitions for the same run. Four consecutive identical calls
with identical results stop the turn; native process and session waits are
excluded. Core reports an unsuccessful verification after confirmed termination,
or pauses while the stop remains unconfirmed. An explicit request to personal
Nestor on `main` to read or count tasks requires a successful task-list or personal-briefing result
from that run before Core delivers the answer. This check does not validate
every fact in general conversation and never replays the inference. Same-run
task proof survives a failed later read without restoring old model/run receipts.
The Super Dad and Famille avatar dock loads GraphysX's `<llmx-face>` module from
`HOUSEHOLD_AVATAR_MODULE_URL` (a GraphysX build's `/embed/llmx-face.js`). Core
relays it at `/api/household/avatar/llmx-face.js`, like the VoiX player, so the
page CSP stays `'self'`; without it the dock shows a 2D orb driven by the same
conversation signals.
The conversation dock requests GraphysX's native `intro="off"` assembled
portrait. It does not wait for the Forge entry choreography, whose animation
clock can advance slowly at low frame rates. The orb disappears only after
the component's real `llmx-face-ready` event following a successful render;
the existing timeout and WebGL-error fallback remain available. The standalone
Forge retains its own introduction. No instance setting or GraphysX fork is
required. `core/tests/browser/nestorFaceReadinessJourney.cjs` accepts a separately
supplied `GRAPHYSX_FACE_MODULE_FILE` and tests the production dock with that
actual embed at four frames per second, reduced motion and WebGL failure.
`/llmx` hosts GraphysX's existing Forge and conversation on Core's origin;
`/llmx?profile=family` selects its existing Family contract. The page derives
`/embed/llmx-room.js` beside the configured avatar module, relays up to 6 MiB
of JavaScript, and relays graphical assets from that same configured host's
`/assets/` tree (GET only, validated paths/types, 16 MiB maximum per asset,
no credentials or redirects). The Forge uses native LLMx/VoiX routes and keeps
the Family-device cookie. A pinned device cannot enter the personal Forge or
consumer. Only this page adds the existing narrow WebAssembly CSP allowance;
cross-site POSTs remain refused. Public GraphysX links to this LAN page and
does not call private APIs. Each origin retains its own scene/session library.
Publish the compatible GraphysX module before receiving the installed Core
page; record both versions separately. No new service, token or instance env
setting is required. A missing module leaves a link back to Nestor.
`/diskx` shows GraphysX's `<diskx-city>`: the disks Data indexed and the latest
Janitor duplicate report in 3D (cyan for the copy the report's survivor rule
keeps, amber for the extra copies). Core relays the module from
`DISKX_MODULE_URL` (a GraphysX build's `/embed/diskx.js`) at
`/api/diskx/diskx.js` (up to 6 MiB for this relay alone; the built module is
about 4.1 MB) and refuses an upstream answer that is not JavaScript, so a static
host's HTML fallback never reaches the page as a script. The city reads
only the Data Toolbox's GET routes under `/api/data-toolbox`; it never edits a
file or the scene document. It opens on `DISKX_ROOTS` (comma-separated absolute
roots), or on the canonical roots of the storage sources Data declares; with
no root known the page answers 503 and mounts nothing. The
query takes `janitor=latest`, `group=<sha256>`, `report=<UTC report date>` and
`focus=<folder under a root>`, plus the catalogue's exact `view=screen` and
`from=nestor` markers; other parameters are refused with 400. Nestor's tool
returns `screenPage` for a page show block and a dated fallback link. A report
change between summary, group and presentation reads refuses with 409 rather
than combining versions. The page reads bounded, path-free Core snapshots at
`GET /api/diskx/presentation?report=…[&group=…]` after the embed's report/group
event, and exposes their reference through the existing presentation contract.
The same domain reader is available on the dedicated owner MCP transport;
it stays absent from the general and memory catalogues. The page is full-profile only and,
like the Data Toolbox, a family-pinned device cannot open it: file paths stay on
the private network and out of Famille. The module compiles WebAssembly, so this
page alone adds `'wasm-unsafe-eval'` to Core's `script-src`; it allows
WebAssembly compilation, not `eval()` of JavaScript.
`POST /api/graphysx/propose` composes GraphysX world commands from a sentence:
the AgentX Center page sends `{ request, revision, scene }` (the person's words
and a summary of at most 60 entities as id, type and label; never the scene
document) and receives `{ intent, commands }`, or `{ ok: false, reason }` in a
200 when the request has no answer in the world's vocabulary. Core reads that
vocabulary from `GRAPHYSX_VOCABULARY_URL` (a GraphysX build's
`/embed/world-vocabulary.json`, cached ten minutes; `GET
/api/graphysx/vocabulary` reports what is loaded), renders the system prompt
from it and runs one admitted `analysis` inference with JSON output, retrying
once with the refusal when the answer fails validation. Core validates the
model's answer before replying: known operations and entity types only, ids
present in the scene for changes, new ids for creations, no reserved
`live-*:` namespace, at most 40 commands and a 200-character intent. Nothing is
applied: the page shows the commands as a proposal and a person accepts or
discards them in GraphysX, which owns the commit, its attribution and undo.
The route is full-profile only and refused on a family-pinned device.
`/graphysx` serves that Center on Core's own origin: the page frames the
GraphysX build at `GRAPHYSX_CENTER_URL` and loads `<graphysx-center>`, the host
end of the bridge GraphysX publishes with every build at `/embed/center-host.js`,
relayed by Core at `/api/graphysx/center-host.js` (JavaScript only, 512 KiB).
The page's CSP allows that one origin as a frame and nothing else; the GraphysX
build must name Core's origin in its `VITE_GRAPHYSX_HOST_ORIGINS`, or the Center
answers the page nothing. On this page the Center's request field asks
`POST /api/graphysx/propose` same-origin, so no key, relay or cross-site POST is
involved. Each open page holds one stream at `GET /api/graphysx/center/events`
(at most 8; Core says hello with a page id), reports its revision and bounded
scene summary to `POST /api/graphysx/center/state`, and reports what it did with
a pushed proposal to `POST /api/graphysx/center/receipts`: first whether the card
was shown, then, under the same push id, what the person decided (`accepted` with
the world revision and commit id, `discarded`, `stale`, `rejected`). Nestor's tool
`propose_world_change` (listed on Core's MCP transport) composes a request for
the most recently active page through the same prompt and validation, pushes it
on that page's stream as a proposal from `Nestor · Core` at the page's reported
revision, waits up to five seconds for the Center's receipt and answers
`proposed` with `delivery.status` `shown`, `refused` (with the Center's reason:
a card already waiting, a forged namespace) or `unconfirmed`; `declined` when
the vocabulary has no answer; `no-page` when no Center page is open. Core keeps a
record of the last 64 pushes with their receipts, and the read-only tool
`world_proposal_status` (same transport; one push id, or none for the most recent)
answers `pending`, `shown`, `refused`, `accepted` with the revision and commit id,
`discarded`, `stale`, `rejected`, or `unknown` for a push Core never sent or has
forgotten — so Nestor says "accepted in revision 9" only when the Center said so. A
decision on a push the Center refused is not believed, and the first decision on a
push is the decision. Core applies nothing and keeps no scene: pages and push
records are process memory, forgotten on restart. Page and routes are full-profile
only and refused on a family-pinned device.
Pictures beside Nestor come only from sources Core can resolve. `SEARXNG_URL`
enables internet image search (strict SafeSearch in Famille; the browser loads the
https image directly without a referrer). Household photos and media need both a
read-only mount and the Data file index: `HOUSEHOLD_PHOTOS_DIR` /
`HOUSEHOLD_MEDIA_DIR` are the host folders mounted at `/mnt/household/<source>`,
and `HOUSEHOLD_IMAGE_ROOTS_JSON` maps each source to the canonical root Data
indexes for it. A picture is found by file or folder name; Data filters the
servable image extensions before its 25-result limit, so videos cannot hide a
photo in the same album. Named folders work better than camera names.
Each picture lookup uses the selected source. A missing or unavailable selection
returns an empty card and triggers no search on another source.
`HOUSEHOLD_FAMILY_PUBLIC_PICTURES_JSON` optionally supplies a JSON array of
objects with `names` (exact French and English subject labels), `url` (the
fixed HTTPS image), `origin` (the HTTPS source page), and `credit` (the visible
link text). Allow `web` in `HOUSEHOLD_IMAGE_FAMILY_SOURCES` for the Family
model to choose an image by subject, including alongside a spoken explanation.
A reviewed label resolves directly. SearXNG only receives a known animal's
catalogue search term. Other labels return a missing image. An explicitly
empty or invalid catalogue still restricts public searches to known animals.
Leaving the setting unset preserves the earlier Family image behaviour. The
browser needs access to the selected image host to display it.
`HOUSEHOLD_IMAGE_FAMILY_SOURCES` lists what Famille may
show (default all four). A picture the OpenClaw agent generates with its own image
tool (cited in its reply as `MEDIA:<path>`) is relayed from the Nestor plugin's
gateway route `/api/nestor/media`, which serves only image files inside OpenClaw's
media directory (`<state dir>/media`, or the plugin's `mediaRoot`); Core uses
`OPENCLAW_GATEWAY_URL` and `OPENCLAW_GATEWAY_TOKEN` for it. Other `MEDIA:` files,
such as synthesized speech, keep their existing handling.
Super Dad accepts photos up to 50 MB. The model receives a JPEG copy within the
2 MB attachment limit (vision models downscale to about 1,000 pixels anyway).
When `IMAGE_ARCHIVE_DIR` names a writable directory in the Core container
(mount a host folder there through the instance Compose override), Core keeps
the original of every attached photo, and every generated picture it relays, at
full quality: `<origin>/<year>/<month>/<sha256>.<ext>` with a JSON sidecar
(`origin` is `uploaded` or `generated`). The same image is stored once. The
archive is independent of conversations: forgetting a conversation does not
delete its archived images. Unset, nothing is archived and photos are still
reduced for the model.
The private parent journal lists, under each child-safe turn, what reached the
child's screen: each block with its title and a short preview, every picture
with its source and a thumbnail, whether a math picture was drawn in 3D, and
only the fact that a secret was shown.
Opening Super Dad on any device offers to resume its latest conversation when
the last exchange is less than 24 hours old; the conversation, its history and
attachments come from Core, not from the browser. Famille does not offer it.
Opening a saved conversation, from that offer or from the recent list, starts
listening again by itself on a device whose microphone is already granted, in
standby when the wake word is required; elsewhere the conversation opens with
the microphone off and Reprendre asks for it.
For a saved complete voice answer whose playback was interrupted, the original
message offers **Réécouter cette réponse**. The control reads the retained reply
through speech synthesis with the microphone paused.
Famille and Reader use the presentation in
`core/surfaces/household/family-style.txt`. The image ships with a conversational
default. To supply instance wording, bind-mount a UTF-8 text file read-only at
`/app/surfaces/household/family-style.txt` and recreate Core. Core reads it once
at startup. The local family packs, conversation relay and OpenClaw family
surface contract share the resulting tone. Child safeguards, clarification,
tool grants and receipt requirements remain in the product. Core reads the
adult profile separately from `/app/surfaces/household/personal-style.txt`.
An explicit French or English selection applies to the current turn. Auto
follows a clear request, then the last reply in the same conversation. For a
first ambiguous turn, set `HOUSEHOLD_DEFAULT_LANGUAGE` to `fr` or `en` on
Core (default `en`). Speech uses the language of the answer. Super Dad and
Family show the guardian in the execution badge and omit the handoff from
speech, written replies and saved dialogue. Remove any obsolete
`HOUSEHOLD_RELAY_GREETING_FR` or `HOUSEHOLD_RELAY_GREETING_EN` overrides.
Core ignores both settings.
Every Super Dad turn also receives the active child profiles of the Family page
(`/dad/family`) as approved knowledge, so the children's names and age bands
do not depend on which notes a search selects. Famille turns do not.
A parent may record an optional birth date (`YYYY-MM-DD`, from 1900 to today)
for each profile on `/dad/family`. It is stored with the profile in
`household_profiles` and travels with the MongoDB backup. The management
routes `GET /api/family/profiles/details` and `POST /api/family/profiles/birth-date`
read and update this information. The [LAN gateway](PARENTAL_ACCESS.md)
does not verify the age or identity of the operator. Super Dad receives the
age in years, computed for the turn's date (`PLANNING_TIME_ZONE` when set,
otherwise the server's local date), and the birthday as day and month, never
the stored date. Without a birth date it keeps the age band. Famille turns, the
Family page and the child-facing profile and room routes see the age band only.
When the profiles, notes or memory hold only part of an answer, Super Dad says
what they establish and plainly what they do not, without guessing exact ages,
dates or relationships.
The background brain runs after each Super Dad and Famille turn when
`HOUSEHOLD_BRAIN_ENABLED=true` (the Compose default; `HOUSEHOLD_BRAIN_FAMILY=false`
leaves Famille out). It uses the router's `master_brain` lane unless
`HOUSEHOLD_BRAIN_MODEL` names an Ollama model; `HOUSEHOLD_BRAIN_HOST_URL` pins it
to one Ollama endpoint. Choose a separate endpoint with its own resident reviewer:
pinning the voice endpoint again does not isolate it. An interleaved review on
the same model can replace the conversation's prompt cache and force a full
prefill on the next turn, even when both requests use shared admission. A new
turn supersedes a running review: without a pinned host its request is cancelled
so the voice gets the host back; on a pinned host the request finishes and its
result is discarded, because cancelling an admitted request quarantines the host.
Set `HOUSEHOLD_BRAIN_TASK=household_review` to use a dedicated routed review lane
with an optional `AGENTX_TASK_FALLBACKS_JSON.household_review` ladder. Configure
its primary in the routing table and pin each fallback on its registered host.
This opt-in ignores the direct `HOUSEHOLD_BRAIN_MODEL` and
`HOUSEHOLD_BRAIN_HOST_URL` overrides, uses shared admission, and discards
superseded results without cancelling admitted work. Both primary and fallback
endpoints must be separate from the spoken model. A busy or reserved primary can
use a CPU reviewer; a failure after dispatch is never replayed on another model.
Reviews disclose their actual model and any fallback marker. Deliberate
`master_brain` and `deep_reasoning` requests remain strict.
The latest completed review and the latest context refusal of each conversation
are also kept on its canonical conversation record (`backgroundReview`), one of
each, replaced by the next and erased or exported with the conversation. After a
restart the next turn uses that record until a new review settles; a record from
an earlier settings revision is ignored. A review is stored only while no newer
turn has been recorded since it started, so a superseded or stale result never
overwrites a newer one. A storage failure keeps the result in the running
process only and logs a warning. A review running at a restart is not resumed.
The personal **Deeper review** setting (off by default, never offered to
Famille) lets the same review lane think and write up to 4,000 tokens with a
five-minute limit instead of 700 tokens and two minutes; each review records its
`depth`. It runs after replies; on a host shared with the voice, a longer review
occupies it longer until a new turn supersedes it, as described above.

Plant cards use two routed tasks:

- `plant_identify` reads one photo and needs a vision model. Choose it in the
  routing table: the default analysis model may not read images, and the card
  then reports `PLANT_VISION_UNAVAILABLE` instead of a guess.
- `plant_care_draft` writes the care draft from at most three web searches. It
  uses `SEARXNG_URL` when set; without it the draft is marked unsourced.

Both run once per plant at a time and only propose: the parent chooses the
species and applies the draft. Nestor's `draft_plant_card` tool starts a card
from the latest photo of the personal conversation (last 30 minutes).
Reviews use shared admission unless `HOUSEHOLD_BRAIN_EXCLUSIVE=true`, which waits
for an idle host, blocks other callers and unloads co-resident models. The
browser speaks its remark only while listening with no turn in flight.
The default family knowledge corpus is empty and disabled; an approved external
configuration may be selected with `NESTOR_KNOWLEDGE_CONFIG_PATH`.

The personal [document review](HOUSEHOLD_DOCUMENT_REVIEW.md) stages explicitly
configured private text exports, retains originals and provenance, and separates
selection from explicit confirmation of a family-readable copy in the existing
household RAG source. Its LAN reviewer name is a declaration, not verified adult
identity. It changes no instance corpus or ingestion configuration automatically.

A household documents folder extends that corpus without listing each file. In
the external RAG ingestion policy (`RAG_INGESTION_POLICY_PATH`),
`ingestion.classifiedRoots` labels every file under a root beneath an approved
root, e.g. `{ "root": "<approved root>/Maison", "scope": "household",
"sensitivity": "normal" }`; add `pdf` to `allowedExtensions` for manuals and
warranties (scans without a text layer yield no text). The ingested source is
the folder's first segment below the approved root (`maison`). The Nestor
knowledge configuration then names it: `"householdDocuments": { "source":
"maison", "lanes": ["family", "reader", "operator"], "topK": 3, "minScore": 0.45 }`.
`minScore` (0.3-1) is calibrated for the embedding model: about 0.45 suits
bge-m3 on French content. Family retrieval accepts only results from that
source that carry the household/normal labels; putting a file in the folder is
the parent's approval.

Markdown files are read as Obsidian notes. Frontmatter `tags`, inline `#tags`,
`title` and `aliases` are kept; other properties are indexed as text in the
note's first chunk. Chunks follow heading sections and start with their
breadcrumb (`Title > Section`); `[[links]]` become readable text and their
targets are stored on the document; `%% comments %%` are not indexed. A note
may narrow its folder labels with `scope`/`sensitivity` properties but never
widen them: only a household root yields household labels, and unknown labels
skip the file. `rag: false` keeps a note out of the index and removes it if it
was indexed. A Markdown file indexed as flat text is re-chunked on the next scan.

To retire a PDF, move it out of the classified household root, then delete its
exact indexed ID with `DELETE /api/rag/documents/:documentId` and the JSON body
`{"confirmation":"DELETE <documentId>"}`. Refresh the Data file inventory and
verify that the old ID is absent from the RAG document list and from filtered
search results. Removing the file alone does not revoke an existing index entry.
For a replacement, verify the new document is searchable before retiring the old
one. Keep the source original in the private archive when retention is required.

RAG search accepts `followLinks` (0-3): after the direct results, it appends the
best chunk of notes they link to (by file name or alias), under the same
filters and marked `linkedFrom`. Household retrieval follows up to two links
(`householdDocuments.followLinks`); a linked note keeps the household/normal
label check but not the score floor, because the parent's link is the curation.

Similarity floors are cosine scores, and their meaning depends on the embedding
model: the defaults were measured with `nomic-embed-text:v1.5`. Each one is a
Core setting supplied through the instance Compose override (0-1; an unset or
invalid value keeps the default):

| Variable | Default | Applies to |
|---|---|---|
| `MEMORY_SEARCH_MIN_SCORE` | 0.6 | Memory reads that do not choose a floor, so an unrelated question returns nothing instead of the nearest noise. This includes Core `POST /api/rag/search` and the MCP `rag_search` tool. Hybrid searches and callers with an explicit `minScore` keep theirs. |
| `CHAT_RAG_MIN_SCORE` | 0.3 | Chat RAG context (semantic search; hybrid RRF ranks keep 0.15). |
| `MEMORY_REVIEW_RAG_MIN_SCORE` | 0.55 | Memory review searches for existing memory. |
| `MEMORY_REVIEW_DUPLICATE_SCORE` | 0.8 | Memory review score above which a candidate is flagged as a duplicate. |

The household documents floor is `householdDocuments.minScore` in the Nestor
knowledge configuration.

Every installation needs private HTTPS, LAN peer restrictions and loopback
backend bindings verified before device access; check IPv6, NAT and tunnels too.
Native agent tools, voice and external evidence panels need their configured
services; their inclusion as code is not a live operational receipt.
Selected-note editing and recall use Core and do not require OpenClaw or VoiX.

`npm run build` builds Core assets. `npm run check:compose` renders both base and
optional Ollama definitions without contacting a Docker daemon. Actual startup
requires Docker. No tests or compilation result is a deployment receipt.

CI's existing Compose job also builds and starts Core/Benchmark/RAG with fresh
MongoDB/Qdrant volumes on a disposable GitHub-hosted Linux runner. Inference is
pointed at a closed loopback port; no operator secrets or homelab endpoints are
used. It verifies service health and synthetic Qdrant write/read/filter/delete,
then removes that runner's disposable stack. A passing result validates containers,
not Ollama inference or the real-phone experience.

Photos come from a separately installed Immich server: set `IMMICH_URL` and
`IMMICH_API_KEY_FILE` (a read-only key file mounted into Core) to answer
`/api/photos/*`. Core holds the only key. See [photos](PHOTOS.md).

## OpenAI-compatible LLM gateway

External clients reach local models through Core at `/api/llm/v1` (`models`,
`chat/completions`, `responses`), never through an Ollama host directly, so
their load appears in admission, the cluster view and analytics under the
client's name. Each client authenticates with the standard OpenAI API key
header; its token, declared in the secret `AGENTX_LLM_GATEWAY_CLIENTS`, names
it. Model `agentx-primary` follows the principal route with its pinned
context. The gateway keeps that selection strict by default. Interactive
clients can opt into [local continuity](#local-conversation-continuity).
Hermes, the Coding Team, the memory review and DSH Studio each have
a gateway client; the former tokenless `/api/hermes-openai` is removed. OpenAI Codex uses the `responses`
door; its configuration is in `core/integrations/runtime-bridges/README.md`.
Inline images go to a model that reads them; a model that does not receives
a description written by OpenClaw Main instead.

## Images through the gateway

The gateway (`/api/llm/v1`) sends inline PNG,
JPEG, WebP or GIF data URLs to the model as image bytes. Core's inference path
checks the routed model on its host (`/api/show` reports `vision`) before
admission. When the target lacks vision, the gateway calls the same
local [AgentX analysis](LOCAL_IMAGES.md) used by the Atelier. It sends up to
four images per batch, substitutes the verified descriptions in order and
calls the selected text model. The answer carries
`X-AgentX-Images-Described: true`. Remote image URLs are refused, never
fetched. If the principal pin cannot read images, the fallback stops without
recursing or dropping the images. The gateway accepts request bodies up to 32 MB because clients resend
a conversation's images with each turn.

## Light-task fallback ladder

Host health reports `gpuHealth` for configured pins. A fresh `/api/ps` sample
showing a CPU or partial-VRAM pin, including a co-resident embedder, raises one
`pin-vram-spill` incident through the existing alert engine. Fresh GPU telemetry
reporting no GPU uses the same host incident. The health tick
does not reload a model solely because of this diagnostic. The light-task
ladder excludes a spilled target model or a host with fresh empty GPU inventory
through its existing admission guards; healthy co-resident targets remain eligible.
Missing or stale evidence remains unknown, not a GPU failure. This incident
does not auto-resolve on silence: fresh full residency of every configured pin
records recovery evidence before resolution. Native service-unit failure
delivery remains instance configuration; this diagnostic does not install a
supervisor or modify a driver, pin, context or Modelfile.

Pin restore verification refuses observed CPU/partial residency. Older inventory
without byte measurements retains loading verification but reports
`gpuVerified: false`; `verified` alone does not prove full GPU residency.

Every task routes to its configured model and host. When that primary is
unavailable, a light task may answer with a different model on another host
instead of refusing. The ladder is instance configuration in the external env
file; it is empty by default, and Core then routes exactly as before.

```bash
AGENTX_TASK_FALLBACKS_JSON='{"quick_chat":[{"model":"gemma4:12b-it-qat","host":"tertiary"}],"nestor_answer_light":[{"model":"gemma4:12b-it-qat","host":"tertiary"},{"model":"gemma4:e4b","host":"secondary"}],"rag_query_expansion":[{"model":"gemma4:12b-it-qat","host":"tertiary"}]}'
AGENTX_TASK_FALLBACK_WAIT_MS=2000
```

Keep the value on one line. Here a quick chat, a short Nestor answer and RAG
query expansion fall back to the always-on `tertiary` host, and a short Nestor
answer tries `secondary` next.

- Keys are task types, values ordered `{ model, host }` fallbacks (at most
  four). `host` is a configured host ID: `primary`, `secondary`, `tertiary`
  with its `OLLAMA_HOST*` URL, or an additional ID from the inference host
  registry described below. Pin the fallback model on its host first.
- Only `quick_chat`, `buddy_reaction`, `nestor_answer_light`,
  `rag_query_expansion`, `rag_reranking`, `rag_compression`, `janitor_ai` and
  advisory `household_review`
  may degrade. `daily_operator` may have a ladder that only a principal-alias
  conversation reads (below). A ladder naming any other task, an unknown task or an
  unconfigured host is rejected as a whole at startup: Core logs
  `[TaskFallbackLadder] AGENTX_TASK_FALLBACKS_JSON rejected` with every
  problem, and no task degrades until the value is fixed.
- The primary counts as unavailable when its host is not configured or does
  not answer, a benchmark claim or session hold refuses it, runtime
  coordination blocks ordinary admission there, an UNKNOWN quarantine fences
  it, or it is busy: another inference admission is active on that host (the
  27B serves one request at a time). A busy, claimed or blocked primary is
  re-checked for up to `AGENTX_TASK_FALLBACK_WAIT_MS` (default 2000, at most
  10000) before the task degrades with reason `primary_busy`,
  `benchmark_claim` or `admission_blocked`. Strict tasks keep queueing.
- Each rung faces the same checks and must list the model among the host's
  installed models; the first rung that passes serves the request through the
  usual admission and claim guard. When no rung passes, the caller gets its
  usual busy or unavailable answer.
- A target that passed the probe but refuses before any output (claim, session
  hold, admission refusal, connection refused before the request was sent) is
  replaced once by the next rung (reason `dispatch_refused` from the primary).
  A request that reached the model, or that has started streaming, is never
  resent. This applies to `/api/inference/generate` and to Core inference for
  Household; the Playground chat uses the probe only.
- A degraded answer says so: `agentx_routing` and the `X-AgentX-Degraded*`
  headers on `/api/inference/generate`, `routing.degraded` on chat replies (the
  Playground badge shows "mode dégradé"), `routing.fallbackUsed` on household
  turns. Personal Nestor displays "mode dégradé". Family distinguishes a
  confirmed Guardian reply ("Gardien actif") from other model fallbacks
  ("Modèle de repli"). InferenceLog rows record `fallbackUsed` with a
  `task_fallback_<reason>` code, and the lane observability projection
  (`taskFallbacks`) counts ladder use since the last start. Hourly counters
  that survive a restart keep the rungs served, the ladders exhausted (no
  rung could serve) and the `/api/inference/generate` refusals at selection or
  admission, which write no InferenceLog row: `GET
  /api/analytics/inference/contention?window=24h|7d|30d|90d` returns their
  buckets and totals by task and code, kept as long as the inference logs.

A strict task never changes model, and never changes host unless the other
host has its model installed: the scheduler's placement away from the
configured host is verified first. While a benchmark claim holds the only host
with the model, `/api/inference/generate` answers 503
`NO_UNCLAIMED_OLLAMA_HOST` without dispatching. A claim, session hold or
runtime admission refusal met at dispatch answers with its own code
(`BENCHMARK_CLAIM_ACTIVE`, `HOST_SESSION_HOLD_BUSY`,
`RUNTIME_INFERENCE_ADMISSION_DENIED`, `RUNTIME_INFERENCE_RECOVERY_REQUIRED`).
The caller retries after the campaign or the hold.

The ladder is chosen before dispatch. `DEGRADED_FALLBACK=true` is separate:
one retry after a failed dispatch, normally of the same model on another host,
for three interactive lanes.

For scheduled OpenClaw tasks requiring the principal's actual answer, use a
[dedicated provider with workload waiting](../core/integrations/runtime-bridges/README.md#scheduled-work-on-the-principal-model).
The `x-agentx-workload-yield: wait` header allows a bounded wait for cooperative
release before dispatch. A reservation that persists returns 409. Keep this
provider separate from conversation providers that accept a busy message.

OpenClaw's conversation provider asks for an exact model rather than a task.
With `OPENCLAW_CONVERSATION_FALLBACK_TASK=nestor_answer_light` it borrows that
task's ladder; unset, it keeps its busy reply. Only turns carrying
`x-agentx-busy-reply: conversation` degrade; cron turns on the plain provider
keep their 409. Before dispatch the turn degrades when the primary is busy,
down, quarantined or spilled; a benchmark claim or blocked admission is first
asked to yield (at most 30 s with a fallback configured), and a refusal before
any output then moves the turn to a rung once. The degraded turn goes without
tools or thinking, its system prompt names the brain in use, its reply starts
with a one-line notice (`🪶 Cerveau léger (…)`), and it carries the
`X-AgentX-Degraded*` headers. Its InferenceLog row records `fallbackUsed` and
the `task_fallback_<reason>` code, like a ladder rung served by Core. When no
rung answers, the busy reply remains.

A conversation on the principal alias (`agentx-primary`) borrows the
`daily_operator` ladder instead, when the instance configures one, so Nestor's
main brain keeps answering while its host is held:

```bash
AGENTX_TASK_FALLBACKS_JSON='{…,"daily_operator":[{"model":"gemma4:12b-it-qat","host":"secondary"},{"model":"gemma4:12b-it-qat","host":"tertiary"}]}'
```

- Only OpenClaw turns carrying `x-agentx-busy-reply: conversation` read it.
  Task routing never degrades `daily_operator`. The gateway (`/api/llm/v1`),
  Pipeline (`agentx-pipeline`), cron turns on the plain provider and exact-model
  selections do not borrow this ladder. The gateway supports the separate
  [interactive conversation contract](#local-conversation-continuity).
- The principal degrades only when its host is held or unavailable: down,
  quarantined, VRAM-spilled, or refusing before any output because of a
  benchmark or Profiler claim, a workload admission or a recovery. A claim or
  workload is first asked to yield (30 s). A principal busy with another
  request is waited for, never replaced. Runtime maintenance holds every host,
  so it leaves no rung to answer.
- A rung needs its model pinned on its host with a context, besides the usual
  checks; an unpinned rung is skipped (`model_unpinned` in the ladder log).
  The turn runs with that pin's context (for example 32768 on `secondary`
  instead of the principal's): the principal `num_ctx` is dropped, never
  refused with `CONTEXT_POLICY_MISMATCH`. A conversation longer than that
  context is truncated by the fallback model.
- The degraded turn carries the same marks as above, plus
  `X-AgentX-Degraded-Primary-Host` / `-Actual-Host` (host IDs). Core logs
  `OpenClaw conversation served by a fallback brain` with both models, both
  hosts, the reason and the borrowed task.
- Without a `daily_operator` ladder, the principal alias keeps the borrow of
  `OPENCLAW_CONVERSATION_FALLBACK_TASK`, as before.

`OPENCLAW_CONVERSATION_NO_THINK_MODELS` lists conversation models that answer
without reasoning whatever thinking level the agent asks for, for example the
model of a spoken lane; the other models keep the level they were sent. When
several uses share one model, each use sets its own reasoning instead: a gateway
provider sending `x-agentx-think: off` or `on` decides for all its turns, over
that list (see `core/integrations/runtime-bridges/README.md`).

### Images in inference requests

`POST /api/inference/generate` accepts JSON bodies up to 32 MB, so callers can
send photos as they are (base64 adds a third to the file size). Every other
JSON route keeps its own limit; the product default is 5 MB.

Core shrinks each image in `messages[].images` whose longest side exceeds
`INFERENCE_IMAGE_MAX_SIDE` (default 2048 pixels; `0` turns it off) before the
request reaches Ollama. Vision models downsize their input anyway, so the
answer does not change, but transfer and model-side decoding get shorter.
JPEG stays JPEG (quality 90) and PNG stays PNG. Decoding runs in a worker
thread, about a second for a 12 MP photo, so other requests are not blocked.
The re-encoded image carries no EXIF; Ollama ignores EXIF orientation too.
An image Core cannot read (WebP, GIF, damaged data, more than 40 MP) or a
worker failure leaves the original untouched. The response header
`X-AgentX-Images-Resized: <resized>/<images>` and the routing trace
(`request.images`) report what happened. No image bytes are logged.

## Routing snapshot cache

The runtime bridges (OpenClaw model discovery, inspection and every model call;
Hermes model discovery and chat completions), the runtime configuration export,
`GET /api/consumers/v1/routing` reads one effective routing snapshot:
configured task routes, host preferences and per-task context and contract
evidence. Building it reads each routed host's `/api/tags`, its Benchmark host
profile and the registry entry, so Core shares one snapshot per option set.

```bash
AGENTX_ROUTING_SNAPSHOT_CACHE_MS=5000
AGENTX_ROUTING_SNAPSHOT_STALE_MS=300000
```

- Fresh window (`AGENTX_ROUTING_SNAPSHOT_CACHE_MS`, default 5000): callers
  share the snapshot. `0` rebuilds it on every call and turns the stale window
  off.
- Stale window (`AGENTX_ROUTING_SNAPSHOT_STALE_MS`, default 300000, counted
  from the build): past the fresh window, a caller gets the held snapshot at
  once while one background refresh replaces it for the next caller, so a model
  call does not wait for the build. A failed refresh keeps the held snapshot
  until it leaves the stale window; past it, callers wait for a build and
  receive its error. `0` makes every caller past the fresh window wait.
- The exact-artifact view (OpenClaw model discovery and inspection, the
  Pipeline model alias gate, the runtime configuration export) is never served
  stale: its qualification verdict is rebuilt once the fresh window is over.
- Concurrent callers share one build. A caller that disconnects leaves alone;
  a build callers wait for stops opening host reads once every one of them has
  left, and a failed or abandoned build is never kept.
- A router task override, an inference host registry change, a host preference
  update or delete, and a pin add, change, removal or clear discard the
  snapshot at once, fresh or stale: the next caller waits for a build and sees
  the write.
- Within the fresh window the exact artifact identity of a model on a host
  (catalog digest, host profile, registry entry) is resolved once, whatever the
  number of tasks routed to it.
- Fields that change without one of those writes can lag by up to the stale
  window on the views served stale: host status, loaded models (OpenClaw
  resident model discovery), the benchmark claim flag and context evidence.
  Admission, benchmark claims, session holds, busy checks and runtime
  coordination are read live on every inference and never come from the
  snapshot.

## Inference hosts

### Physical GPU admission

`AGENTX_RUNTIME_RESOURCES_JSON` optionally maps private physical GPU identities
to consumer endpoint URLs. Keep the actual inventory in the external instance
env file; the Configuration view hides its value. A generic example is:

```json
[{"id":"gpu-a","endpoints":["http://gpu-a:11434","http://gpu-alias:11435"]}]
```

Each identity describes one physical device, independently of an IP address or
port. Include every managed endpoint that uses that GPU; an endpoint using
several GPUs appears in each device's list. Leave CPU-only endpoints unmapped.
Endpoints are HTTP(S) origins without credentials, paths or query strings.
Unset or an empty array retains endpoint-only coordination. Invalid entries
refuse inference and workload admission as a whole.

Core stores the derived resource IDs on each admission. Distinct endpoints
sharing a device cannot acquire concurrent inference, even for the same model.
A workload reserves both its endpoints and their physical devices; its own
inference still requires its exact endpoint-bound proof. A yielded workload
admits ordinary inference only on its listed endpoints. Unrelated GPUs and
unmapped CPU endpoints keep their existing admission rules.

Configure or change this map only after all inference and workload admissions
have settled. A fingerprint in the same Mongo admission command prevents a
new mapping from bypassing held legacy or UNKNOWN admissions. Until those
owners release or reconcile, new dispatch refuses with
`runtime_resource_configuration_changed`; exact heartbeat, release and recovery
remain available. Do not remove admission records to activate a new map.
`GET /api/nerve-center/runtime-coordination/active` reports configuration validity,
whether a change is blocked, and the stored resource IDs on held admissions.

This mapping coordinates participating Core consumers. Listing a speech peer,
game or other application does not make it participate or prove that its CUDA
allocations were freed. Speech compute drain, backup readiness and physical
GPU release require their own adapter and qualification under
[#342](https://github.com/WindriderQc/AgentX/issues/342).

Ordinary Core inference requires a stable Ollama version of at least 0.30.10.
Before dispatch, Core reads `/api/version` with a five-second bound; missing,
malformed, prerelease or older evidence returns
`INFERENCE_CONTEXT_POLICY_UNAVAILABLE` (503). Chat and generation send
`truncate: false` and `shift: false`; embeddings send `truncate: false`. Input
and history are preserved for the runtime to accept or explicitly reject.
Configured `num_ctx`, output limits, model artifacts and pin preferences stay
under their existing authority. Disabling context shifting can reload an
already resident runner, so qualify startup latency on the instance. A direct
lane does not opt out. Benchmark/Profiler probes require an exact Core workload
reservation to retain their boundary-testing behavior.

A version refusal happens before admission. An opted-in conversation may
proceed to the next eligible host. The refused host gets no generation or
automatic retry. An explicitly uncertain result still stops the turn.

Core rejects downstream builds by default. After checking the build's source,
verifying both overflow controls and confirming the installed binary, an
operator can set `AGENTX_OLLAMA_QUALIFIED_BUILDS_JSON` on Core. Use a JSON
object mapping each exact runtime URL without a trailing slash to its full
version, for example `{"http://inference.local:11434":"0.31.5+transport.42"}`.
The value must be a qualified stable version with build metadata. The minimum
version, input preservation and refusal flags still apply. Missing evidence,
a changed build or host, a prerelease or malformed configuration cannot qualify
a downstream build. Remove the entry when replacing that binary and reassess
any replacement. The version check alone cannot attest a binary's contents.

Resident pin warmups, session warmups, model starts, pin speed checks and
watchdog probes/restores carry the same refusal flags. This keeps periodic
maintenance from reloading the runner merely to re-enable context shifting.

Every Ollama endpoint Core may use is a host. `OLLAMA_HOST` (and the optional
`OLLAMA_HOST_2`, `OLLAMA_HOST_3`) bootstrap the first hosts under the keys
`primary`, `secondary` and `tertiary`. Every further endpoint is registered from
the Nerve Center **Inference endpoints** section, without a count limit, and is
stored in Core's `inference_hosts` collection. Core loads the registry at
startup, before routing, so a registered host is accepted wherever a
configured host is: host allowlists, pins, task routing and the light-task
fallback ladder use its id.

A host is one endpoint, not one machine. A machine that runs a GPU Ollama on
11434 and a CPU Ollama on 11435 has two hosts. `OLLAMA_HOST_VRAM_MAP` accepts
`host:port=MiB` entries, and a port-qualified entry wins over a bare `host=MiB`.

Each host declares a residency:

- `gpu` (default): every pin must be wholly in VRAM. A CPU or partial
  placement is a `pin-vram-spill` incident and the ladder skips that model.
- `cpu`: every pin must have no VRAM share. A pin found in VRAM raises the same
  incident with failure code `cpu_host_uses_vram`, which means the instance
  still sees a GPU. An empty GPU inventory is expected and never degrades it.
  A partial placement is refused on both.

`maxInflight` caps the requests Core sends to the host at once per model
(default: `GATE_MAX_INFLIGHT`). Registering a CPU host sets it to 1, so further
requests wait in Core's host gate instead of inside Ollama. Strict tasks keep
waiting; light tasks may still take the ladder.

The API is `GET|POST /api/nerve-center/inference-hosts` and
`PATCH|DELETE /api/nerve-center/inference-hosts/<id>`. A new host needs a
lowercase id, a private-network or loopback address without path, and a
residency; Core probes `/api/version` and registers the host even when it does
not answer, saying so. `PATCH` on `primary`, `secondary` or `tertiary` stores a
name, residency or limit for that configuration file host. The address of a
registered host does not change: remove it and add it again. Removal requires
`REMOVE HOST <id>` confirmation and is refused while the host has pins or a
task routes to it. Human Nerve Center changes use LAN access without identity
verification; confirmations and runtime admission rules remain required.

A CPU instance is a second Ollama service on the same machine, outside AgentX.
A generic systemd unit for it:

```ini
[Service]
User=ollama
Environment=OLLAMA_HOST=0.0.0.0:11435
Environment=CUDA_VISIBLE_DEVICES=
Environment=OLLAMA_VULKAN=0
Environment=OLLAMA_MAX_LOADED_MODELS=1
Environment=OLLAMA_NUM_PARALLEL=1
Environment=OLLAMA_KEEP_ALIVE=-1
ExecStart=/usr/local/bin/ollama serve
CPUQuota=600%
Nice=10
IOSchedulingClass=idle
MemoryMax=24G
```

Set `OLLAMA_MODELS` as well when the GPU instance keeps its store outside the
default path, so both instances read the same models. `CPUQuota` leaves cores
to whatever else the machine runs.

`AGENTX_OLLAMA_MODEL_STORES_JSON` optionally tells Core which endpoints read
one model store; nothing an endpoint answers proves it. Keep the actual
inventory in the external instance env file; the Configuration view hides its
value. A generic example, one store read by two instances and one read by a
single instance:

```json
[{"id":"store-a","endpoints":["http://gpu-a:11434","http://gpu-a:11435"]},
 {"id":"store-b","endpoints":["http://gpu-b:11434"]}]
```

Each row is one directory of models. List every managed endpoint that reads
it, a second URL of the same instance included; an endpoint belongs to one
store. Endpoints take the same form as in the GPU map. A pull or a delete on
a listed endpoint then takes a host lease over the endpoints of its store
instead of global maintenance, so the other hosts keep serving while it runs
and after an outcome that does not verify. An endpoint no row names keeps
global maintenance, as does every endpoint while the variable is unset. An
invalid value, or an endpoint named in two stores, refuses every pull and
delete before dispatch with `ollama_model_store_configuration_invalid` (409);
loads and unloads do not read it. Like any host lease, this one is refused
while the GPU map is invalid or changed under held admissions.
`GET /api/nerve-center/runtime-coordination/active` reports under `modelStores`
whether the declaration is set and valid and how many stores it names. Core
cannot detect a row that leaves out an endpoint reading the same directory:
that endpoint would stay open during a pull or a delete there.

A CPU brain, from nothing to work:

1. Start the instance and pull a model there. Generation speed follows memory
   bandwidth divided by active weights, so prefer a mixture-of-experts model
   with few active parameters; a dense model of the same size is several times
   slower.
2. Add the host in the Nerve Center, section "Inference endpoints", with residency
   CPU.
3. Pin the model on it with its context and **CPU threads** (at most the cores
   `CPUQuota` allows). The threads are not optional: every request and every
   health probe reuses the pin's context and threads, and a pin without them
   lets callers load the model with different options, which reloads it each
   time. Through the API, `PUT .../pin` only names the model; `PATCH .../pin`
   with `{model, contextSize, numThread}` sets the rest.
4. Route background tasks to it in the routing table. They stay on that host.
5. Read the journal of the instance for `starting llama-server`: after the
   first load there should be none.

What suits it: one short request at a time whose answer nothing waits on (a
watch report, an advisory, a classification). What does not: agent turns, whose
prompts take minutes to read at a few dozen tokens per second, and judgment
tasks the smaller model does differently. Before moving such a task, send the
same prompts to both models and read where they differ.

In the `full` profile Benchmark reads the registry from Core every 30 seconds,
so a registered host becomes a Profiler and benchmark target with its residency. On a CPU host the
Profiler proves a measurement with no VRAM share instead of a full one, and its
context probe stops at `CONTEXT_PROBE_CPU_MAX_CTX` (default 32768) with a
per-step timeout of `CONTEXT_PROBE_CPU_TIMEOUT_MS` (default 20 minutes): CPU
prefill takes minutes. CPU context probes measure the ascending ladder before
trying a larger context that was already resident, so an early timeout does
not precede every lower-context measurement. Every other Profiler request on a
CPU host (throughput,
generation stability, prefill/decode matrix, thinking) waits at least as long,
so a 512-token answer at a few tokens per second is not cut at the GPU-sized
`testTimeoutSec` and left without a terminal receipt. A probe unloads models only on its own Ollama instance,
so profiling the CPU instance leaves the machine's GPU pins resident.
The Profiler's thinking probe classes each model and host. `disallowed` is
kept for a model that stops with reasoning and no visible answer. A probe cut
off by its output cap while still reasoning is retried at 2,048 tokens (4,096
for the reasoning puzzle); still cut off, it reads `unknown`, since the budget
did not decide. A model that answers, then reaches the cap while reasoning,
reads `metered`. Core lets a qualified `metered` or `on` model think on
reasoning tasks (`deep_reasoning`, `analysis`); profiles from before this
classification (`profileVersion` below 3) are flagged in preflight until
re-profiled.
Leaderboard rows carry their host's residency (`local · CPU`), and
`GET /api/benchmark/generalist-leaderboard?residency=cpu|gpu` keeps one kind;
rank CPU and GPU runs with `axis=quality`, since the composite axis penalises
latency.

`benchmark/scripts/repo-coding-qualification.js --dry-run` verifies authored
repository fixtures using golden diffs without inference. A live run selects
`--models`, `--host`, `--core`, `--tasks`, `--attempts` and an external `--out`
directory. `CORE_URL` must match the selected Core and the Benchmark service's
existing credentials/database configuration must be available. The runner owns a
managed workload, an exact host claim and renewable heartbeats; `--claim-id`,
when supplied, names this new owned campaign rather than another process's claim.
Every attempt resolves its frozen artifact and uses Core's durable inference
admission. A lost or nonterminal response stops the matrix and retains authority
for reconciliation. A completed run restores the host before releasing admission.
Responses and run records retain effective model, tokens, seeds and contracts,
including contract failures. Output reports stay outside Git.

Tool-call reliability is separate product evidence: the profiler evidence route
matches exact model/host/digest/runtime and the canonical tool fixture. Repeated
campaigns persist each repetition and finalize supported, qualified or failed
states; missing, stale or interrupted evidence cannot qualify an artifact. A
single repository fixture attempt does not publish a tool qualification.

### Collaboration evaluation

`npm run evaluate:collaboration --prefix benchmark -- --plan` sizes a paired
comparison of solo, independent, Council and note-board strategies.
`--dry-run` verifies the references without model calls or database writes.
The [collaboration protocol](../benchmark/docs/collaboration.md) describes
the suites, isolated verifier, interpretation, queue dispatch and recovery
under the original request ID. The owner can [stop a collaboration run](../benchmark/docs/collaboration.md#owner-stop-and-resume)
from the Benchmark shell with `node scripts/collaboration-evaluation.js --stop --request-id "$QUEUE_REQUEST_ID"`.
Check `--status` for confirmed release. Resuming complete paired trials requires
a new approved dispatch. Read the journal summary from **Measure collaboration** in Benchmark.

### Paired artifact comparison

`POST /api/benchmark/comparison/paired` compares two artifacts prompt by
prompt, for example one model at Q8 on two GPUs and at Q4 on one. The body
names two arms, `a` and `b`, each `{ batch_id, model, host? }`. It also takes an
optional `categories` list and an optional `bootstrap` (`iterations` 200–20000,
default 2000; `seed`, default 1).

- **Pairing.** Results pair on the catalog prompt they ran. When both rows carry
  a prompt fingerprint, it must match, so an edited prompt never pairs. The
  repeats of a prompt are averaged inside an arm. Controlled sampling defaults
  to `seed_policy: repeat_index_v1`: repeat zero uses the base seed, then each
  repeat increments it modulo 2^32. Both contenders use the same index policy.
  `fixed` retains same-seed diagnostics; production sampling omits seed overrides.
  The policy and base seed enter the cohort, while the repeat index does not.
  A campaign freezes the complete candidate set, including each digest, runtime
  and effective context/output budget. Both arms in that campaign share its
  cohort; replacing a tag's installed artifact or changing its context creates
  another cohort. For separate cohorts the comparison checks the saved judge
  and generation settings and the effective requests on shared prompts.
- **Overall and per category.** The response gives `B − A` in points (0–100)
  with a paired t interval and a seeded bootstrap interval; `significant` means
  the bootstrap interval excludes zero. `minimumDetectableDelta` is the smallest
  difference these prompts would detect at 5 % and 80 % power. It is an
  approximation that shows what the current catalog can resolve.
- **Spread and pairing counts.** Each arm reports `repeatSpread`, how much a
  prompt's score moves between repeats. The response also counts the prompts
  only one arm ran and those left out because they changed.
- **Authority.** `comparability.authoritative` is false when any of these holds:
  - the scorer versions are incompatible or the saved evidence cannot establish
    a common comparison contract;
  - a judge is one of the contenders (`self`), or shares their model family
    by name (`same_family`).

  Results scored by executed tests or deterministic checks have no judge.

To know a model's run-to-run noise, compare two batches of the same artifact;
the response says so (`sameArtifact`). `POST /api/benchmark/regression/compare`
keeps comparing batches of the same model and host.

### Output token budget

Core's default output reserve is configurable with
`AGENTX_DEFAULT_MAX_OUTPUT_TOKENS` (4,096 when unset). A resolved context window
bounds this default to one quarter of the window, with the existing minimum
reserve of 256 tokens. Explicit caller budgets take priority and remain bounded
by the full context window. The inference contract reports the effective reserve,
the configured default and its source in `contextBudget.output`; an invalid
setting produces a contract warning and uses 4,096. The Configuration view
also lists this setting. Change the instance env file and recreate Core to apply
it; this setting does not qualify a model or alter its measured context.

A batch's response budget is the most a candidate may generate, reasoning
included. When the launch sets `execution_config.response_max_tokens`, that value
applies. When it sets none, each candidate gets the documented default (32,000),
limited to half of its frozen context window so the other half stays for the
prompt, and never lower than the reserve Core chose. The plan's
`execution_config` names the rule (`response_budget_rule`). Each candidate of
the frozen campaign records its budget and where it came from
(`num_predict_source`). Preflight (`POST /api/benchmark/preflight` and the
launch's own preflight) lists the same per candidate before the launch, in
`checks.budgets.candidates`: the window (`num_ctx`), the budget
(`num_predict`), its source and the room left for the prompt
(`input_tokens`), resolved from Core's contract as the launch resolves them. A
candidate whose contract does not resolve is listed with its error and
`error_code`, as a warning. One case is an issue that blocks instead: a window
no profile verifies (`CONTEXT_NOT_VERIFIED`), which the launch refuses when it
freezes the contract; preflight gives the same message first.
`checks.budgets.judge` gives the window the judge reads (`num_ctx`: the
launch's `judge_config.num_ctx`, else the judge model's frozen window) and,
under `categories`, what each selected prompt category requires of it:

- **Window.** `window_needed` adds the category's longest selected prompt
  (task, expected and reference answers and criteria, about four characters a
  token), 512 tokens for the question and its format, the longest candidate
  budget and the judge's own `num_predict`. `fits` compares it with the judge's
  window: a judge input Core would have to truncate leaves that row unscored.
- **Reasoning.** `math` and `reasoning` recommend a judge that reasons
  (`judge_config.think: true`), since their questions ask it to check every
  step and calculation; the other categories do not need it.
- **Validation.** From the judge's qualifying accuracy calibration
  (`POST /api/benchmark/judge/calibrate-accuracy`), the reference cases of the
  category the judge graded, their mean absolute deviation from the reference
  grades and any identity or attention failure among them: `validated`
  (deviation at most 1.5, no failure), `failed`, `no_reference_cases` (the
  calibration record holds no judged case of that category) or `unvalidated`
  (no qualifying calibration). A case settled without the judge (a
  deterministic check, a quick match or executed tests) does not count;
  `settled` gives their number. The reference set covers every catalog
  category.

Each unmet requirement is one line of `warnings`, naming the categories.
These are warnings: they never block a launch, and the catalog is not
lowered for a judge that does not meet them.

`POST /api/benchmark/judge/calibrate-accuracy` freezes the judge's resolved
context and exact installed identity before scoring. To qualify an existing
pin, select its host and installed model and let Core resolve the window.
Compare the returned `judge_config` with the pin. A full run retains that
snapshot in its qualification record. Each saved case includes judge prompts and raw responses,
per-question answers, dimension scores, caps, secondary bounds, language gates
and attention evidence. `GET /api/benchmark/judge/qualifications/:id` returns
these diagnostics; the summary list omits them. Older records may have no raw
evidence. Identity drift or workload cancellation stops the run.

For a diagnostic, select a strict subset of `case_ids` from
`benchmark/data/judge-calibration-set.json`. Partial coverage produces
`diagnostic: true`, `valid: false` and a skipped `qualification_record`.
It cannot publish or withdraw a qualification. Omitting `case_ids` or
including every reference case allows a full assessment, even with explicit
settings such as `num_ctx`, `num_predict`, `timeout` (milliseconds) or `think`.
Read the stored record and its current assessment in
`GET /api/benchmark/judge/qualifications`. The exact judge artifact, runtime,
settings, scorer version and reference set must match.

Selection, qualification and independence are separate checks. A per-host
default applies to new batches that leave the judge model unspecified.
An explicit judge in a saved plan takes precedence. A qualified judge can
still rate itself or a model of the same family. The leaderboard flags
such comparisons as non-independent. Use another family for an independent
comparison when the selected score depends on the judge.

Batches launched before this rule ran under Core's default output reserve
(at most 4,096 tokens), which cut long reasoning. They keep their own quality
cohort, so the leaderboard does not mix the two.

A new batch freezes its Ollama judge's context (including an automatic pin),
exact installed digest and Core runtime fingerprint before it is saved. Missing
identity or context refuses the launch; a stale performance profile alone does
not. Secondary judges and the tiebreaker are frozen too. Quality cohort v4
includes their settings and escalation policy. Frozen calls keep their chosen
output budget after a length stop; incomplete output cannot supply a score.
Each normalized verdict must
return the same artifact, runtime and window through Core, otherwise it cannot
supply a score. Frozen judge calls request `includeArtifactIdentity: true`,
so Core resolves and returns identity even without mandatory performance
qualification. Benchmark verifies that reply without a separate contract request
per verdict. It is contract evidence, not a resident-runtime receipt or a measure of
judge accuracy. Historical rows retain their stored cohorts. A standalone
re-judge freezes its runtime before warmup; a partial run moves only the judged
rows and independent deterministic/executable scores into its new cohort.

A response that reaches its generation budget while hidden reasoning is present
records `truncation.thinking_budget_exhausted`. This observation alone does not
prove runaway reasoning. The incomplete response stays excluded from automatic
ranking, and its visible answer and hidden reasoning remain available for review.
Historical `thinking_runaway` flags remain stored; new token-cap observations
do not set that flag. Paired thinking reports count the two separately.

No judge size is assumed. A launch keeps the operator’s integer output budget
and deadline, including values above the former 32,768-token and 30-minute
ceilings. Values above the usual 4,096 tokens and 120 seconds are kept as chosen,
and the launch result lists what they cost in `data.warnings`. Output budgets
must be safe integers of at least 100; deadlines must be at least 5,000 ms and
at most 2,147,483,647 ms, because Node turns a larger timer into a 1 ms delay.

Benchmark batches send their configured `per_test_timeout_ms` to Core as
`timeoutMs`, so Core's non-streamed Ollama attempt uses the same budget instead
of the default `INFERENCE_FETCH_TIMEOUT_MS` (10 minutes). The monolithic,
reference and decomposed judge paths also send their configured
`judge_config.timeout` to Core. Core accepts this override only from the
Benchmark direct lane with workload admission proof, as a positive integer
within Node’s 2,147,483,647 ms timer limit. Benchmark's own timer covers its HTTP
request through response-body consumption, including time spent before Core
dispatches to Ollama. A disconnect still cancels the upstream request.
Other callers retain Core's configured default. A timeout alone does not prove
runtime terminality or authorize release of an uncertain claim.

Point `OLLAMA_MODELS` at the machine's existing store to reuse downloaded
models. On CPU, generation speed follows memory bandwidth divided by active
weights: prefer mixture-of-experts models with few active parameters. One CPU
instance serves one request at a time; a second parallel request adds no
throughput.

### Runtime topology modes

`AGENTX_RUNTIME_TOPOLOGY_JSON` optionally declares the modes a GPU host group
can run in (#360). One example: two single-GPU lanes for daily work, or one
endpoint pooling both GPUs for large models and long contexts. Keep the actual
declaration in the external instance env file; the Configuration view hides
its value. A generic example:

```json
{"groups":[{"id":"dual-gpu","label":"Dual GPU host","modes":[
  {"id":"lanes","label":"Two lanes","endpoints":[
    {"url":"http://gpu-host:11437","role":"conversation"},
    {"url":"http://gpu-host:11438","role":"background"}]},
  {"id":"pooled","label":"Pooled","endpoints":[
    {"url":"http://gpu-host:11434","role":"pooled"}]}]}]}
```

- **Roles.** A role is `conversation`, `background` or `pooled`. A mode gives
  each role to at most one endpoint, and an endpoint belongs to one group.
- **Endpoints.** Each endpoint is an HTTP(S) origin, as in the physical GPU map.
  Register it as an inference host and pin its model, with its context, as
  usual.
- **Limits.** Up to 8 groups, 6 modes per group and 8 endpoints per mode.
  Labels default to ids.

`GET /api/nerve-center/runtime-topology` and the Nerve Center **Runtime mode**
card (the mode icon on the machine card that hosts the principal model) show,
for each declared mode:

- each endpoint, with its role;
- whether it is a registered host;
- the physical GPUs it maps to;
- its pins;
- whether those pins are resident now.

**Mode status.**
- **Active**: every endpoint of the mode is registered, reachable and has all
  its pins loaded.
- **Partly running**: some endpoints are ready, but not all.
- **Inactive**: no endpoint of the mode is ready.

**Group status.** A group has an active mode only when exactly one mode is
active. If several are, it reads "conflict"; if one is half started, it reads
"transitional".

Declaring modes changes no route, pin or admission. Moving a group to another
mode is a switch (below). An invalid declaration is reported as invalid
without its content.

#### Routing by role

A task route may name a **role** instead of a host (#360, phase 2). The route
then follows whichever endpoint serves that role in its group's active mode.

- **Saving.** A route sets either `host` (with `model`) or `role`, never both.
  A role route names no model: it uses the **first pin** of the resolved
  endpoint, because the host pin owns what its host loads. Add `group` only
  when more than one group is declared. Saving a role route needs a valid
  declaration. In the Nerve Center routing editor, the host list then also
  offers "Role: conversation / background / pooled". The row shows the
  endpoint the role resolves to, or why it does not.
- **Resolution.** Core observes the topology at most every 5 seconds and shares
  that observation between requests, so a request does not read `/api/ps` itself.
  A role route bypasses the scheduler, the same-model host preference and any
  fallback ladder: only the active mode moves it.
- **Unresolved role.** If the role has no endpoint now, the request is refused
  with HTTP 503 and `code: TOPOLOGY_ROLE_UNRESOLVED`. `data.reason` is one of:
  - `transitional`, `none_active`, `conflict`: the group has no single active mode;
  - `role_not_in_active_mode`: the active mode has no endpoint with that role;
  - `endpoint_has_no_pin`: the endpoint has no pin;
  - `topology_not_declared`, `topology_invalid`, `topology_unavailable`,
    `unknown_group` or `group_required`: the declaration is missing, invalid,
    unreadable, or does not name the route's group.

  Nothing falls back to another host or model.
- **Lane overflow.** Before dispatch, Core compares the estimated input tokens
  plus the output budget (`contextBudget.output.reservedTokens`) with the
  resolved pin's `contextSize`. Fitting exactly is allowed. If the request is
  larger, it is refused with HTTP 413 and `code: LANE_CONTEXT_EXCEEDED`.
  `data` carries `estimatedInputTokens`, `outputBudget`, `laneContext`, `role`,
  `mode` and a `suggestion`: `queue_for_pooled` for a lane, `reduce_input` for
  the pooled role. Nothing is truncated. The refusal is logged with the
  topology evidence, so the Nerve Center routing log and failure summaries show
  it. Host routes are never checked this way.
- **Principal alias.** When the principal route (`daily_operator`) names a
  role, `agentx-primary` follows that role. For `conversation`, the alias uses
  the pooled pin when the active mode has no conversation role. An unresolved
  role refuses the alias with `PRINCIPAL_MODEL_UNAVAILABLE` and the reason.
  Both runtime bridges retain the resolved role's lane context and refuse
  overflow before dispatch. OpenClaw does not borrow a conversation fallback
  for a role-routed alias. Discovery and runtime exports use its resolved
  endpoint, including the pooled pin.
  While the principal route names a host, the alias behaves as before. The
  Standard/Abliterated choice stays separate from the role.

Without a declared topology, or without any route naming a role, routing is
unchanged: no topology read, the same route shapes and the same routing
configuration version.

#### Host actuator

A mode switch changes which runtime services run on the GPU host. Core has no
shell there. Instead, a small actuator on the host
(`integrations/topology-actuator/`) accepts four commands and nothing else (#360,
phase 3):

- `status`: which declared units run, the mode they form, the last confirmed
  mode, the safety timer and memory per GPU;
- `activate <mode>`: stop the other modes' units, wait until the mode's GPUs
  are free, start its units and wait until each endpoint answers;
- `confirm`: Core has verified the new mode; cancel the safety timer and make
  the mode the one that starts at boot;
- `rollback`: return to the last confirmed mode.

Each call returns one JSON receipt (`agentx.runtime-topology-actuation/v1`)
with the request id, both modes, the units stopped and started, the GPUs,
timings, the outcome and the safety timer state.

- **Safety timer.** `activate` arms a systemd timer before it stops anything.
  Without `confirm` within the configured bound (20 minutes by default), the
  timer rolls back to the last confirmed mode. Boot enablement changes only on
  `confirm`, so a reboot during a switch comes back in the confirmed mode.
- **Failures.** A failed `activate` restores the previous mode at once. A lost
  answer is read back with `status --request-id`; repeating a command with the
  same id returns its stored receipt and never acts twice.
- **Configuration.** The mode → units map belongs to the instance: a root-owned
  JSON file on the host and the systemd units it names. The actuator holds no
  host, port or model. A unit the map does not list, such as a CPU Ollama, is
  never touched.
- **Transport.** Core runs in a container, usually on another machine, and
  already reaches remote hosts over SSH. The actuator is reached the same way,
  with a dedicated key whose `authorized_keys` entry is
  `restrict,from="<core host>",command="…/ssh-entry.sh"`. The entry passes the
  client's command to the actuator through one `sudo` rule, and the actuator
  checks it against its grammar. This adds no listening port and no secret
  beside the key, and the pinned host key identifies the machine. A loopback
  HTTP agent would need its own port, token, and TLS or a tunnel to be
  reachable from the Core container.

Installation, the configuration fields, exit codes and the full receipt are in
the integration's README. Installing the actuator and its units is an operator
change on the GPU host; the unit tests use a fake systemd and do not qualify
it.

#### Switching modes

A switch moves a group from its active mode to another declared mode (#360,
phase 4). Core runs it as a workload with a durable record, so the host never
runs two modes at once and an interrupted switch ends in a known state.

`POST /api/nerve-center/runtime-topology/switch` with
`{ "groupId", "targetMode", "expectedActiveMode", "requestId" }` returns 202 and
the record. `GET /api/nerve-center/runtime-topology/switch/<requestId>` reads
it, and `GET …/runtime-topology/switches?groupId=` lists the latest. The
request id makes the call idempotent: after a lost answer, read the same id;
never send a second switch.

**States.** Each transition is stored with its time.

1. **requested**: the request passed its checks (below).
2. **draining**: Core takes a host-scoped maintenance lease over every
   endpoint of the group, in both modes, with the purpose `topology-switch`.
   It is granted only when nothing runs there.
   - A Benchmark claim, a workload or another maintenance lease refuses the
     switch at once. Core never takes over another owner's hold.
   - Running inferences and session holds are waited for, up to 5 minutes.
   - While the lease is held, inference there is refused with
     `RUNTIME_INFERENCE_ADMISSION_DENIED` and cause
     `topology_switch_in_progress`. Role routes of the group answer
     `TOPOLOGY_ROLE_UNRESOLVED` with reason `topology_switch_in_progress`.
3. **actuating**: Core calls the host actuator, `activate <targetMode>`, with
   the switch's request id, and keeps the receipt. The actuator arms its safety
   timer before stopping anything.
4. **loading**: Core warms each target endpoint's pins through the pin
   service, under the lease.
5. **verifying**: the target must be the group's only active mode. Every pin
   must be fully on GPU at exactly its pinned context. One short inference must
   answer on each endpoint's first pin, sent directly with Core's runner
   settings (no truncation, no context shift, the pin's context and
   keep-alive). Pin drift must be `ok`; `partial`, where a source such as
   OpenClaw was not checked, is accepted and recorded. Core polls for up to
   4 minutes. The record also notes, per endpoint, whether its pin is covered
   by the Profiler's verified context for that artifact (`verification.context`:
   `verified`, `exceeds_verified` or `unverified`). This is evidence, not a
   gate: a new lane has no profile until the Profiler measures it in that mode.
6. **active**: Core confirms to the actuator, which cancels its safety timer
   and moves boot enablement. The group's intended mode changes, and the lease
   is released.

**Failures.**
- **Before actuation**, a refusal changes nothing: the switch ends `refused`
  with its reason and, for a busy host, the blockers. This includes a drain
  timeout, an actuator refusal, or an actuator that was never reached.
- **After actuation**, a load, verify, smoke or drift failure goes to
  `rolling_back`. The actuator returns to the previous mode, Core restores and
  verifies that mode's pins, then releases the lease: `rolled_back`. An
  actuator failure that the actuator restored itself also ends `rolled_back`.
- **Uncertain.** When Core cannot establish what happened, the switch ends
  `uncertain`. Examples: an actuator answer lost and unreadable by id, a
  confirmation lost, a failed rollback, an unverified restore, or Core
  restarting mid-switch. Core then marks the lease UNKNOWN through the existing
  maintenance recovery, so the group stays fenced, and it never retries.
- **Alerts.** `rolled_back` and `uncertain` raise the `topology-switch-failure`
  alert. An uncertain switch also raises the usual quarantine alert.

**Recovering an uncertain switch.**
1. Read the switch record and the actuator's `status --request-id <id>`.
2. Bring the host to one known mode: with the actuator's `rollback`, or by
   waiting for its safety timer.
3. `POST /api/nerve-center/runtime-topology/switch/<requestId>/recover` with
   `{ "confirmation": "MAINTENANCE_SIDE_EFFECTS_VERIFIED_OR_ROLLED_BACK" }`.
   - **Checks.** Core reads the actuator status: it must report one declared
     mode running and confirmed, with nothing pending. Otherwise the request is
     refused with `TOPOLOGY_HOST_NOT_SETTLED`.
   - **Effect.** Core recovers the quarantined lease through the native
     maintenance recovery, as the lease's owner, and records the running mode
     as the group's intended mode.
   - **Why this route.** The generic `…/maintenance-leases/<leaseId>/recover`
     cannot name the switch's owner.

Until then, a new switch for that group is refused with
`TOPOLOGY_SWITCH_UNCERTAIN`.

**Checks before a switch starts.** Each failed check refuses the request
without touching anything.
- The group and mode are declared.
- The group has an actuator in `AGENTX_TOPOLOGY_ACTUATORS_JSON`.
- No other switch of the group is open, and the last one did not end uncertain
  with its lease still held.
- The group has exactly one active mode, equal to `expectedActiveMode` when one
  is given.
- **Every endpoint of every mode is a registered inference host with a pin,
  and is in `AGENTX_RUNTIME_RESOURCES_JSON`.** The lease fences physical GPUs,
  so an endpoint missing from the map cannot be drained. Change the map only
  when no admission is held (see "Physical GPU admission").

A target that is already active is recorded as `active` with reason
`already_active`, and nothing runs.

**The actuator target.** `AGENTX_TOPOLOGY_ACTUATORS_JSON` names, per group, the
SSH target, the key and the `known_hosts` file, all private and mounted
read-only into the Core container:
`{"<group>": {"sshTarget": "user@host", "keyPath": "/run/…/id_ed25519", "knownHostsPath": "/run/…/known_hosts"}}`.
Core always checks the host key and uses only that key. Optional `port` and
`timeoutsMs` (`status`, `activate`, `confirm`, `rollback`) are accepted.

**The Nerve Center control.** The mode icon opens the **Runtime mode** card.
It lists each group's modes with the running one lit; when the group has an
actuator, a parked mode can be picked.
- **Confirmation.** Picking a mode asks for a typed confirmation
  (`SWITCH <group> TO <mode>`), because the switch drains the group.
- **Progress.** The card then follows the switch through its states, with
  the reason for any wait or refusal, and the icon pulses until it ends. Its
  folded **Last switch and endpoints** then keeps the last switch receipt
  (residency, the test answer, pin drift and the duration) and each mode's
  endpoints.
- **Read-only.** Reading the card never calls the actuator, so it stays
  readable when the actuator is unreachable.
- **Separate choice.** The icon sits beside the Standard/Abliterated choice and
  is independent of it.

**Pooled windows.** For planned heavy work, a `topology` request on the
heavy-work queue switches a group for its slot and returns it afterwards, with
the requests that need that mode reserved inside the window. The overflow
refusal `LANE_CONTEXT_EXCEEDED` names the next planned pooled window
(`data.nextPooledWindow`). See "Topology windows" in
[the heavy-work queue](HEAVY_WORK_QUEUE.md). Nothing switches automatically on
a single request.

**Context everywhere.** The context a runtime is told comes from what the
lane holds: the pin, never more, and never more than the Profiler verified for
that artifact on that endpoint.
- **The runtime configuration export.** It advertises the pin, or the verified
  context when the pin exceeds it (`contextSource: profiler_verified`). It
  never advertises a larger verified maximum.
- **OpenClaw.** Its model entries may declare *less* than the lane holds:
  that is safe in every topology mode, and pin drift reports it as `narrower`.
  More than the lane holds, or no value at all, is drift: OpenClaw would size
  its history past the lane, or fall back to its own default. Every provider
  routed through Core that lists the model is checked.
  Specialist catalog entries proposed by the export need not be installed
  when no configured agent, default, fallback or guarded dispatch references
  them. Their absence is not drift when the principal alias moves to a lane
  while specialist task routes remain fixed. Referenced entries remain required;
  installed entries still receive the context checks even when unused.
- **One value for both modes.** For a group that switches modes, give OpenClaw
  the smallest verified context of its modes, once. Nothing then changes in
  OpenClaw at a switch. OpenClaw applies model changes live, mid-session, so
  changing it at each switch could cut a running conversation.

**Parked hosts.** The endpoints of a group's inactive modes are stopped on
purpose: they are *parked*, not down. During a switch, every endpoint of the
group is parked until it ends.
- **The intended mode** is the target of the last completed switch, or the
  mode first observed active, stored in `runtime_topology_intents`. A crash of
  the intended mode is not a switch: its endpoints keep their alerts.
- **What stays quiet.** The pin reconciler, startup warm-up, pin restore, the
  watchdog, GPU health, telemetry polling, router host health, the ecosystem
  summary, model registry discovery, model inventories, the implicit embedding chain and the light-task fallback ladder
  skip parked hosts, or report them as `parked`.
- **Registry discovery** refreshes parking before its startup pass and preserves
  installations on skipped hosts. `/api/ollama-hosts` counts parked hosts
  separately and keeps their `available` flag false without a connection error.
- **Saving a pin** on a parked host stores it without loading it, so the lane
  hosts can be registered and pinned while the pooled mode runs.
- **The principal switch** (Standard/Abliterated) on a parked principal host is
  refused with `PRINCIPAL_HOST_PARKED`.
- **Reading it.** `GET /api/nerve-center/runtime-topology` lists the parked
  hosts and, per group, the intended mode, an open switch and the last switch
  record.

#### Local conversation continuity

An instance can retain a limited local conversation while the principal is
unavailable without changing `agentx-primary`'s strict resolution contract.
Core exposes this shared capability as `runtimeServices.inference.conversation`.
The Ollama chat and generate bridge and the OpenAI-compatible chat completions
and Responses endpoints accept the same per-turn opt-in. Send both
`x-agentx-continuity: conversation` and `x-agentx-busy-reply: conversation`.
The authenticated gateway also supports a [dedicated conversation client](../core/integrations/runtime-bridges/README.md#interactive-clients).
Its opt-in applies only to the moving principal alias. Exact session pins,
host aliases, structured output, tool results, protected current-memory reads,
Benchmark and attributed coding or report execution retain strict handling.
Keep mixed automation clients on per-turn opt-in. A failure after dispatch
does not authorize another provider call.

Set `AGENTX_CONVERSATION_CONTINUITY_JSON` to a bounded policy, for example:

```json
{"hosts":["secondary","tertiary"],"models":["agentx-primary"],"maxOutputTokens":384,"maxInputChars":12000}
```

Household opts into this capability with `HOUSEHOLD_CONVERSATION_RELAY_ENABLED=true`.
Core personal text and voice use their own task routes. Family retains
the child-safe task and guardian rules. A native adapter can observe a separate
active run and offer a new follow-up to Core. The flag
does not enable the second-brain reviewer or change any pin. Family requires a
proven pre-dispatch refusal; it distinguishes a verified busy holder from other
unavailability without inferring occupation. Hermes requires the exact
detached native run, fresh native status and its still-active transport. Both
settings remain off/absent by default. See the
[surface relay contract](NESTOR_CONVERSATION_WORK.md#local-conversation-relay)
for intake, permissions, interruption, attribution and return behavior.

The backup can use information in the current message and the recent dialogue
provided with this turn. It cannot read or write durable memory. Core reserves
room for the complete current request, system instructions and any granted read
tools before adding recent exchanges in pairs. The serialized input stays within
`maxInputChars`. The estimated input plus `maxOutputTokens` must fit the pin.
A later eligible resident pin can take the turn if the first window is too small.

`hosts` lists one to four registered local/LAN host keys. On each backup host,
Core skips embedding pins and checks the first conversation pin in stored order.
That exact model must already be resident at its pinned context. Unregistered,
cloud, unpinned or context-mismatched candidates are skipped; nothing downloads,
unloads a model, evicts a pin or changes a mode. Native claims and admission
remain authoritative. The policy is absent by default; invalid policies retain
strict routing. Add an existing guardian model to `models` only when that
consumer should receive the same continuity service.

An ordinary interactive turn tries the normal principal first. A proven
refusal before dispatch may use a resident backup. A separate follow-up to
verified native work can go directly to that backup. The backup receives a
bounded recent text-only dialogue and a limited output budget. Core excludes
prior tool results, action tools and the full memory envelope. It preserves the current
human message in full or returns a status reply; it never clips it to make it
fit. The canonical conversation remains intact. The backup's pin context is
checked before dispatch and its native terminal/release receipt stays required.
Timeouts, partial output and uncertain attempts never launch another model.
The next human turn tries the principal again. Household may separately grant
only its scoped guardian reads with revalidation before each operation.

Both bridges report unverified streaming completion as HTTP 409 if the
response has not started. Look for `executionState: unknown` on the Ollama
bridge and `error.executionState: unknown` on the OpenAI-compatible gateway.
Both wait for a first complete frame before sending a backup notice.
Once the response has begun, the bridge closes the incomplete
stream without a success frame. HTTP 200 alone never proves completion.
Retain the original admission and inspect its terminal evidence. An upstream
closure can quarantine that inference even when the caller stayed connected.
Use the native recovery procedure with the exact admission and generation.
Never replay partial text to determine whether the runtime is back.

An automatic AgentX notice explicitly announces the local backup and reduced context. Its
operational explanation comes from Core's actual refusal and matching active
heavy-work records, not the model. Planned jobs are not described as running;
an absent native completion estimate remains unknown. If no backup can accept
the turn, a warm, explicitly automatic `agentx-status` answer requires no inference.
The diagnostic detail remains in `conversationContinuity.detail`, with the
original refusal code/cause in `primaryRefusal` when available; Household tool
evidence uses `not_run` and never describes this notice as a model tool refusal. It also
works when routing reads are unavailable. `X-AgentX-Conversation-State` is
`primary`, `backup` or `status_only`; degraded responses also carry
`X-AgentX-Degraded: true`. For each recorded inference attempt, the analytics
and Nerve Center logs expose `routingTrace.continuity` when present. Its fields
are the attempted route (`state` of `primary` or `backup`), a recognized backup
`reason` or `null`, and the `limited` and `contextReduced` flags. Check the row's
`status` for the outcome. A `status_only` reply creates no additional inference
row. Earlier rows may lack continuity evidence. This feature sends nothing to
a cloud provider.

### Inference log timings and prompt cache

Individual log reads (`GET /api/analytics/inference/logs` and the Nerve Center's
shared log projection) preserve recorded `executionSource` (`local` or
`openclaw`), `executionMode` (`model` or `agent`) and
`executionReceiptFingerprint` (a lower-case SHA256 hash). These describe the
execution mechanism independently of `runtime`: Core can delegate execution
while still recording `runtime: agentx`. Missing fields remain absent; null or
invalid values remain null. A legacy row is never inferred to be local from its
host or runtime. The fingerprint links retained receipt evidence; it does not
establish success, tool use, quality, model placement or performance. Raw execution receipts,
native run/session identifiers and transcripts stay outside this projection.
Reads do not modify historical rows or add instrumentation.

`GET /api/nerve-center/inference/activity` keeps its all-call counts and
non-success rates for the last hour independently of the displayed log limit.
Its `stats.lastHour.avgLatencyMs` is the rounded mean of finite numeric
`durationMs` samples strictly above zero, including long calls, errors and
timeouts. Missing, null, default-zero, negative, nonnumeric and nonfinite
durations supply no latency sample. With no measured sample the mean is null,
and both initial activity rendering and refresh display `--`. Filters retain
their existing scope. This read leaves retained rows and their private
projection unchanged; the mean establishes no model placement or cold start.

`GET /api/telemetry/timeline` supplies the Nerve Center's hourly latency chart
(configurable `bucketMinutes`, 1–1440; `hours`, 1–720). In each UTC bucket,
`calls` and `byHost` count all matching recorded calls; `errors` counts every
non-success, including timeouts. Unless `status` is filtered, successful calls,
errors and timeouts all contribute their measured `durationMs` to latency.
`latencySampleCount` counts finite numeric durations strictly above zero;
`unmeasuredDurationCount` counts the remaining calls. Missing, nonnumeric,
nonfinite, negative and historical default-zero durations supply no latency
sample. The reader cannot distinguish a legacy default zero from a measured
zero. It changes neither stored rows nor collection behavior.

`avgLatencyMs` is the rounded arithmetic mean of **all** those samples, with
no upper cutoff. `p95LatencyMs` is the exact nearest-rank sample at
`ceil(0.95 * n) - 1` in ascending order, consistent with model-registry
performance. The timeline computes this order statistic locally rather
than importing another domain's reader or using `/distribution`'s approximate
MongoDB percentiles. This corrects the previous upper-index convention, which
selected the next sample when `0.95 * n` was an integer. Both latency statistics
are null with no samples. Interior empty buckets have zero counts and null
statistics; the reader adds no leading/trailing buckets or empty-window data.

`shortCallCount` counts measured calls below 60000 ms; `longCallCount` counts
those at or above it; `longCallMaxMs` is their maximum, or null. These cohorts
partition the latency samples; long calls remain in the published mean/P95.
The existing `coldStartSuspectedCount` and `coldStartSuspectedMaxMs` fields
remain as deprecated aliases of the long-call fields for client compatibility.
Their names describe an old heuristic, not measured cold-start evidence.
Duration alone never establishes model loading; reported `loadMs` is a separate
measurement. The Nerve Center labels long calls as included, not as cold starts.
These statistics describe retained call durations, not GPU occupancy, a
placement decision or qualification of an instance's performance.

Each `inferencelogs` row keeps Core's wall clock in `durationMs` (routing and
queueing included) next to the phases Ollama reports for the call, in
milliseconds: `loadMs` (model load), `promptEvalMs` (prompt evaluation) and
`evalMs` (generation). A streamed call also records `firstTokenMs`, from
dispatch to the first frame carrying content, thinking or a tool call. A phase
that is not reported is absent, never 0; paths that do not see Ollama's final
record (council turns, embeddings, a streamed `/api/inference/generate`) carry
none. Ollama reuses its prompt cache only for the longest prefix identical to
the previous request on the same loaded model, so a cache miss reads as a
`promptEvalMs` that is high for the row's `tokensIn`, where a reused prefix
costs a fraction of it. OpenClaw and Hermes chat turns add `promptPrefix`: the
count of system sections (split at `## ` headings) and of non-system messages,
an 8-hex hash of the tools array, and `divergence`, the first position that
differs from the previous admitted agent call to the same host and model. Its
`kind` is `system` (with the section `index` and its `heading`, truncated to 40
characters), `tools`, `message` (an earlier message changed at `index`),
`append` (the previous messages are intact and new ones start at `index`, the
cache-friendly shape), `none`, or `first` when Core has nothing to compare
since it started. Beyond that heading the row holds only counts, positions and
a hash, never prompt content. A miss whose divergence is `append` or `none`
points elsewhere: another caller used the model in between, or the model was
reloaded (`loadMs` is high).

Every admitted call that Core dispatches to Ollama, whoever makes it (chat,
Nestor, household, agents, classifier, council, Benchmark through Core), is
also compared at dispatch with the last eight requests sent to the same host
and model, in the order Ollama receives them. Chat, `/api/inference/generate`
and trusted-runtime rows then carry `promptCache` (council turns and a
degraded retry's own row do not, though their requests count as interleavers).
`sharedChars` is the prefix,
in characters, identical to the request just before (what the cache still
holds); `reusableChars` the longest prefix identical to any of the eight (what
it could have offered); `chars` the whole prompt. A prompt is compared in
segments: the leading system message split at `## ` lines, the tools, then each
message, or for `/api/generate` the system text and the prompt's paragraphs.
`verdict` is `warm` (nothing lost), `reread` (see below), `interleaved` (other requests came between
this call and the earlier one it continues: `interleaved` counts them and
`interleavedBy` names up to three by admission `kind`, `consumerContract` and
`taskType`), `reload` (`loadMs` of at least one second: the model was loaded
again and its cache with it), `cold` (no recent request shares a prefix) or
`untracked` (Core has seen no earlier request there since it started).
`lostChars` is the reusable prefix that was evaluated again and
`lostPrefillMs` its share of `promptEvalMs`, prorated over the characters
evaluated, so it never exceeds the call's own prefill. It assumes one cache
slot, which is how the `qwen35` family runs; on a model with several slots
Ollama may still hold the earlier prefix, and the row's small `promptEvalMs`
then keeps the estimate small. The hashes stay in Core's memory; the row holds
counts and labels only.

The comparison says what the cache could hold, not what Ollama did with it. A
model can resume its cache only when the prompt changes near its end, and a
call that reaches Ollama without Core (another client on the host) is not
seen. A call that would be `warm` is therefore checked against its own
`promptEvalMs`. Core learns how fast each host and model reads a prompt, in
milliseconds per character, from its last 32 calls that had nothing to reuse
(`cold`, prompts of 2,000 characters or more, the model not loading). Such a
call is not always a whole read: the model can still hold a prompt that Core no
longer follows, or one sent before Core started, and the call then looks many
times faster than a read. The speed is therefore the median of the slowest
samples that agree within a factor of two, at least three of them, and after a
restart Core takes its samples back from the last 14 days of the inference
log, on the first call it records for that host and model. When the prefill
is past the midpoint between the time expected for the new part alone and the
time expected for the whole prompt, the verdict is `reread`: `lostChars` is
the whole shared prefix and `lostPrefillMs` its share of `promptEvalMs`.
The check is skipped, and the verdict stays `warm`, while fewer than three
whole-prompt reads agree on that host and model, for a prompt under 2,000
characters, or when less than a quarter of it is shared.

`GET /api/analytics/inference/prompt-cache` adds these rows up per group: the
calls under each verdict, `lostChars`, `lostPrefillMs` against the
`promptEvalMs` of the rows where it was measured (`lostPrefillShare`), and the
five labels that came in between most often. It accepts the `/distribution`
filters, `window` and `groupBy` fields; the default groups by `hostKey,model`,
and `groupBy=consumerContract` (or `taskType`, `runtime`, `caller`) gives the
same per agent.

A row also says what the call waited for before Ollama received it.
`admissionWaitMs` is the runtime admission of the attempt that ended the call
(admission accepts or refuses without queueing, so a large value points at its
coordination store, not at contention). `hostGateWaitMs` is the wait at Core's per-(host, model)
gate, the only queue Core holds itself; a call refused before the gate has
none. Calls retried by the trusted-runtime retry policy add `retry`: the
number of `attempts`, the total backoff `delayMs` and a `history` of at most
six failed attempts, each with its `attempt`, its `cause` code (`other` for
anything that is not a code), its backoff and its own admission and gate
waits. Rows recorded before these fields existed have none of them.

`GET /api/analytics/inference/distribution` turns these rows into
distributions. It accepts the `/api/analytics/inference/logs` filters, covers
`window` (`24h`, `7d`, `30d`, `90d`; default `7d`) unless `from`/`to` are given,
and groups by one or two of `consumerContract` (default), `taskType`, `model`,
`host`, `hostKey`, `caller`, `runtime`, `status` and `fallbackReason` (`limit`
groups, default 50, at most 200). A fallback reason is grouped as its stable code
(for example `task_fallback_primary_busy`): a free-text legacy reason reads
`other`, and a call without one reads `none`. The same codes filter `/logs` and
`/distribution` (`fallbackReason=`) and appear in the summary's
`byFallbackReason`. For the totals and each group it returns p50, p90, p95, p99 and
max of `inputTokens` (`tokensIn`, or the dispatch estimate when the call ended
without usage), `tokensOut`, `durationMs`, `firstTokenMs`, `loadMs`,
`promptEvalMs`, `evalMs`, `nonModelMs` (wall clock not covered by the three
Ollama phases: routing, admission, queueing, retries and network),
`admissionWaitMs`, `hostGateWaitMs`, `numCtx` and `contextFill`
(`inputTokens / num_ctx`); the calls per prompt-size bucket (up to
8k, 16k, 32k, 64k, 96k, 128k, 192k, above); and the calls filling at least 50,
75 and 90 % of their context. Percentiles are MongoDB approximations. A metric
no row reports has a null value with a count of 0. Rows expire after
`INFERENCE_LOG_TTL_DAYS` (returned as `retentionDays`), so a window longer
than that covers only the retained rows.

## Resident model pins

The Nerve Center pin cards show parallel requests **per model** separately from
resident model slots. This is the last observed `OLLAMA_NUM_PARALLEL` process
setting, with its observation date, not a measured throughput guarantee or a
live reading from `/api/ps`. Unobserved hosts show Unknown. Extra requests queue;
VRAM, context size and AgentX admission can reduce effective concurrency.
After inspecting the running process environment or its matching startup log,
record the observation through
`PUT /api/nerve-center/host-preferences/<encoded-host-url>/ollama-concurrency`
with `{ numParallel, observedAt, source }`, where `source` is
`process-environment` or `startup-log`. Without a recorded observation, the card
uses the `OLLAMA_NUM_PARALLEL` the GPU collector read from the host's Ollama
service (`ollamaService` in the GPU collector setup under
[optional surface integrations](#optional-surface-integrations)) and says so.
When that read is complete (no environment file) and the service sets no
`OLLAMA_NUM_PARALLEL`, the card says **Not set · Ollama chooses** instead of
Unknown. A recorded observation stays authoritative, and a differing collector
reading is shown beside it, until the collector sees the service start after
the observation: the record then describes an earlier process and shows as
history. This updates host metadata only; changing Ollama's parallelism
requires separate host configuration and qualification.

Below that value, the **Effective** line gives each pinned and loaded model the
request slots Ollama actually gives it. Ollama gives one slot, whatever
`OLLAMA_NUM_PARALLEL` says, to a model that cannot complete text (an embedding
model) and to the architectures its scheduler runs sequentially, among them the
Qwen 3.5/3.6 hybrids (`qwen35`, `qwen35moe`) and `qwen3next`: the card shows
`1 (architecture qwen35)`. Core reads each model's family and capabilities
from `/api/show` (cached ten minutes per host and model) and compares the
family with the scheduler's list in
`core/src/services/ollamaModelParallelismService.js`, copied from Ollama's
`server/sched.go`; review it when upgrading Ollama. Any other model shows the
configured value with `(server setting)`, or only `server setting` while that
value is unknown, and a model whose metadata cannot be read shows `unknown`.

One host can keep a conversation model and an embedding model resident together.
`pinnedModels` holds an independent `{ model, keepAlive, contextSize, autoRestore, numThread, draftNumPredict }`
entry for each resident. `keepAlive: -1` requests permanent residency; a positive
`contextSize` sets the runtime context without editing the artifact's Modelfile.
`numThread` (optional, **CPU threads** in the pin row) sets Ollama's `num_thread`
for the warm request and for every inference on that model, so a CPU pin leaves
cores to the machine's other services. Memory bandwidth, not core count, limits
CPU generation: beyond 6 to 8 threads the gain is small. Unset keeps Ollama's
own choice.

For models with speculative decoding, **Draft tokens** sets the maximum number
of proposed tokens per step. Core sends the pin’s `draftNumPredict` as Ollama’s
`draft_num_predict` during load, restore and routed inference for this model on
this host. Select **Model default** to inherit the artifact and runtime defaults,
**Off (0)** to disable drafting, or a count from 1 to 32. Changing this value
can reload the runner and evict other resident models. A direct Benchmark
judge that reserves the host and requests the pinned model and context
also inherits the draft setting and permanent residency unless it supplies
explicit options. A different context keeps its own load settings.
To change the draft count through the API, PATCH the individual pin
with `model`, `draftNumPredict` and the previously read `expectedDraftNumPredict`.
Use JSON `null` for the model default in either field.

In the Nerve Center, adding or removing a pin and changing its keep-alive or
auto-restore setting affects that model. Choosing a primary pin preserves the
other entries. Clear pinned set removes all pins with operator confirmation.
Adding pins raises the declared `maxConcurrentModels` to fit the list; an explicit
slot limit below the pin count is rejected. This value declares AgentX residency
intent. It does not change the Ollama process or allow concurrent inference
through the runtime coordination guards.

Configure [`OLLAMA_MAX_LOADED_MODELS`](https://docs.ollama.com/faq#how-does-ollama-handle-concurrent-requests)
(plural) in the host's external Ollama service
environment if a fixed runtime limit is needed. Both models and their configured
contexts must fit in VRAM on a GPU host, and stay outside it on a CPU host
(see [inference hosts](#inference-hosts)). Pin add/update requests verify the complete set through
Ollama `/api/ps`; if verification fails, the previous pin settings are restored
under the same runtime mutation lease and runtime restoration is checked again.
An unknown mutation outcome keeps its existing coordination quarantine.

The per-host `/api/nerve-center/host-preferences/<encoded-host-url>/pin` API uses
`POST` to add, `PATCH` to change the named model's options, `PUT` to make the named
model primary, and `DELETE` with `{ model }` to remove only that pin. `DELETE`
without a model clears the set and requires `CLEAR HOST PIN` confirmation.

`POST .../pin/context` with `{ model, contextSize, expectedContextSize,
operatorDecision: "apply" }` changes one pin's context for a Profiler proposal.
It refuses without writing when the model is not pinned, the pin no longer has
`expectedContextSize`, the context is unchanged, the model is an embedder, a
benchmark claim or session hold owns the host, or the current short-prompt decode
speed cannot be measured. After the write it requires every resident placed as
the host declares (fully in VRAM, or none of it on a CPU host) and a short-prompt speed within `PIN_CONTEXT_SPEED_TOLERANCE_PCT` (default
10) of the current pin; otherwise it restores the previous pins through the same
rollback. The response reports `rollback: verified` or `unverified`; an
unverified rollback keeps the runtime lease quarantined.

## Moving mail digests out of memory notes

Mail digests saved as personal notes before the mail journal existed are moved
with `core/scripts/migrate-mail-digests.js`, run in the Core container. A note
carrying a Gmail thread/message id is a digest; one that reads like mail
without an id is listed for review and never moved; everything else stays a
note. Report and backup hold private text: write them to the instance backups,
never into the checkout.

```bash
docker exec agentx-core-1 node scripts/migrate-mail-digests.js --report /tmp/digests-plan.json
docker exec agentx-core-1 node scripts/migrate-mail-digests.js --apply --backup /tmp/digests-backup.json
```

Each digest becomes its own journal entry (tag `migrated-from-notes`, dated by
when the note was filed) and its note is forgotten: hidden from every reader,
recoverable from the backup. Digests filed longer ago than the journal
retention, and notes that cannot be read, stay notes and are listed as skipped.
A 16-digit number without letters is never taken for a Gmail id.
`--ids <file.json>` limits a run to chosen note ids. Copy the files out of the
container before it is recreated.

## Identifier vault

Generate the key once on the host and add it to the instance env (never Git):

```bash
echo "IDENTIFIER_VAULT_KEY=$(openssl rand -base64 32)" >> /srv/agentx/instance/instance.env
```

Recreate Core, then seal identifiers already stored in notes and the mail
journal: the dry run prints counts by kind only; `--apply` writes the original
texts to a backup first (clear text: keep it outside Git and delete it once the
result is checked).

```bash
docker exec agentx-core-1 node scripts/seal-identifiers.js
docker exec agentx-core-1 node scripts/seal-identifiers.js --apply --backup /tmp/identifiers-backup.json
```

Back the key up with the instance secrets: without it, stored values cannot be
read.

## Meaning index of the memory notes

Each memory note carries the embedding of its own text (`embedding`,
`embeddingModel`, `embeddedHash` on the note row), computed through Core's
embedding route with the router's embedding model. The note is the only
memory: the vector is derived from it, never returned by an ordinary read, and
goes away with the note. Nothing is copied to the document store, so a search
by meaning stays behind the same space boundary as every other read.

A note is saved first and indexed just after; a busy or absent embedding host
delays the index, never the note. Rebuild after the first deploy, after an
embedding model change, or after an outage:

```bash
docker exec agentx-core-1 node scripts/reindex-memory-notes.js
```

It prints `{ model, notes, stale, indexed, failed }` and writes only the three
derived fields. The memory review compares each observation and each final
candidate with the owner's notes through this index; when notes are not
indexed, the run's dedup is marked degraded instead of reading as "nothing
known". An approved `shared_fact` candidate is written as one of the owner's
notes (source `memory-review`, kind from the candidate type, the stricter
`highly_private` label kept), so the agents read it and the owner can correct
or forget it in the memory editor.

`core/src/services/memoryReview/dedupService.js` defaults to
`MEMORY_REVIEW_RAG_MIN_SCORE=0.55` for context retrieval and
`MEMORY_REVIEW_DUPLICATE_SCORE=0.8` for duplicate candidates.
A high similarity can also mean a contradiction. Review the statements
themselves. Recalibrate on representative local examples after a model
change, including paraphrases, unrelated statements and contradictions.

### Recall by meaning

A note search (`memory_search`, the personal agent's memory operations, the
automatic recall of a spoken turn) first returns the notes whose meaning is
close to the request, then the notes that share its words. A request with no
topic word still recalls nothing, and without an index or an embedding host
the result is the word search alone. The embedding call has a 1.5 s budget.

`MEMORY_NOTE_MEANING_MIN_SCORE` is the similarity from which a note counts as
close (default 0.5; 1 switches recall by meaning off). Check recall and false matches on
the target corpus after changing the embedding model. Record local timing
and accuracy with the instance's evaluation evidence.

## Completed coding task replay

`core/scripts/completed-coding-replay.js` reads a private
`agentx.completed-coding-corpus/v1` manifest with a `tasks` array. Each entry
contains the completed `pipelineId`, `status: "done"`, original `spec`, exact
40-character `baseRevision`, `originalReceiptFingerprint`, repository-relative
`sourceFiles` and permitted `scope`. Its operator-selected `verification`
contains a profile name, immutable original `sourceFiles`, executable `argv`
and bounded `timeoutMs`. The original receipt supplies the base revision;
current HEAD is never substituted. Missing bases or authority files refuse the
corpus before inference. Task, authority and verifier snapshots enter the
corpus fingerprint.

```sh
node core/scripts/completed-coding-replay.js --corpus /private/completed-tasks.json --repo /path/to/AgentX --out /private/replay-run --model example-model --host-url http://gpu.example.test:11434 --dry-run
```

Removing `--dry-run` admits each call through Core against the selected host's
pinned model. The replay never claims or writes Pipeline tasks, changes a
routing default or chooses a capacity fallback. Only proven refusals before
dispatch wait and retry; uncertain dispatch stops the run. Each task receives
its full original authority text and returns one unified patch. A detached
worktree at its original base receives that patch. Changes outside scope or
to the immutable verifier refuse verification. Bubblewrap runs the exact
verifier with a read-only worktree, disposable `/tmp`, no home or network;
missing sandbox support or dependencies fail verification without a fallback.
`/node/node` selects the running Node executable when a profile needs Node.
The worktree is removed after recording the result.

The private report directory must be outside every Git checkout. It contains
the pinned corpus, model responses, attempt results and summary with verified
pass rate, duration, actual model, call count and nullable token usage. The
fixed gate requires every selected task to finish and pass; interrupted or
uncertain runs are incomplete. This bounded patch replay measures the supplied
corpus and adapter, not an unrestricted worker session.

The standalone advisory command reads an operator-supplied packet containing
the original task authority and exact patch; its packet fingerprint binds the
receipt to that input. It is optional and outside the local worker's run.

`core/scripts/coding-advisory-review.js --packet /private/reports/0700-packet.json
--out /private/reports/0700-advice --model local-coding-model
--host-url http://localhost:11434` runs a consultative review against an explicitly
selected configured host and pinned model, through Core's trusted inference
admission. `--dry-run` validates the packet without inference. The private receipt
records the original base, patch and packet fingerprints, actual tokens and model,
whether it is a self-review, and the model's notes. The command never writes
Pipeline tasks, accepts work, changes verification or merges a PR. An existing
receipt prevents another call; only a proven refusal before dispatch is eligible
for a later attempt. Unknown completion remains fenced by Core. Truncated or
empty notes carry an explicit status. Advisory notes are not an executable test
or a model qualification.

Optional [review lenses](CODING_ADVISORY_LENSES.md) focus this same consultative
call on code, UX, visual, performance or security questions. The default stays
code-only; the receipt explicitly distinguishes supplied evidence from actions
the reviewer did not execute.

Live coding attempt evidence also retains observed session tokens and the
actual model on successful and failed outcomes, independently of cost
telemetry. An attribution alias is resolved only from server evidence; missing
or mixed model attribution remains unknown. `GET /api/pipeline/performance?groupBy=model`
returns per-model aggregates and a separate unknown bucket. Observed token
sums and coverage stay distinct from totals when attempts have missing usage.

## Fast voice lane replay

Before the fast voice lane answers real conversations, an offline replay
measures how a light model decides between answering and handing a request
to the native agent. The model receives the stable personal prompt, the
Nestor personality and a single `delegate` tool
(`core/surfaces/household/voice-lane.js`). The script reads the most recent
personal voice requests, sends each one after the last exchanges of its
conversation through Core's admitted inference (never to a model host directly) and compares the decision with
whether the recorded turn used agent tools.

```bash
docker exec agentx-core-1 node scripts/voice-lane-replay.js --out /tmp/voice-lane-replay --dry-run
docker exec agentx-core-1 node scripts/voice-lane-replay.js --out /tmp/voice-lane-replay-1 --limit 200
```

- `--out` is required, must be a new directory outside the application tree
  and any Git checkout, and receives `summary.json`, `summary.md` and
  `disagreements.jsonl`. These files hold private request text: copy them out
  of the container to a private location and never commit them. Stdout prints
  counts only.
- The model comes from `--model` and `--host-url`, or from the router task
  `--task` (default `voice_persona_chat`); it must be pinned on that host so
  the replay never displaces a resident model.
- A busy host is waited for (`--retries`, `--busy-wait-ms`); a request that
  may have reached the model is never sent twice. `--dry-run` only counts the
  sample.
- Gate: at most 5 % missed delegations (tools were recorded, the model
  answered itself) and at most 15 % unnecessary delegations. Recorded tool use
  is a weak label (the agent may have answered without a tool it should have
  used) and notes are not replayed, so the owner judges the disagreement
  sample.

## Qdrant payload indexes

RAG creates the payload indexes its filters use (`documentId`, `revision`,
`chunkIndex`, `source`, `tags`, `scope`, `sensitivity`, `sourceIdentity`,
`contentHash`, `noteName`, `aliases`) and a full-text index on `text` for
keyword search. They are created with a new collection, and the missing ones
are added the first time RAG verifies an existing collection. Qdrant builds
them in the background: on a collection of about 100,000 chunks this is a
one-time cost of a few seconds. A failed index creation is logged as a warning
and does not stop ingestion or search; without the `text` index the keyword
half of a hybrid search fails and reports `applied.keywordSearchFailed`.
Keyword search scores at most 500 candidate chunks that contain a query term.

### Embedding host chain

Core's embedding proxy (`POST /api/inference/embed`, used by RAG) tries the
host routed for the model, then every other configured host, registered CPU
hosts included. It moves to the next host when any of these happens:

- the host fails a short liveness probe;
- Core refuses admission there, for example under a Benchmark claim or a
  workload;
- the host does not answer in time;
- the host answers that the model is not installed (HTTP 404).

Only the last host's 404 reaches the caller. A response served by another host
carries `X-AgentX-Fallback-Used: true` and `X-Routed-Host`, and the inference
log keeps one error row per skipped host with its reason. To keep searches
working while the GPU embedding host is claimed, install the embedding model on
a CPU host and register it. A CPU host answers a short query almost as fast as
a GPU, but ingests documents several times slower. An explicit `ollamaHost` in
the request disables the chain.

### Document writers and recovery

Update RAG readers, writers and migration tools together. MongoDB's
`rag_document_writers` coordinates publication per collection and document
and invalidates listing caches. Qdrant holds the documents. New points stay
hidden while staged. If publication succeeds and retirement is interrupted,
readers may still encounter two revisions. Inspect `mixedRevision` and the
source before retrying. A live copy with the migration script needs MongoDB.
For deletion previews and confirmation tokens see the [RAG API](../rag/API.md#post-apiragcleanup).

## Switching the embedding model

RAG serves one embedding profile: a model, its vector dimension and the Qdrant
collection built with it. The profile is a Mongo document (`embedding_profile`)
seeded once from `EMBEDDING_MODEL`, `EMBEDDING_DIMENSION` and
`QDRANT_COLLECTION`; after that, those settings no longer change what RAG
serves. Core's memory notes keep their own embedding model and are not
affected.

Change the model from **Nerve Center → Embeddings**. Nothing is embedded at
once: the page queues an `embedding-reindex` heavy-work request with the slot,
the estimate and the owner's automatic start, after a typed confirmation that
names the model. Only one change can be queued. Before the slot, **Cancel**
withdraws it.

1. Install the model on its embedding hosts and pin it there with `keepAlive`
   -1, so it stays resident beside the current one during the slot.
2. At the slot Core launches the build. RAG copies every document into a new
   collection, `<collection>__<model>_<id>`, re-embedded from the
   `originalText` on its first chunk. Search keeps the serving collection the
   whole time, and ingestion keeps writing to it. **Stop rebuild** ends the
   copy between two documents.
3. During cutover RAG freezes writes and compares the inventories including
   classification, source metadata and validity. Activation checks the freeze
   deadline in MongoDB and records the build ID with the profile revision.
   A query keeps its original encoder and collection through all search stages.
4. After a restart or lost response, recovery checks the active revision,
   build ID, model, dimension and collection. A mismatch can leave the build
   in `finalizing`. Reconcile these records before another build or cleanup.
   Re-ingest missing source text from the authoritative documents.

5. After the switch the previous collection stays in Qdrant, named in the
   section. Recalibrate the similarity floors above for the new model, and
   keep the previous collection until retrieval on the new one is verified.
   **Delete previous collection** then removes it after a typed confirmation
   naming it; only that collection can be deleted, and never during a build.
   Going back to a model is another change, a full rebuild.

`node scripts/migrate-embedding-collection.js --source <a> --target <b>
--dry-run` (inside the RAG container) still counts what a copy would move and
which documents lack their original text; its copy does not switch the profile.

## Running a second instance

A different project name isolates containers, networks and volumes. It does not
choose free host ports: select unused loopback ports in the external env file.

```bash
export AGENTX_PROJECT_NAME=agentx-canary
export AGENTX_ENV_FILE=/path/outside/git/agentx-canary.env
export AGENTX_COMPOSE_OVERRIDE=/path/outside/git/agentx-canary.compose.yml  # optional
./agentx up --build
./agentx health
```

PowerShell uses the same names with `$env:NAME = 'value'` and `./agentx.ps1`.
These three are launcher inputs: set them in the launching shell and keep the
same values for `status`, `logs` and `down`. The env file supplies Compose
settings such as ports, `AGENTX_PROFILE` and `COMPOSE_PROFILES`.

Restored host and routing settings can activate background probes, prewarming
and watchdogs. For a data-only copy, set the Compose network to `internal: true`
in the external override, leave credentials and mounts absent, and verify that
no container can reach the live services. A separate database does not
coordinate model claims with the live runtime: do not run real inference on a
second instance until its consumers have one agreed authority.

## Live instance

Native operations helpers live in
[integrations/operations](../integrations/operations/README.md): backup and
restore, off-host replication, alert reconciliation, schedule projection and
usage counters. Instance paths, hosts, volume lists and delivery rules are
external settings; importing source alone does not activate a task. The backup
path is deployment-owned: verify the actual mount, and update backup supervisors
and off-host replication together.

### Backup schedule

Check the Qdrant result's `localPath` and the actual file. Core streams the
snapshot into a temporary file, checks nonzero length and advertised sizes
and verifies SHA-256 when supplied. If the local copy fails, remote creation
can still succeed. A missing `localPath` means Core skipped local and server
pruning for this occurrence. Check available space and the transfer error.
Automatic Qdrant retention also checks the collection and profile revision
from creation through deletion. The new snapshot must appear in that same
inventory. A switch, an unscoped RAG response or an uncertain deletion stops
cleanup. Only expired names confirmed deleted from that inventory qualify
for local pruning. Copies absent from the inventory, including snapshots of
retired collections, remain for explicit review. A verified transfer still
needs an independent restore test.

[Native recovery sets](RECOVERY_SETS.md) extend these Core backups with native
agent homes, private parameters and full Qdrant storage. Their existing operations
supervisor owns recurrence and verified off-host transfer; its private instance
configuration determines cadence and retention. When Core does not report a valid
completed backup timestamp, replication waits instead of treating an empty
timestamp as the Unix epoch. An unreachable Core permits only a previously
validated completion marker.

Core creates the Mongo, configuration and Qdrant backup set once per
occurrence of a cron expression. The occurrence state is persisted, so a Core
restart never adds a cycle and never moves the schedule. These are Core
environment settings supplied by the external env file or Compose override,
like the other `BACKUP_*` values; the checked-in Compose file only carries
`BACKUP_SCHEDULE_ENABLED: "false"`.

| Variable | Default | Meaning |
|---|---|---|
| `BACKUP_SCHEDULE_ENABLED` | `false` | Enables automatic creation. |
| `BACKUP_SCHEDULE_CRON` | `0 3 * * *` | Occurrence cron (five fields, cron-parser syntax). An explicitly empty value switches to the interval anchor. |
| `BACKUP_SCHEDULE_TZ` | `PLANNING_TIME_ZONE`, else `UTC` | IANA time zone the cron is evaluated in, e.g. `America/Toronto`. |
| `BACKUP_INTERVAL_MS` | 24 h | Interval anchor only: the next occurrence is the last successful occurrence plus the interval. Ignored, with a startup warning, while a cron is set. |
| `BACKUP_STARTUP_DELAY_MS` | 5 min | Grace before an overdue occurrence or a resumed retry runs after a start. It never anchors the schedule. |
| `BACKUP_RETRY_DELAY_MS`, `BACKUP_MAX_RETRIES` | 1 h, 3 | Retry of the failed retryable layers only. A retry never moves the anchor and is dropped when it would overlap the next occurrence. |

An invalid cron or time zone disables automatic creation with a visible reason
on the backup page instead of failing Core. The backup page shows the effective
cadence, the next occurrence and why it was chosen. Pick a time outside
01:00–03:00 local in zones with DST: the default 03:00 keeps its local time
across both changes in America/Toronto, Europe/Paris and Australia/Sydney,
whereas an occurrence inside a DST gap or overlap is resolved by cron-parser
and may shift or repeat on the change day.

Rules that hold for every session, human or agent:

- Read the instance's lead/ownership note before any runtime mutation and
  respect the current owner. Do not start a second driver.
- Never run two writers against the same personal database or volumes.
- Never restore an old dump over current state. When two data sets diverge,
  freeze writers, preserve both, then reconcile. `down` preserves volumes;
  `reset` is not a recovery command.
- Operate the live instance with its external env file and Compose override,
  never with the checked-in demo values.
- Keep published ports on loopback and the application off public endpoints.
- No paid inference, benchmark campaign or canary without explicit approval.

Current state and open acceptance are in [STATUS.md](STATUS.md).

## Profiler restoration and UNKNOWN recovery

Profiler scout, single-profile, host queues and full-profile drivers write a
`profile_run` journal in `HostProfile.reconciliation` before runtime dispatch.
Core retains the exact pre-claim resident snapshot: artifact digest, artifact
and VRAM bytes, context and lifetime. Restore loads generative residents before
embeddings and verifies the complete set: digest, size, context and lifetime
exactly; GPU placement by rule. A resident that was wholly in VRAM must be
wholly in VRAM again; one that had already spilled may return with a different
GPU share, reported as `placementDrift` in the release receipt. An observed residency mismatch has
one bounded reload attempt; an unacknowledged warm or an unexpected extra
resident does not authorize replay. Active inference or changed ownership
prevents restoration effects.

The existing startup/periodic `profilerProjectionRecovery` resumes these
journals in both profiles, like Benchmark's startup claim recovery and
authority reconciliation. It claims a writer epoch, adopts Core recovery ownership, restores
the exact host claims, records VERIFIED then RESTORED and releases the workload.
A failed pass is retried after 1, 2, 4 … minutes, capped at an hour
(`failedAttempts`, `nextAttemptAt`). After six failures automatic recovery
stops: `operatorRequiredAt` is set, the journal keeps the reason, and the
recovery view shows "Automatic recovery stopped". Fix the cause, then unset
`reconciliation.operatorRequiredAt` and `reconciliation.nextAttemptAt` on that
`HostProfile` to resume.
All profile-run journals in a multi-host workload must have terminal runtime
observations before the shared quarantine can be restored. A saved measurement
is separate from a successful runtime restoration. A verified journal left
after an acknowledged Core release resolves from its durable release receipt.

A running single-model profile can be cancelled from its Profiler panel or with
`POST /api/profiler/pipeline/profile/:profileId/cancel`. When the request in
flight is a direct Ollama request whose model was resident at the request's
context, the cancel samples `/api/ps` and aborts it. `/api/ps` lists no
requests, but Ollama sets a runner's `expires_at` only when its last request
ends. The aborted request is terminal once, after `PROFILE_CANCEL_SETTLE_MS`
(default 15 seconds), two `/api/ps` samples are identical and the model shows
a different `expires_at` than before the abort, or is no longer loaded. The run
journal keeps the receipt (`reconciliation.cancelAbort`), and Core restores the
pinned models as after any profile. Without that proof within
`PROFILE_CANCEL_PROOF_BUDGET_MS` (default 60 seconds) the request stays UNKNOWN
with reason `PROFILE_CANCEL_STOP_UNPROVEN` and needs the restart attestation
below. Any other request (a model still loading, a streamed or Core-routed
request) is not aborted: the cancel lands at the next checkpoint, once it has
returned. The panel shows which case applies and the remaining proof time. The
profile ends as `cancelled`. Prefer it to restarting Ollama, which leaves the
interrupted request UNKNOWN. A profile inside a host queue has no cancel of its
own (`409`); the queue is cancelled instead.

The same proof applies when the deadline of such a request expires, in any
profile run (single, host queue or pipeline). For example, a CPU context probe
step that outlasts `CONTEXT_PROBE_CPU_TIMEOUT_MS`. The run samples `/api/ps`,
aborts the request and waits for the stop proof. Proven: the journal keeps the
receipt (`reconciliation.deadlineAbort`), the step is recorded as timed out at
that context, the probe sends no further request, and the profile completes with
the context verified below it. Not proven: the request stays UNKNOWN with reason
`PROFILE_DEADLINE_STOP_UNPROVEN`, the profile fails with that explanation and
needs the restart attestation below. The streamed host-test probe (the
throughput curve and the other Full phases that use it) carries the same
deadline and proof: a long fill that outlasts its deadline and is proven
stopped is a measured timeout, and the curve ends at that fill. A request that
cannot carry the proof (a model still loading at the deadline, a Core-routed
warm-up) keeps the client deadline and stays UNKNOWN when it expires.

The first UNKNOWN outcome in a run (an unproven deadline stop, a stream cut
before its terminal frame, an Ollama 5xx) stops the profile at once: a pipeline
run's signal is aborted with `PROFILER_MUTATION_OUTCOME_UNKNOWN`, instead of
every later phase being refused one by one with "Prior profiler request has no
terminal receipt". The host stays quarantined until the restart attestation
below, as before.

A watchdog probe is admitted only on a host where Core has admitted nothing
else: on a host that serves one request at a time it would otherwise queue
behind a slow call, hit its own deadline and quarantine a host that was
answering. A refused probe is skipped until the next cycle.

A probe exercises only a resident that is there to stay (`keep_alive` -1). A
model loaded for a while, by a judge or a one-off call, is left to expire: the
probe carries `keep_alive` -1 and would otherwise keep it on the host forever.
With no such resident the watchdog checks that the runtime answers, without
loading or touching a model.

An UNKNOWN inference (not a workload) is released by the watchdog without a
runtime restart for a watchdog probe or a connection Core closed itself.
A watchdog probe is released after
`WATCHDOG_PROBE_RECOVERY_SETTLE_MS` (default 10 minutes). A caller abort, where
Core itself closed the upstream connection after a client disconnect, a busy
reply or a superseded turn, is recorded with `unknownOrigin: caller-abort`:
Ollama cancels a generation whose connection closed, so it is released after
`CALLER_ABORT_RECOVERY_SETTLE_MS` (default 60 seconds) when its model is
resident at the request's context, and after the full probe window otherwise
(a model load may still be running). Both require nothing else Core admitted on
the host and two identical `/api/ps` samples; the release receipt keeps the
evidence. An abort triggered by Core's own inference deadline is recorded as
`unknownOrigin: deadline-abort` and follows the same proof, with a distinct
`agentx.inference-deadline-recovery/v1` receipt.

When a Benchmark test reaches its deadline or is stopped, the exact host claim
release can close new Core dispatch on that host (`drainingHosts`). The workload
remains held: its inferences must all carry the same parent admission and
generation, and only Core caller/deadline aborts qualify for automatic recovery.
The watchdog always waits the full probe settle window under this parent,
then checks stable residency and the exact coordination proof atomically.
Benchmark polls explicit, matching pending-drain receipts for at most 12
minutes while retaining its workload heartbeat. Core renews the exact host
claim during this wait. Only after the child quarantine is released does the
normal finalizer restore and verify the pre-claim snapshot, before releasing
the parent workload. An invalid receipt or elapsed wait retains ownership for
recovery. Profiler workloads and unrelated inferences do not qualify.

A host the workload holds as shared (a judge-only host) has no claim to
release, so no dispatch is closed there. Its own caller and deadline aborts
follow the ordinary rule above instead: released after
`CALLER_ABORT_RECOVERY_SETTLE_MS` when the model is resident at the request's
context, after the full window otherwise, while the workload stays held. The
models resident on that host then serve other callers again without waiting
for the execution host. The receipt names the parent workload with
`sharedHost: true`.

A runtime disconnect is released the same way without an operator: when the
runtime end closes the connection of a dispatched request that Core had not
aborted (a socket hang-up, a reset, a stream cut before its end), the runtime
died or was restarted. Core releases that quarantine after the full
`WATCHDOG_PROBE_RECOVERY_SETTLE_MS` window (ten minutes by default) once two
`/api/ps` samples are identical and nothing else it admitted touches the host.
The release rests on a quiet runtime, not on an observed restart; the receipt
says `agentx.runtime-disconnect-recovery/v1`. Under a Benchmark workload it
applies once that workload's owner is gone; the workload keeps its own
recovery.

A lost heartbeat or a runtime bridge quarantine still needs the restart
attestation below.

Core says so instead of waiting to be noticed. Once a minute it raises the
critical `runtime-recovery-quarantine` alert for each holder that only this
procedure releases: a workload or maintenance lease in UNKNOWN recovery, an
owner whose heartbeat expired more than a minute ago, an inference no longer
ACTIVE, or a benchmark claim whose host status is not `benchmarking` (its
heartbeat and finalizer can then neither renew nor release it). The alert
resolves as stale once the state is gone. The rule ships with `local_log`; an
instance that relays alerts adds its own channel. A heavy-work request whose
executor reports a terminal outcome while its runtime admission is held this
way turns `uncertain`, with that reason, so the queue notification names it
instead of showing the request as still running.

For an UNKNOWN workload, use this operator sequence:

1. Inspect the exact operation's journal, Core workload admission and benchmark
   claim. Preserve the evidence and respect the instance's current writer.
   Never clear `benchmarkClaim`, delete the admission or edit residency state
   to make an unavailable host appear ready.
2. If `serverTerminalObserved` is true, the recovery worker can adopt after the
   previous owner is no longer live. It reloads and verifies the saved resident
   set, embedding models included. Failure keeps quarantine for a later sweep.
3. If a dispatched request lacks its terminal response, process death, quiet
   telemetry and lease expiry do not prove that Ollama stopped. Stop the old
   profiler writer and arrange an authorized controlled runtime restart. After
   independently verifying termination, use the existing Benchmark endpoint
   `POST /api/profiler/hosts/test/recovery/:hostId/confirm-runtime-restart` with
   the exact `operationId`, `runtimeInstanceId`, `restartedAt` and confirmation
   `RUNTIME_RESTARTED_AND_OLLAMA_REQUESTS_TERMINATED`. Each ambiguous host needs
   its own attestation. This is a restart receipt, not a request to restart.
4. Verify the recovery receipt, cleared exact host claims, workload release and
   live resident/GPU state independently. Do not infer conversation or device
   acceptance from a cleared journal. A batch quarantine with no journal
   record (its owner died before writing one) is journaled by Benchmark
   itself, at startup and every five minutes in the full profile: once the
   batch is terminal and the original owner is no longer live, Core reads the
   exact recovery identity back to the principal that armed it and the
   ordinary worker lifts the quarantine. A reconciled batch keeps the
   `authority_reconciliation_reason` its own code recorded, such as
   `execution_crash`; the worker writes its reason only on a batch without
   one. Any other orphan without a durable
   journal requires owner-led reconstruction of the exact admission proof;
   the worker does not invent it from a host label.

Profiler context recommendations describe their measured workload. A result
measured with one model does not establish that the same context fits alongside
embedding or other pins. Preserve benchmarked Modelfiles. A pin context changes
only through the Profiler proposal described in
[pin context proposals](PROFILER_CONTEXT.md#pin-context-proposals).
