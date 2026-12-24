# Read tools for dedicated team consultations

Run one local MCP server per profile with Node 24 or later. Each process
binds to loopback, accepts authenticated JSON-RPC POSTs on `/mcp` and
advertises just its installed tools. The native profile has to share the
server's network namespace. It needs only this one MCP toolset and its own
server key. Keep model credentials separate.

Install dependencies in this directory with `npm ci --ignore-scripts`.
Run `node main.mjs` with a unique `SPECIALIST_PORT`, a random
`SPECIALIST_MCP_KEY` (at least 32 printable characters) and one
`SPECIALIST_ROLE`. Keep secrets outside Git. Bind the corresponding
[Core team route](../../docs/SHARED_AGENT_CAPABILITIES.md#team-consultation-engines)
with `access` set to `read` only after qualification.

| Role | Operator configuration | Tool contract |
| --- | --- | --- |
| `comptable` | `SPECIALIST_CORE_URL` names the trusted Core origin | `finance_ledger` reads supported book filters and qualified coverage. `finance_plan` gets the plan. `finance_alerts` lists stored records, including acknowledged ones, without refreshing or marking them. |
| `secretary` | `SPECIALIST_MAIL_CONFIG` names a local JSON file with `account`, `gogPath`, `keyringPasswordFile` and an independent private `evidenceRoot` | `gmail_secretary_search` reads metadata. `gmail_secretary_read` returns authenticated source pages for a message or thread. Preserve the source hash when continuing. Attachments and drafts are outside this contract. |

The reader uses the existing Finance client and Gmail command builders.
Keep their repository layout, including the Python evidence reader and
its modules under `integrations/secretary`. Mail pages use a private
snapshot cache. The reader never advances the background triage cursor.
The MCP log contains tool names and outcome flags only. Reconcile it with
the native run and domain response before claiming a verified read.
A completed conversation alone cannot prove a business action.

Run `node --test *.test.mjs` for offline checks. Qualify a profile with a
scripted provider before live work. Verify its actual tool list, coverage
on each book or page identity for mail, error handling and a refused edit.
Keep the existing owner for writes, scheduled jobs and message delivery.

## Optional interactive actions

The MCP readers and delegated consultations stay read-only. Install
`actions.mjs` as a separate local process for each interactive role. Use
a fresh, service-managed `RUNTIME_DIRECTORY` (mode 0700), `SPECIALIST_ROLE`
and exactly one matching mail config path or Core origin as above. Do not
give the action process a reader bearer or a Telegram token. Only trusted
local code may access this socket. The host user and the interactive
adapter are part of the trust boundary. Never publish it via HTTP, a
proxy, a generic file tool or a shell.

Mount that directory read-only as `/opt/specialist` in the corresponding
isolated Telegram gateway. Install the
[Hermes plugin](../hermes/specialist-actions) in its private plugins directory.
Set `SPECIALIST_ROLE`, enable plugin and toolset `specialist-actions`, and
create `$HERMES_HOME/workspace/notes` (0700). Use one numeric owner and
one chat, with the native Telegram allowlists. Configure
`approvals.approvers: []` to bind button answers to the initiating actor.
Keep unattended approval denied. Exclude administrative commands, other
plugins, shell, generic files, scheduling and delegation.

The adapter submits a single operation for schema validation, shows the
complete frozen request in a one-time Hermes approval card and confirms
on that same socket only on acceptance. Disconnect or denial before
confirmation abandons it. The worker consumes the answer once before
execution. After an uncertain outcome inspect the source before retrying.

* Secretary can create a short unsent text draft or add one existing user
  label to one verified thread. No send, removal or bulk commands.
* Finance can classify one transaction or add or update one personal plan
  deadline. No payments or shared rules. The plan update checks the previous
  date before applying and verifies the response. Core does not offer an
  atomic conditional plan update. Avoid concurrent edits.
* Both can list, read and create private text notes, and replace a note
  using its current SHA-256. Notes are untrusted and confer no authority.

Run `node --test *.test.mjs` here and
`python3 -B -m unittest discover -s ../hermes/specialist-actions` with Python
3.11 or newer. The tests use synthetic actions and temporary directories.
