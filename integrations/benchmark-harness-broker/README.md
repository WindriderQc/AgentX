# Benchmark harness broker

This optional host process serves the existing AgentX Benchmark target catalog
and WorkerEnvelope/WorkerReceipt contracts. Hermes runs local native cells
and isolated subscription calls as separate targets. The broker also supports
isolated Ollama cells and legacy catalogs. A Hermes-only installation does
not require an OpenClaw package, gateway or account.
Historical broker wire identifiers remain compatible with existing receipts.

The broker binds to loopback by default. Fixed executor paths and profile/runtime
pins, bounded process execution, private per-cell workspaces, capacity locks,
claim ownership, target identity and spend grants retain their source checks.
Native agent results remain distinct from isolated model scores and cannot serve
as an isolated judge. No model download or paid request occurs during installation.

## Executable repository cells

When native agent execution is qualified, a cell for an executable prompt pins a
product repository fixture id and fingerprint in its WorkerEnvelope. The agent
receives the project in a private workspace with hidden tests withheld. After the turn, the adapter captures the
edit and grades it against an independent original fixture snapshot, including
public/hidden tests, regression checks and allowed edit paths. The receipt keeps
patch and fixture digests, test status and whether the executable contract passed.
A correct final explanation cannot replace a passing verifier. Native receipts
remain distinct from isolated model quality rankings.

### Publish a local Hermes candidate

Install the Hermes runtime with its `revision`, `workspace` and `venv` under
one absolute root. The broker host needs Linux Bubblewrap, Git and Node.
Include the product's repository fixtures, verification services and shared
modules in the deployment. Use a private catalog with permissions 0600.
Obtain the fingerprints of the current local native target and any disabled
cloud native entry from that catalog. Preserve the original pins for rollback.

```sh
node materialize-hermes-native.js "$CATALOG" "$RUNTIME_ROOT" "$CORE_ORIGIN" "$LOCAL_FP" "$DISABLED_FP" --host "$OLLAMA_ORIGIN" --preview
```

The preview reads Core host preferences, loads the installed Hermes tool
schemas offline and prints the proposed target and profile digests. It
does not change the catalog or call a model. The selected host must be
eligible for an exclusive Benchmark claim and have one conversational pin
with positive context. Protected household hosts cannot run this candidate.
The `agentx-primary` alias in this profile refers to the selected host's pin.
`modelVersion` is the SHA-256 of the resolved model name. It cannot establish
an artifact digest.

Deploy the Core bridge and Benchmark client. Repeat the command without
`--preview` to publish. Omit the disabled fingerprint if there is no such
entry, and both fingerprints for an initial installation. Replacing an existing
Hermes profile requires its current target fingerprint. Publication rechecks
the host pin through `GET /api/llm/benchmark/native?host=…` and verifies the
runtime and profile files. An atomic update retains unrelated targets,
including the isolated subscription. Keep the returned digests and private
backup at `$CATALOG.before-hermes-native-PRIOR_SHA256.json`. A periodic
catalog refresh can run `validateNative(entry)` offline. A changed pin, runtime
or adapter requires review and publication of the new target.

Benchmark opens a cell budget from the WorkerEnvelope and passes the selected
host's claim to the executor. The Hermes process has no network, model
credentials, persistent profile or access to the hidden tests. It can use
`read_file`, `write_file` and `patch` within its temporary workspace. Its
parent sends each turn to `POST /api/llm/benchmark/native/chat`. Core checks
the exact pin, context, admission, claim and budget before dispatch. The
executor accepts only a matching local reply. The client compares turns,
tool calls and token counts with Core's closed budget. A cloud native agent
cannot use this profile.

Hermes answers a call to an unknown tool with an error. The worker does the same
when a call has no `path`, leaves the workspace or carries an argument missing
from the tool's schema. Such a call never runs. The model can correct it, and it
still counts towards the turn, tool-call and token limits. The receipt lists the
refusals in `toolErrors` as tool, reason and count, without arguments. A failed or
timed-out cell returns them in `failure.toolErrors`.

### Verify one repository cell

Reserve the host and service window in the heavy-work queue first. From the
Benchmark service, use a unique stable batch id and the published target
fingerprint. Preserve the private event stream and broker audit log.

```sh
node scripts/hermes-native-smoke.js "$BATCH_ID" "$OLLAMA_ORIGIN" "$TARGET_FINGERPRINT" sum-sign
```

The smoke command acquires the native workload admission and host claim,
maintains the heartbeat, runs one graded cell, drains heartbeats and verifies
the claim restoration receipt and workload release. Require a successful
exit and the final `verified` event. If interrupted, reconcile the original
request id `benchmark:$BATCH_ID`, cell id and release receipts with Core
before considering a new test.

### Compare thinking off and on

This trial runs paired cells on the harder opt-in repository fixtures. Both
arms use the model's default sampling and the same seed. `off` keeps the coding
worker's 4,096-token reply allowance. `on` allows 32,768 tokens per reply. A cell
ends after 600 seconds.

```sh
node scripts/hermes-thinking-trial.js "$BATCH_ID" "$OLLAMA_ORIGIN" "$TARGET_FINGERPRINT" 1 > round-1.jsonl
node scripts/hermes-thinking-trial.js summary round-1.jsonl round-2.jsonl
```

Each round needs its own batch id and attempt number. It holds the host for every
cell, then releases it once. A failed hidden test, truncated reply, exhausted
budget or timeout is recorded against its arm. Any other error stops the round,
because it says nothing about the model. Reconcile that round before starting
another with a new attempt number. Each cell lists its refused tool calls, and the
summary counts them by reason for each arm.

The summary compares complete pairs only. It refuses mixed targets, fixture
versions or parameters and lists batches without a `verified` event. Attempts on
the same fixture are not independent, so read the per-fixture counts together
with the exact paired p-value.

## Instance configuration

Keep catalogs, credentials, installed runtime paths, audit rows and spend ledgers
outside Git. Use `benchmark-harness-broker.env.example` and the service example
as templates for the chosen account and checkout. The source has no npm runtime
dependencies; run `node server.js` with the explicit environment injected.
Do not source an untrusted env file as shell code.

### Legacy OpenClaw deployments

The following commands apply only to operators retaining an older runtime.
Copy `profiles/openclaw-native-v1.example.json` outside Git and replace its example
model, context, host and parameters with the accepted instance profile. The
materializer now requires that explicit profile; it cannot silently select a
former operator's model or endpoint:

```bash
node materialize-openclaw-catalog.js /absolute/openclaw.mjs /external/targets.json /external/local-profile.json
```

Additional absolute profile paths append named subscription targets. Each profile
must select its auth-owning native agent and supported billing policy; private
authentication is not copied into the public catalog. The actual installed OpenClaw schemas and runtime
files are inspected and pinned when this command is explicitly run.

`targets.example.json` is disabled example data. Replace its placeholders and
recreate pins for every deployed executable/profile, including dependencies such
as `shared/agentxClaimAttestation.js` for the isolated Ollama executor. Local
execution still requires a live matching Core host claim. The native OpenClaw
local profile requires Core's runtime bridge, whose activation is a
separate prerequisite; do not bypass it with an uncoordinated Ollama call.

Cloud model targets are projected from the native execution catalogue:

```bash
node materialize-openclaw-model-catalog.js /external/new-targets.json /external/existing-targets.json
```

After updating the native executor to 2.4.0, regenerate the native CLI catalogue
first, using `materialize-openclaw-catalog.js` and the accepted profiles. Pass
that fresh catalogue as `/external/existing-targets.json` to the model
materializer. It preserves native entries verbatim, so running only the model
materializer leaves their previous availability and pins unchanged. Stale
executor pins prevent the broker from loading the catalogue, including its
isolated model entries.

This command reads the private OpenClaw gateway, preserves existing local/native
agent entries, and creates bounded, pinned model profiles outside Git. Fixed
routing, native billing and a current observation window are required. It does
not contact a provider or execute a model. Paid model execution retains the
existing signed SpendGrant plus the native per-request ceiling. For native agent
benchmarks, the agent materializer marks local Ollama targets available.
Execution still requires the legacy `/api/openclaw-ollama` bridge and a Core cell budget.
Subscription and paid cloud targets keep their billing metadata and remain
unavailable for native agent benchmarks.

### Refresh a disabled subscription agent

After changing an existing subscription agent's primary model, run the
following command with the broker's gateway environment and absolute paths.
It can also run after the periodic model refresh.

```sh
node sync-openclaw-subscription.js /absolute/openclaw.mjs /private/openclaw.json /private/targets.json AGENT_ID
```

The command checks that the exact agent and the model in OpenClaw's current
catalogue agree with the configured subscription selection. It keeps the
broker's existing profile policy and takes no credentials, fallback routes
or tool grants from the live agent. A change creates a private profile
named by its digest and replaces only that disabled native target. The
previous profile, other targets and catalogue dates remain intact. A
repeat with the same inputs leaves the files unchanged. No provider call
or model qualification takes place.

The subscription command and in-place model refresh share a short
`.publishing` lock. A concurrent change leaves the newer catalogue in place.
Retry against the current files. If an interrupted publication left a lock,
confirm both writers are idle before removing that lock.

### Publish an isolated Hermes subscription candidate

Use the immutable settings from [the Hermes subscription owner](../hermes/subscription/),
a private catalogue with a current observation window, and a provider/model
listed in those settings. The optional last argument is required to replace
the **same** included OpenClaw model. Obtain it from the reviewed target's
`fingerprint`. Omit it for a new selection or an idempotent verification.

```sh
node materialize-hermes-subscription.js /private/subscription.json /private/targets.json AGENT_ID PROVIDER/MODEL OLD_FINGERPRINT
```

This command checks the local runtime and profile pins and publishes by
atomic rename. It keeps other entries, timestamps and receipts untouched.
It sends no prompt, refreshes no bearer and grants no campaign approval.
The printed JSON names a new `hermes-subscription-…` target. An existing
ranking plan must be reviewed separately to select it. Its `harness:hermes`
results stay separate from earlier OpenClaw runs.

Keep the first successful publication's `priorSha256` and `publishedSha256`.
Its private backup is stored beside the catalogue under
`targets.json.before-hermes-PRIOR_SHA256.json`. While the previous pins
are still available and the catalogue is unchanged, undo that publication
with the following command.

```sh
node materialize-hermes-subscription.js --restore /private/targets.json PRIOR_SHA256 PUBLISHED_SHA256
```

Restoration verifies both digests and loads the prior catalogue before
publication. It restores catalogue metadata only. It cannot revert a token
rotation. Keep one active OAuth owner and reconcile its current grant
before re-enabling any previous consumer.

Each admitted cell checks Core's cloud spending gate before resolving
Hermes OAuth and again before the single Codex Responses POST. It sends
one user text with low reasoning effort and no agent instructions, tools,
storage, retries, fallback or judge role. The subscription carries zero
marginal cost. The provider's generation ceiling is fixed. An answer that
exceeds the requested limit, including reasoning, fails the usage check.
The rotating private store stays outside the profile and runtime pins.

### Publish an isolated OpenClaw subscription candidate

An operator can publish a single explicit model from a separately installed
OpenClaw runtime. Use the runtime package directory, the private OpenClaw
configuration, the existing broker catalogue, the account-owning agent and
the exact provider/model reference.

```sh
node materialize-openclaw-subscription.js /absolute/node_modules/openclaw /private/openclaw.json /private/targets.json AGENT_ID PROVIDER/MODEL
```

Discovery verifies the subscription route. The broker records a candidate
with zero marginal cost under that subscription, without judge privileges.
The profile contains the selection and its fingerprint. Credentials remain
in the runtime. Repeating the command with the same profile preserves the
target identity. A competing target or a changed profile under the same ID
blocks publication.

Periodic gateway refresh checks the independent runtime files, adapter,
profile and attestations against the published entry. A mismatch removes
the candidate until explicit rediscovery. The private catalogue retains
its reference in `reservedSubscriptionRefs` so future refreshes cannot
silently select a metered gateway route. Publication sends no benchmark
question and starts no campaign.

Direct OpenRouter execution, its provider key and its model-specific materializer
are retired. Historical results and their exact former provider/cost provenance
remain unchanged. Native SDK receipts identify the selected route, retain cache
usage and explicitly leave the served revision/upstream identity unobserved.
See [execution sources](../../docs/EXECUTION_SOURCES.md) for parameter limits and
migration validation.

To connect an installed broker, supply these external Benchmark Compose inputs:

```dotenv
BENCHMARK_HARNESS_ENABLED=true
AGENTX_BENCHMARK_HARNESS_URL=http://host.docker.internal:3091
```

Choose the actual private, reachable endpoint. A loopback-only native broker is
not automatically reachable from a Linux container; use the instance's existing
private proxy/network arrangement. Never expose the broker publicly. Its default
feature flag in AgentX is false. Keep the signing key on the broker, outside the
Benchmark container.

## Verification

`npm test --prefix integrations/benchmark-harness-broker` exercises synthetic
executors, claims, target pins, stream/cancellation bounds, spend isolation and
the installed-module catalog fixture. Windows skips the POSIX descendant-process
termination check; the existing Linux Core CI job runs it through integration
tests. These checks do not validate real GPU, native subscription or paid behavior.

Before running a live cell, obtain campaign approval and follow the
[heavy-work queue procedure](../../docs/HEAVY_WORK_QUEUE.md).

When installing a new broker source, keep the accepted runtime/profile settings
and the audit/spend ledgers, repin and validate the external catalog in the order
above, then receive the installed availability and pins. Native agent cells stay
unavailable; real cells require a qualified route and its normal admission.
To back out, disable `BENCHMARK_HARNESS_ENABLED`, stop the broker and restore the
accepted pins without deleting receipts or spend history.
