# OpenClaw model execution

This native plugin provides model execution without an agent loop and exposes
an expurgated model/agent catalogue to AgentX. Provider transports, authentication
and fixed parameters come from the installed OpenClaw SDK and configuration.

Install this directory with OpenClaw's existing local-plugin workflow. Enable
`agentx-model-execution` in its private plugin configuration. `agentIds` optionally
restricts the auth scopes and agent profiles exposed to AgentX. Set
`maxRequestCostNanodollars` for paid model calls; its default is zero. Never put
provider credentials or instance configuration in this directory.

All three routes under `/api/agentx/execution` require native gateway
authentication. Use `GET /models` for the catalogue, `POST /model` for a
generation and `GET /model-terminal?ref=...` to read terminal evidence.
Keep the gateway private. AgentX's existing gateway URL/token identify the service. The native
agent Responses endpoint retains its existing agent mode and continuity path.

Run `npm test` here. The installed-SDK tests use the actual registry, payload
policy and streaming parser with an intercepted network port. Model mode admits
supported APIs by transport capability. AgentX records the OpenClaw version
in catalogues and receipts. Version metadata does not affect admission or the
target fingerprint.

Google, Vertex API-key, Azure Responses and non-reasoning Mistral transports
also require an executable dependency fingerprint. The hashes bind code,
package resolution metadata and dependency layout while ignoring the
top-level `version` of each manifest. A change to those transport bytes or
their resolution needs the corresponding installed-SDK tests and a matching
fingerprint. Google's SDK and AI transport must resolve the same dependencies.
The client digest extends that evidence to Azure's and Mistral's actual
clients and their runtime/peer dependencies, including Mistral's HTTP and
chat subpaths. Shadow dependencies and unvisited code symlinks close admission.

Azure uses the model's configured route; `AZURE_OPENAI_BASE_URL`,
`AZURE_OPENAI_RESOURCE_NAME`, `AZURE_OPENAI_API_VERSION` and
`AZURE_OPENAI_DEPLOYMENT_NAME_MAP` overrides close admission. The final native
route identity is checked before HTTP. Native thinking/output settings that are
not applied are refused, including a thinking-off request on an opaque alias
that the SDK does not support. Mistral reasoning models and reasoning requests
remain closed. Both APIs refuse seed, topP and JSON and cannot be judges.

For a required Google qualification, run
`AGENTX_REQUIRE_OPENCLAW_SDK=1 node --test test/native-google-qualification.test.mjs`
here. Missing SDK code fails this command. Its synthetic native provider and
intercepted network use no real credential or provider socket; a skipped suite
is not qualification or installed-instance acceptance. This required suite covers
both Google Generative AI and the bounded Vertex API-key path.

Run the suite against the official npm package in a fresh worktree with a
compatible Node.js runtime. A temporary prefix keeps the package and
dependencies separate from installed runtimes. Set `openclaw_version` to
the release under test. Keep package installation scripts disabled.

```bash
openclaw_version=2026.9.4
qualification_dir="$(mktemp -d)"
npm install --global --prefix "$qualification_dir" --ignore-scripts --no-audit --no-fund "openclaw@$openclaw_version"
mkdir -p integrations/openclaw/model-execution/node_modules
ln -s "$qualification_dir/lib/node_modules/openclaw" integrations/openclaw/model-execution/node_modules/openclaw
unshare --user --map-root-user --net sh -c 'ip link set lo up && AGENTX_REQUIRE_OPENCLAW_SDK=1 npm test --prefix integrations/openclaw/model-execution'
```

The complete qualification runs in an isolated Linux network namespace.
The new Azure/Mistral native tests fail before SDK loading when
an external network interface is present. They replace the actual SDK model-fetch
port (replacing global `fetch` alone is insufficient), block sockets and verify
that only synthetic credentials reach the mock. Loopback supports the existing
local HTTP observation fixtures; the namespace has no external network.

Run these commands from the repository root. Keep runtime configuration,
credentials and SDK copies outside Git. CI without an installed SDK may skip
native tests. Use the isolated command to obtain transport evidence for a package.

See [execution sources](../../../docs/EXECUTION_SOURCES.md) for the API,
ownership, budgets, benchmark isolation and observable limitations.

When an SDK final result fails validation, the native plugin saves its exact
result and raw usage privately under
`OPENCLAW_STATE_DIR/agentx-model-execution/terminal-evidence/` (default:
`~/.openclaw/agentx-model-execution/terminal-evidence/`). Files use mode 0600.
The error carries a hash and opaque reference; authenticated operators can read
that reference with `GET /api/agentx/execution/model-terminal?ref=...` without
calling a provider. Core retains this reference with the original failed call.
It proves custody of the SDK result, not valid usage, known cost or successful
execution. Unknown billing and retry fences remain in force. Results lost by
older plugin versions cannot be reconstructed by this feature.
