# Hermes image specialist

Hermes runs in a dedicated profile. The specialist develops image
briefs and gives ComfyUI workflow advice. AgentX Core retains image generation,
GPU admission, recovery and the archive.

Install Hermes using its official installer, create a dedicated profile, configure
the reasoning provider on the host, and install the official optional `comfyui`
skill. Copy `skills/agentx-images` into that profile's skill directory. Keep its
credentials and runtime state outside this repository.
Deploy `worker.py` with `local_studio.py`, `studio.py`, `text_policy.py` and `inspection.py` from the
same AgentX revision. The siblings validate lettering/budget and closed reference
inspection evidence; they contain no provider credentials or native routing changes.

`worker.py` accepts `{action: "consult", prompt, status}` or
`{action: "plan", request, status, actionKey}` on stdin. It serializes consultations
for the configured profile, bounds the Hermes run, and consumes the official
stream-JSON protocol. Planning returns text containing a JSON plan; the caller
validates the plan before submitting anything. A supplied native action key
retains the exact plan across retries and refuses a changed brief or a changed
version 2 inspection result. Planning and consultation request the skills and vision toolsets.
The worker requests neither terminal nor generation tools.

For a Linux local-only studio set `IMAGEX_LOCAL_PORT` to the trusted Core
loopback port. Install PyYAML and bubblewrap. Pin both the profile and auxiliary
vision to the same local Core alias and explicitly clear their fallback lists.
The worker validates both routes, refuses unqualified cached plans and runs
the CLI with an isolated loopback network and a private bridge to that port.
Failure to enter the namespace stops the consultation. The routing field records
the enforced worker policy. Only Core can attest to the inference destination
behind that port. The standalone CLI is outside this wrapper. To exercise the
network boundary with a simulated failure set `TEST_STUDIO_NETNS=1` when
running `test/test_local_studio.py` on a host with user namespaces.
An optional `request.textPolicy` carries Atelier's checkbox, strategy and exact
labels. Enabled planning returns a `textPlan` alongside the visual prompt;
Core and the gateway validate it before application. Hermes preserves supplied
spelling and placements, recommends one or two passes for automatic mode and
never runs the second pass. Atelier adds those labels as editable browser layers
after a verified text-free image. Disabled text omits `textPlan`; exact-text
constraints conflict with this choice. Draft context carries the same policy
through consultations. See [the Atelier contract](../../docs/LOCAL_IMAGES.md).
Core planning requests include `renderBudget` with the canonical visual-description
limits for each available lettering strategy. The worker uses these limits instead
of its fallback reserve. The limits cover the current labels; additions or longer
placements consume extra space, and the actual returned plan is validated again.

Configure `HERMES_BIN`, `IMAGEX_PROFILE` and `IMAGEX_HOME` in the host wrapper.
Set `IMAGEX_RUN_BUDGET_SOURCE=profile` when the installed CLI reads its
execution budget from the profile. The worker keeps its transport deadline.
Other installations keep the 120-second CLI budget.
The profile needs `config.yaml` and a `workspace/` directory. Configure `AGENTX_URL`
for `images.py`, which provides current status, workshop inspection, idempotent
creation, operation observation and SHA-verified image download. It never retries
mutations. Download refuses incomplete operations and existing output files.
The client also reads history, saved drafts/details and l’Atelier's six brief
starters. `export ID --output NEW_DIRECTORY` verifies and saves the recorded
manifest, graph, references and output without dispatching anything. A missing
historical export or mismatched part refuses the entire bundle. Export contains
the original reference bytes and metadata; store it with the image's privacy.

L’Atelier offers the same editable starters for illustration, product photography,
short lettering, targeted editing, two-image composition and variations. Applying
a starter replaces only the brief, preserving the selected references, profile,
format and seed. It does not submit a generation. Profile suggestions resolve
against the current workshop by model family, without pinning an instance model.

The optional `integrations/openclaw/imagex` plugin registers the private owner
`imagex` tool: consult, create, profiles, status and cancel. Its image operations
reuse the existing conversation scope, native identities and media delivery
adapter. The specialist chooses only configured profiles and preserves explicit
profile/dimension requests. The existing `local_image` path remains available.

The Atelier embeds imageX chat, editable brief proposals, an operational console
and a read-only profile document viewer. Hermes advises; AgentX owns canonical
`image-workshop` conversations, idempotent turn acceptance and image operations;
ComfyUI renders locally. Apply a proposal explicitly, then use the normal creation
button. Applying preserves the recipe, format, seed and reference selections.
Changed draft context blocks stale application. Images retain a server-verified
link to the completed proposal, including whether its prompt was edited.

Atelier accepts a working brief and consultation message up to 32,000 UTF-16
units each. The composed working brief includes its explicit constraints in that
budget. Hermes prepares a final render prompt within 8,000 units, including the
constraint block; applying remains an explicit user action. Core preserves the
full current input and removes only older complete history pairs when necessary
to fit the installed Studio transport bounds. If the current envelope alone is
too large, it refuses before saving a turn or invoking Hermes. The native imageX
tool retains its existing 8,000-unit input contract.

Set `AGENTX_IMAGEX_SOCKET` to the absolute path of the private Unix socket
served by [the studio relay](image-studio-relay.mjs). Core uses that socket
exclusively when configured. The relay reuses the Studio contract from
`integrations/openclaw/imagex` without starting an OpenClaw process. On
installations without a socket, Core can still use `OPENCLAW_GATEWAY_URL` and
the server-only `OPENCLAW_GATEWAY_TOKEN` for the same
`POST /api/agentx/imagex/studio` route. The worker wrapper must forward `"$@"`.
`--events` exposes bounded JSONL operational events while the default native
tool protocol remains JSON. Tool events contain only names and durations.
Tool arguments, outputs and stderr are excluded. A restart marks an unfinished
text consultation interrupted. A reference inspection retains its durable native
identity and unknown dispatch fence; it never repeats inference automatically.

Read-only `describe` and `resource` actions disclose selected model configuration
and five allowlisted documents: SOUL, the AgentX and ComfyUI skills, the capability
notebook and specialist memory. They exclude credentials/config file contents,
arbitrary paths, oversized files and links outside the profile. The dashboard
distinguishes configured routing from the model declared at Hermes startup;
that declaration does not attest an actual fallback. The consultation receives
bounded successful conversation history and current recipe evidence, with no
reference image bytes, private worker addresses or general owner conversations.
On explicit request, Core analyzes the selected images with AgentX Vision
before Hermes reasoning. The relay and worker both validate the version 2
`referenceInspection` envelope. It carries bounded advisory text, ordered
verified metadata and a completed vision receipt for `agentx-primary`.
Hermes attributes the analysis and keeps the uncertainty of the observations.
Without evidence it must leave the visual content undescribed. Both readers
also accept the original version 1 OpenClaw Main envelope for rollback.
`describe` reports `referenceInspectionEvidence: 2` for the worker's protocol.
It does not attest model availability. `visualInspection` remains false for
the text specialist. Profile editing remains in the native dashboard.

When the instance runs the official `hermes dashboard`, set `HERMES_PUBLIC_URL`
to its browser-facing URL (including any reverse-proxy prefix). Atelier shows
an external management link with the `imagex` profile selected. Its fallback is
`HERMES_DASHBOARD_URL`; no credentials or query tokens enter the link. Hermes
retains its native authentication and profile management. The Atelier's saved
conversations remain in Core; Hermes's dashboard shows native execution sessions.
The shared full-profile navigation also exposes Hermes through
`/api/hermes/control-launch`, which redirects to that public URL without query
tokens. An internal `HERMES_DASHBOARD_URL` alone enables status probes, not a
browser launcher. Core, Benchmark and RAG consume the same launcher catalogue.

Run `python3 -m unittest discover -s integrations/hermes/test`,
`node --test integrations/hermes/test/*.test.mjs` and
`npm test --prefix integrations/openclaw/imagex`, along with the personal harness
suite when changing its shared adapter. Installation, native tool availability,
reasoning-provider access and a completed restored image each need live checks.

## Updating an existing imageX installation

Prepare the reviewed Core build, the relay and the Hermes sibling files above
from one revision. The relay imports `studio.mjs`, `inspection.mjs` and
`expert.mjs` from `integrations/openclaw/imagex`, plus `image-text-policy.js`
and `image-brief-constraints.js` from `core/public/js`. Keep those relative
paths. Stage these local artifacts and record their source digests before
requesting the instance's maintenance window. Preserve the current Hermes
executable, profile, `config.yaml`, provider choices, environment, credentials,
workspace, memory and existing skills. Keep all instance paths and receipts
outside public Git.

Under the native service owner, stop the affected consumers, snapshot their
current code and skill files, replace the relay modules and reviewed worker
siblings through their existing installation mechanism, and update the existing
`agentx-images/SKILL.md`. Start the native owners with fresh processes, then the
matched Core build. A partial deployment must not advertise inspection as
installed. Roll back all matched artifacts together through those same owners.
Preserve canonical unknown-execution fences and coordination records.

Verify inventory without inference. Confirm that sibling hashes and imports
match the reviewed revision and the active wrapper forwards `"$@"`. Check that
`describe` reports the expected `imagex` profile and
`capabilities.referenceInspectionEvidence: 2`. Check resource receipts against
the installed AgentX skill. Confirm all five resource entries
(identity, AgentX skill, ComfyUI skill, notebook, memory) retain their prior
availability; this change creates neither a new skill collection nor a new
reasoning profile. Compare disclosed routing/fallback fields with the snapshot,
and verify the configured studio transport and matched Core
status. `visualInspection: false` still means Hermes receives text evidence.
Source tests and read-only inventory do not attest a live vision result.
Native acceptance uses a separately authorized queued synthetic-reference
campaign and retains its original request and native result identity.

The optional [dashboard voice plugin](dashboard-voice/README.md) adds browser
microphone and speaker controls to Hermes's existing terminal chat using the
same AgentX speech stack and personal voice settings as `/dad`. It does not
create a second chat, provider or data store. Its reviewed generic host patch
supplies the native chat slot context and retains explicit named-profile aliases.

### Personal memory in a Telegram direct message

The owner-memory-turn plugin excludes messaging by default. A personal profile
may explicitly enable `plugins.entries.agentx-owner-memory-turn.settings.allow_telegram_dm`
with a YAML boolean. Set `TELEGRAM_ALLOWED_USERS` and `TELEGRAM_ALLOWED_CHATS`
to the same single numeric owner ID in the private service environment. A direct
message needs matching chat, user and actor bindings in the native gateway.
Multiple IDs, groups, delegated turns, external fallback routes and missing
bindings cannot request owner notes. The dashboard option remains independent.
Recheck binding with the native runtime test before changing Hermes versions.

An optional `telegram_host_confirmation` setting in the same plugin entry applies
to personal Telegram host tools. Enable it only together with the owner DM
setting above. It takes effect on plugin load. Leave it unset to retain native
behavior. `changes` asks about each script, shell command, file write or patch,
delegation, process change, skill change and scheduler call, except for a short
literal set of diagnostics and process status reads. `all` also asks about those
shell diagnostics. A long command that cannot be shown in full may be refused
by the native client. An approval never replaces native denials or domain grants.

The hook requires the native one-shot human gate, a live notification callback
and the same bound approval session. An incompatible gate refuses protected
actions. Verify the plugin loads on the selected runtime. This is an approval
step for named tool calls, not OS isolation. It does not inspect child effects
of an approved script, slash commands, other plugins or Core operations.
Do not grant tools based on this hook alone.

### Single-use approvals

On a dedicated single-profile gateway, install `interactive-once` as
`agentx-interactive-once` and enable it explicitly. Start a fresh process with
an empty command allowlist and manual approval mode. The adapter limits native
interactive approval cards to one action. An engine without the native
`once_only` option refuses those actions. It leaves unattended resolution,
the deny floor and slash confirmations under the profile's native controls.
Do not enable it in a process serving multiple profiles. Run the native test
with `TEST_HERMES_APPROVALS=1` and a disposable Hermes home on upgrades.

### Runtime drift

`python3 -B runtime_inventory.py SPEC` reads a trusted local JSON object or its
file path. Each operator-defined name specifies an absolute or home-relative
`path` and a `kind`. Use `git` for HEAD and a dirty flag, `packages` for installed
distribution names in an environment, `file` for a SHA-256 digest or `tree`
for selected source, skill and unit files. Use narrow roots with no credential,
data or history directories. A resolved link target is part of the evidence.
A package list identifies installed versions, not file integrity.

Store the result privately. Passing `--check BASELINE` reports changed labels
and exits 1 on a difference. Missing inputs or read failures also fail the
command. Review differences before recording a new baseline. The inventory
never installs packages, imports the target runtime, starts a service or calls
a model.

### Operator diagnostics

Run `diagnostics/read.py --serve CONFIG` in a separate, operator-owned
socket-activated unit with the accepted socket on stdin and stdout. Keep the
socket private. The trusted JSON selects a compose project, unit, absolute
maintenance action executable and a `reads` map from approved service aliases
to container names. Install executable copies named `docker`, `systemctl` and
`agentx-action` in the gateway's read-only path. Set
`AGENTX_DIAGNOSTIC_SOCKET` inside that gateway.

The reader permits project listings, bounded logs, container state, one
unit's status and operator status. The caller cannot pass an environment,
compose file, arbitrary Docker arguments or a mutation to the operator.
Protect separate resources at the OS level. A diagnostic client alone
cannot remove existing access. Keep the native maintenance CLI outside
the conversation process, review each requested mutation with the owner,
then use the approved operator action and its lease and release receipt.

### Content-free tool evidence

`tool_trace.py STATE_DB PROFILE --summary` opens a trusted native session
database read-only. Use a SQLite version able to read the native schema with
trusted schema disabled. It selects the source, user-turn boundary, tool
identifier and native metadata. It never selects text, arguments or output.
Detailed output contains pseudonymous identifiers. Store it privately.

A verified Core run stream keeps up to 256 calls in the current
`hermesRuntime.toolTrace` and marks truncation. Use the deployed profile
suffix from `hermes/<profile>`. A matching native run, session key, call ID
and tool are required for the Core projection. Use `--core FILE` with this
array to distinguish typed and voice API turns. Previous sessions without
matching evidence stay under `api`. A Telegram or terminal origin comes
from native session metadata. No attribution field is used for authorization.

Supply `--operator FILE` once per original maintenance receipt. A completed
lease is an operator response, never proof of an end effect. A return from
a model tool also leaves the business effect unconfirmed. Use `--effects FILE`
only with independently checked native receipts. The trusted projection is
an array of call, profile, channel, turn, tool, receipt (digest) and outcome
(confirmed, failed or refused). This reader checks correlation, not authenticity.
Never import a projection from a prompt, tool output or caller header. Reused
IDs and mismatched evidence become conflicts. This is an on-demand audit,
not a replacement for domain receipts or the global usage counters.

### Reviewable profile changes

The optional [profile operator](profile_changes/README.md) handles a single
existing file per owner decision. Keep it outside the chat namespace.
For a local, read-only inventory, run `python3 -B skill_catalog.py ACTIVE BUNDLED OPTIONAL`
from this directory. Pass the three skill directories for the same release.
A former entry was seeded according to the native manifest. Unattributed
copies remain local pending review. Fingerprints cover all regular assets,
including references. Preserve duplicate names for manual reconciliation.
