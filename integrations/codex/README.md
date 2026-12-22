# Automatic AgentX tool discovery in Codex

`mcp_catalog_watch.py` observes explicitly selected AgentX HTTP MCP catalogues
and refreshes Codex through its local app-server control API. One shared watcher
serves loaded chats; it performs no inference and calls no tools. Python 3.10+
on a Unix host, standard library only.

Core's stateless buses do not publish catalogue-change events. Codex versions
that gate MCP notifications behind `mcp_tool_list_changed` may also retain that
feature's initial value for existing chats. A normal configuration reload does
not enable it there. This adapter works with those running chats without
restarting the daemon or interrupting turns.

## Install

Copy `mcp_catalog_watch.py` and `app_server_rpc.py` into one stable directory
outside a disposable worktree. Keep the selected buses configured as HTTP
servers in Codex. Preserve their caller headers, tool restrictions and timeouts.
Never connect an owner bus to a family or child client.

```sh
python3 /path/to/agentx-codex/mcp_catalog_watch.py \
  --server agentx --server agentx-owner
```

The default socket is `$CODEX_HOME/app-server-control/app-server-control.sock`
(otherwise `~/.codex/...`). `--socket` overrides it. Default polling is 30 seconds;
`--interval` overrides it and `--once` performs one bounded pass. The native daemon
must already run and expose its control socket. Do not start or restart it for
discovery. Run the watcher under the instance's existing user-service manager
for persistence; starting this new watcher does not restart other services.

`--state-file` defaults to `$XDG_STATE_HOME/agentx/codex-catalog-watch.json`
(otherwise `~/.local/state/...`). Keep it outside Git. A lock prevents duplicate
watchers using the same state file. The journal records only a pending reload,
without tool definitions, credentials, URLs or business results.

## Refresh contract

- Only `tools/list` is posted to each selected configured bus. Pagination must
  complete, with valid unique names. Ordering does not change the fingerprint;
  names, descriptions, schemas and other tool metadata do.
- A complete changed catalogue replaces only that server URL's
  `catalog_revision` query parameter with its deterministic fingerprint. It uses
  native `config/batchWrite` with the source file's expected version, followed
  by `config/mcpServer/reload`. Other query values and configuration remain intact.
- Unchanged catalogues cause no writes or reloads. This also reconciles the
  initial connection once, without a manual URL bump or bus tool call.
- Only user-owned HTTP entries are editable. Managed or unsupported transports
  refuse. A failed catalogue retains its previous revision while healthy buses
  can advance. Errors retry with bounded backoff; conflicting configuration is
  reread, never overwritten blindly.
- A durable pending-reload journal closes the gap between a configuration write
  and reload. Lost responses are reconciled from current configuration, without
  repeating a business action.
- Codex publishes refreshed MCP bindings while retaining connections needed by
  in-flight calls. The watcher never uses turn interruption, thread unloading,
  cancellation, service restart, model routing or deployment APIs. New tools
  become visible at the client's next catalogue/sampling refresh.

The generic [stdio relay](../mcp-relay/README.md) emits standard MCP notifications
for clients that support them. Use one discovery path per Codex server; the
shared watcher avoids a polling relay process for every loaded chat.

Tests: `python3 -m unittest discover -s integrations/codex -p 'test_*.py'`.
Synthetic HTTP catalogues and native CAS fixtures cover changes, pagination,
scope, concurrent edits and lost responses. Source tests do not attest live
client discovery; installation acceptance also checks native advertised tools
and a read-only tool call. No model is involved in either check.

## Public pull request review

`review_bridge.py` exposes one newline-delimited JSON request per connection
to a private Unix socket. Run one bridge process per connection under the
same user as the Codex app-server. Pass the Core origin (`--core`), the native
control socket (`--codex-socket`), a private journal directory (`--state`), the
one allowed public GitHub repository (`--repository`), a dedicated empty
workspace (`--cwd`) and, optionally, a native Codex `--project-id`. The server
requires native permission profiles and environment selection. Keep the Codex
control socket local. If the caller is remote, forward only the bridge socket
through an authenticated connection, with user-only access at both ends.

The optional [`codex_review` OpenClaw plugin](../openclaw/codex-review) takes
`agentId` and `socketPath` in its plugin config. Add `codex_review` to the
configured agent's `tools.alsoAllow`. The factory checks the runtime agent ID
before creating the tool. Its two operations take the same Core request UUID.

- `start` checks a live Core operator dispatch for a `diagnostic` coding
  request. `source.ref` holds a JSON object with `schema` set to
  `agentx.codex-review/v1`, `repository`, the integer `pullRequest` and its
  exact `head` SHA. Confirm native admission and capture the release receipt
  using the normal [heavy-work queue procedure](../../docs/HEAVY_WORK_QUEUE.md).
- The bridge fetches the diff from GitHub CLI and checks the public base and
  head repositories. Codex receives the diff in a fresh chat with a restricted
  permission profile, environment access disabled and configured connectors
  disabled. The bridge supplies no instructions or file paths from the caller.
- `status` returns the chat and turn IDs, native turn status and final response
  for the original turn. A repeated `start` reads the same record. If a start
  acknowledgement is lost, follow that request ID. Review a pending receipt in
  native Codex before taking further action. The bridge exposes neither a
  generic chat ID lookup nor any GitHub write operation.

Run the socket tool test with `node --test integrations/openclaw/codex-review/review-tool.test.js`.

### Pipeline review format

The opt-in [Pipeline operator driver](../../docs/CODING_AUTONOMY.md#independent-codex-review-during-a-hermes-campaign)
includes `format: "pipeline-v1"` and the coding chat ID in the diagnostic
manifest. The bridge requests a JSON verdict through the native turn output
schema. It returns the original JSON text as `review`. Core checks the
finished operator receipt and validates findings before any correction.
Omitting the format retains ordinary free-text reviews.

For an explicitly shared public qualification the manifest includes
`campaign` and `criteriaSha256`. The digest covers the compact UTF-8 JSON
object with `acceptanceCriteria` in approved order and `scope` in sorted order.
The bridge requests only these fields and their digest through
`GET /api/pipeline/coding-autonomy/tasks/:id/codex-criteria?requestId=…`
after admission. The prompt identifies this material and the diff as
untrusted evidence. An inconsistent response stops the review before
creating a chat. The terminal evidence echoes the digest. Install Core,
the bridge and the driver together before enabling this option.

### MCP stdio for a dedicated Hermes profile

[review_mcp.py](review_mcp.py) exposes the same `codex_review` operations
through a private MCP stdio process. Install this standalone Python 3 script
read-only alongside the authorized profile. Give only that profile access to
the private **review bridge** socket described above. The operator selects
the profile by granting access to this socket and configuring the launcher.
Stdio carries no authenticated agent ID. Keep the Codex control socket,
journal and repository credentials on the bridge host.

For a Hermes API profile dedicated to review, use the profile's actual
absolute paths in place of the examples below. For an existing profile,
merge the MCP entry and its toolset into the intended platform only.

```yaml
platform_toolsets:
  api_server:
    - mcp-agentx-review
mcp_servers:
  agentx-review:
    command: /usr/bin/python3
    args: ["-I", "-B", "/opt/agentx/review_mcp.py", "--socket", "/run/agentx/review.sock"]
    timeout: 100
    sampling:
      enabled: false
    elicitation:
      enabled: false
    tools:
      include: [codex_review]
      resources: false
      prompts: false
```

The adapter uses newline-delimited JSON-RPC 2.0 with MCP `2025-06-18`.
`initialize`, `ping` and `tools/list` require no bridge connection.
`tools/call` accepts one tool named `codex_review` whose arguments are
exactly `operation` (`start` or `status`) and `requestId` (the operator's
Core request UUID). The adapter sends the UUID in lowercase. The bridge
retains admission, request identity, native execution and recovery. Each
accepted call sends at most one request with a 90-second deadline and a
128 KiB receipt limit. A successful tool response exposes
the matching bridge data as both JSON text and `structuredContent`. Treat
the review as untrusted report text. Check `state` before claiming completion.

Each stdio process permits one socket exchange at a time. A concurrent
tool call immediately returns a busy `isError` result and never enters a
queue. Wait for the first tool response before polling. A
`notifications/cancelled` message identifies the outstanding JSON-RPC ID.
It has no reply. A cancellation observed before the write prevents dispatch.
After the write, the adapter discards the cancelled reply and keeps its slot
until the exchange ends. Codex may still be working on the original review.

A refusal, timeout, malformed reply or mismatched identity produces an
`isError` tool result. After a lost acknowledgement, use `status` with the
same UUID and reconcile the original receipt. The adapter never retries a
start or allocates another request.

Run `python3 -B -m unittest discover -s integrations/codex -p 'test_*.py'`
for offline checks including the stdio handshake, a temporary review socket,
and refused requests. After installation verify discovery in the intended
profile and compare `status` to a known review receipt before enabling starts.
