# Scheduled Gmail triage

AgentX Operations invokes one pass with a fresh operation UUID. Disable the prior
scheduler first. Operations owns exclusion, timing and reconciliation. There is
no OpenClaw process, gateway, new service or Telegram delivery in this path.

### Hermes Secretary

Set both `AGENTX_TRIAGE_HERMES_PYTHON` (the pinned Hermes environment's
Python) and `AGENTX_TRIAGE_HERMES_PROFILE` (the Secretary profile directory).
The runner checks the profile identity, Core URL, key source and model alias.
Each classification or archive review runs one Hermes agent turn with the
profile's SOUL in a disposable home. Interactive tools, memory, session history
and fallback providers stay out of this turn. Only AgentX handles Gmail,
sender rules, approvals and action receipts. Missing or incomplete rules
halt scheduled classification. A processed message returned by a stale
search is checked against the native Gmail label ID before writing.

Each Hermes turn has a private intent and completion under the operation
UUID directory alongside its final receipt. These files contain no message
text. Neither a failed turn nor an incomplete profile selects direct model
inference. Installations without either Hermes setting use Core directly as
before. Test an installed Hermes revision with a synthetic model before
changing the scheduled worker.

Use Node.js 24.2 or newer, Python 3, gog and the existing AgentX checkout. Install
the locked TypeBox dependency with `npm ci --ignore-scripts --omit=dev` under
`integrations/openclaw/gmail-secretary`. The runner imports only the shared
[mail handlers](../openclaw/gmail-secretary/README.md) and private-state helpers.
Their location is historical. The optional OpenClaw SDK is not loaded.

Supply `AGENTX_OPERATION_REQUEST_ID` and `AGENTX_LLM_SECRETARY_TOKEN` privately.
The latter is the Secretary's existing bearer for Core's model gateway. Only
`/api/llm/v1/chat/completions` receives it. Core owns admission and the model
behind `agentx-primary`. Mailbox credentials stay with the native readers.

```sh
node integrations/secretary-triage/run.mjs /private/config.json /private/prompt.txt
```

The two absolute paths must name owner-only files. The text file contains
the existing private triage rules. The JSON file contains the existing flat
mail configuration. Provide an explicit `account`, `gogPath` (absolute or
`gog`), loopback `coreUrl`, and absolute paths for `keyringPasswordFile`,
`auditLog`, `evidenceHelperPath`, `triageStateFile` and `evidenceRoot`. Preserve
`readingStateFile` if set, the historical cursor, archive, review status, audit
and journal outbox. Keep the same optional contact-query environment if used.
If present, `agentIds` must include the Secretary. Never copy these private
files into Git.

A pass checks recent Inbox once, reviews up to two issued pages and checks
the oldest backlog at most three times. The first empty result ends each phase.
The existing handlers apply sender rules, follow pinned continuations, verify
message labels and retain journal delivery receipts. A queued journal entry
is still pending. Evidence attribution and the latest issued page constrain
personal proposals. Only restricted thread cards and review-lane email
proposals use Core writes besides the existing triage, journal and evidence
paths. The model receives no callable tools. An empty pass needs no model.

After a complete verified read, a message without subject or readable body
goes to Review with the usual label and journal checks. A subject alone can
still contain a request. An issued blank body page is verified against the
archive and recorded locally with no new findings. Further pages, alternate
MIME parts and attachments retain their normal coverage checks.

If a finding cites an excerpt absent from the issued page, the runner
discards that finding and records an unresolved item for its section.
The native archive keeps the review partial and the other pages can advance.
A task proposal with a mismatched citation still rejects the entire extraction
before any task or review write. Schema and attribution checks still apply.

Success writes one JSON receipt on stdout with `kind=gmail-triage`, the
operation `requestId` and `verified=true`. Exit 2 indicates a launch validation
failure before dispatch. Exit 3 is a confirmed failed pass only with the
[exact failure receipt](../operations/README.md#reconciling-a-stopped-secretary-triage-pass).
A rules refusal before selection needs proof of no journal retry. A rejected
classification or review needs a completed extraction, all prior operations
confirmed and no outstanding delivery. The next scheduled occurrence uses
its own identity. A lost inference, label, card, proposal or evidence reply
remains uncertain. No automatic retry uses the failed operation ID.

The private sibling file `<requestId>.progress` records the last phase,
model and write status and counters without mail content. It helps diagnose
an interruption but never authorizes a replay or releases a worker.
The original intent and success receipt format stay unchanged.
Any other failure, timeout or unconfirmed reply requires reconciliation
using the same ID. Inspect the private receipt in
`<evidenceRoot>/transport-state/gmail-triage/<requestId>.json` and the native
mail audit. Only a verified receipt can be replayed. Never delete a pending
receipt to force a rerun.

Offline checks from the repository root use synthetic providers and temporary
mailboxes only.

```sh
node --test integrations/secretary-triage/*.test.mjs integrations/openclaw/gmail-secretary/test/*.test.js
```
