# OpenClaw report jobs

The configured scheduler runs these scripts and handles delivery of their
standard output. Each script reads Core (or
Leantime) over HTTP, prints a bounded plain-text report and exits `0`. Any
missing credential or invalid required evidence prints one line on stderr
and exits `1`. Dark Squad also reports unavailable monitoring sources.
They only read; none of them changes Core state except `reconcile`, which asks
Core to refresh due Planning metrics.

Instance values (Core URL, Leantime URL and user id, host label, token files,
OpenClaw job ids, delivery targets) belong to the native job configuration
outside Git. Core URLs default to the loopback Core (`http://127.0.0.1:3180`);
`--base-url`, `AGENTX_CORE_URL` or the older `AGENTX_BASE_URL` override it.

| Script | Core routes | Credential |
| --- | --- | --- |
| `agentx_planning_ops.py reconcile` | `POST /api/planning/automation/reconcile` | `AGENTX_MCP_TOKEN` |
| `agentx_planning_ops.py daily-digest` | `/api/reports/daily-digest`, `/api/budget/status` | `AGENTX_OPERATOR_TOKEN` |
| `agentx_planning_ops.py weekly-review` | `/api/reports/weekly-review`, `/api/budget/status` | `AGENTX_OPERATOR_TOKEN` |
| `openclaw_personal_briefing.py` | loopback `POST /mcp` → `personal_briefing` | none, private owner destination only |
| `openclaw_morning_briefing.py` | `/api/reports/morning-brief` | none |
| `openclaw_dark_squad_report.py` | `/api/agent-ops`, `/api/openclaw/status`, `/api/automations`, `/api/budget/status` | none |
| `openclaw_leantime_idea_inbox.py` | Leantime JSON-RPC | Leantime API key file |

## Planning ops

`agentx_planning_ops.py [--base-url URL] [--timeout S] COMMAND` has three
commands. `reconcile [--dry-run] [--force]` reports scanned/updated/skipped
totals and fails when a metric refresh failed. `daily-digest` and
`weekly-review` format the Core reports for Telegram with the local token
budget and cloud observability; benchmark lines name a leader only when it is
full-scope qualified, never from coverage or latency. Output stays under 3,800
characters.

`AGENTX_MCP_TOKEN` comes from the environment or `~/.openclaw/.env` /
`~/.openclaw/gateway.systemd.env`. `AGENTX_OPERATOR_TOKEN` comes from the
environment or `~/.config/agentx/aiops.env`.

## Personal task briefing

`openclaw_personal_briefing.py` relays Core's French text verbatim. A focused
brief contains exactly one reply prompt with the task number and revision
from `focus`, including revision zero. Without a focus there is no prompt.
An inconsistent response fails before printing the brief or replacing the
optional private `--render-receipt` file. This receipt identifies the render.
Delivery and any later task change require separate evidence.

## Morning briefing

`openclaw_morning_briefing.py [--report-url URL] [--timeout S] [--exception-only]`
renders the statement-free morning brief: alert level, message count and cost,
average latency, and the Dreaming Review queue or overdue reconciliation.
`--exception-only` prints nothing when there is no alert, pending review or
overdue reconciliation. The report URL defaults to the Core URL plus
`/api/reports/morning-brief`.

## Dark Squad supervision

`openclaw_dark_squad_report.py [--base-url URL] [--host-label NAME]` summarises,
in French, the pipeline counts, active OpenClaw jobs and AgentX reports, Agent Ops source
health, local and cloud LLM usage, and the disk and memory of the host it runs
on. The first line reads `ATTENTION` or `OK`. Redirects and routes outside the
Core origin are refused. `--host-label` (or `AGENTX_REPORT_HOST_LABEL`) names
the host on the resource line; without it the line reads `Hôte`.

Agent Ops and the runtime status route share Core's native probe. The first
read allows 45 seconds and subsequent reads allow 20 seconds each. A status
timeout or an explicitly unavailable probe produces `ATTENTION` with unknown
gateway and session evidence. Invalid runtime schemas still fail the report.
An unavailable Operations inventory also produces `ATTENTION`. Only active
`scheduled-report` jobs count on the AgentX line. A confirmed outcome requires
the verified scheduled receipt for delivery or intentional silence. A preview
never counts. The first pending occurrence and runs in progress appear separately.

## Leantime idea inbox

`openclaw_leantime_idea_inbox.py` lists up to 50 open tickets of one Leantime
user through `Tickets.getAllOpenUserTickets`, in French, with the Leantime host
as source. It requires:

- `--url` or `LEANTIME_JSONRPC_URL`: the Leantime `/api/jsonrpc` URL;
- `--user-id` or `LEANTIME_IDEA_USER_ID`: the inbox owner's Leantime user id;
- `--api-key-file` or `LEANTIME_API_KEY_FILE`, else `~/leantime-nestor-apikey.txt`
  or `~/.leantime-nestor-apikey`.

Redirects are refused so the key never leaves the configured origin.

## Personal delivery

Use a native **command** with an exact argv on the local Core host. The personal
relay accepts no URL overrides. It reads the task view once and emits only its
validated French text. The technical morning report has its own job.
An optional `--render-receipt /private/path/latest.json` atomically replaces a
private file with the timestamp, digest, line count and original focus fields.
The directory must already exist. Match the digest with the same native run,
resolved destination and delivery status before attributing a delivery.
A render alone proves only composition.

For an explicit reply, use the numeric id and revision in the original prompt
(`#0012 (v3)` means `ref: "0012", revision: 3`). Resolve dates on the local
day of the reply. Confirm the returned task and read the list back. Ask which
task the owner meant if the quoted context is missing or ambiguous. On a
revision conflict, show the current state before asking for a new decision.
Never use the newest render as the target of a reply to an older message.

## Tests

Synthetic tests stub HTTP and contact nothing:

```bash
python3 -m unittest discover -s integrations/openclaw/jobs/tests -v
node scripts/test-native-tools.cjs
```
