# Native memory review collectors

These stdlib Python collectors submit bounded, sanitized observations to Core's
existing `/api/memory-review` service. Core owns candidate validation, review,
policy, application and receipts. Runtime-local targets are proposals for their
owning runtime; this collector never edits native memory databases or selected
note stores.

An observation exceeding the text bound is rejected as oversized. The original
source remains untouched; a shortened prefix is never submitted as evidence.

From this directory, `python -m memory_review --help` lists the existing collect,
run, report, digest and watermarks commands. Start with an explicit source and
`collect --dry-run`. Nothing installs a scheduler. The default Core target is
loopback port 3180; set `--agentx-url` for the intended instance. Synthesis needs an
explicit accepted model and Core's OpenAI gateway: set
`AGENTX_LLM_MEMORY_REVIEW_TOKEN` to the token of gateway client `memory-review`;
synthesis refuses without it. Shadow mode is the default and this CLI has no apply/approve
command.

## Scheduled shadow reconciliation

From this directory, `python -m memory_review.reconcile --model agentx-primary`
reconciles the existing UTC daily key submitted by both coding collectors.
It requires a collecting shadow run and refuses mixed sources, collector errors,
automatic application and a previously started synthesis. It never opens a
replacement window or retries past runs. It checks Core's automation policy
again before submitting candidates and reads back the completed or pending
review state. Keep Core's automation off for this schedule. A run's own
shadow label alone cannot override server policy.

The optional `--hermes-dm-db /absolute/path/to/state.db` uses an isolated
owner profile and a single numeric `AGENTX_MEMORY_REVIEW_OWNER_IDS` value.
The SQLite reader supports schema 35 and uses a read-only snapshot including
the WAL. It checks the Telegram DM peer, session origin and per-message inbound
stamp before reading plain user text. It excludes threads, shared routes,
other profiles, delegated sessions, tool output and structured media. It
does not invoke Hermes or fall back to exports. An empty profile contributes
zero observations. A private watermark advances only after Core acknowledges
the full batch. Add `--check` to validate local prerequisites and schema
without reading any message, contacting Core or invoking inference.

Exit 2 indicates a preflight refusal. Any other failure after dispatch requires
reconciliation of the original run before intervention. Keep all console output
in a private log.

## Collector sources

Windows consumers may use the private HTTPS LAN entry without a human code.
Review calls and synthesis send no parental credential. Remove obsolete code-file
settings from supervisor wrappers; they no longer authenticate these requests.
Redirects remain rejected, and certificate verification remains enabled. Trust the
instance CA through normal Python settings (for example `SSL_CERT_FILE`). Native
consumer grants and memory-review validation/application rules remain separate.

Claude/Codex default project filters select `codes/AgentX` only. Supply explicit
`--claude-project` / `--codex-cwd` filters to review other projects or former
repositories. Git evidence reads a selected local accepted ref (`main` by default),
not an unmerged task branch; pass `--git-repo` explicitly when launching here.
OpenClaw/Hermes homes, agent selection, state/watermarks and reports stay outside
Git. Preserve existing watermarks deliberately; do not read or reset
real runtime state as part of running tests.

The native OpenClaw reader takes every conversation of the selected agents,
whatever its channel (Household, Telegram direct or group, main session); only
scheduled, agent-to-agent and program-driven sessions (OpenClaw classification
`custom` or `explicit`: qualification fixtures, round tables, tool-opened
sessions) are left out. Who spoke is decided per
message from OpenClaw's own owner flag. A Household turn contributes only what
was said after Core's `Current user request:` label. A transcript OpenClaw
rewrote is read again from its start. A run that reaches the session or
observation bound stops there and the next run continues. A session longer than
the history window is read from its latest messages, and the run says so when
turns before the window were never seen. Core accepts 30 candidates per run;
the run prints how many weaker ones were not submitted. Each synthesis keeps
its requests, replies and the model's reasoning under `synthesis/` in the state
directory (owner-only files, the 40 most recent), so a run that proposes
nothing can be read afterwards.

`--openclaw-member-agent` names an agent that serves the household's family
pages. Its turns are submitted as `household_member_statement`: evidence about
someone of the household, never about the owner. The synthesis keeps them apart
from owner statements, and Core sends every candidate resting on one to human
review, whatever its type or confidence.

Selected-note writes use Core `MemoryNote` through the native memory adapter; the
CLI has no separate native-note writer.

Core preserves a candidate's `temporal.validFrom` as source fact metadata on
selected notes and on working-memory/artifact RAG documents. Unknown validity
stays `null`: the apply time is never substituted for the date of a fact.
`recordedAt` describes when the store first recorded the note/document, separately
from validity. Note reads expose the existing Mongo `createdAt` under that name;
RAG stores its first recording time in the chunk payload. Content edits, retries
and embedding-collection migrations preserve it. Legacy RAG documents without
that timestamp retain an unknown value. Each applied candidate adds a bounded
`sourceRefs` entry `{ system: 'memory-review', id: '<runId>:<candidateId>' }`.
Selected notes also retain nullable `invalidatedAt` and `supersededBy` fields.
Ordinary note lists, recall, similarity and context exclude facts whose
`invalidatedAt` has arrived. An explicit owner list with `includeHistory: true`
retains those predecessors and their successor references, within the same
space; forgotten and expired notes remain excluded. Household lists cannot
request history. The general editor cannot rewrite a replaced predecessor.
The owner `personal_memory` tool exposes the same explicit history list through
Core MCP and OpenClaw. Ordinary context and search keep current facts only.

A `supersedes` candidate targets `shared_fact` and names an exact `local_memory`
or `rag` reference found by Core's deduplication in that run. Core captures the source
fingerprint itself; the synthesis cannot provide one or self-certify a conflict.
This type always requires individual review, server apply mode and an audited
run authorization. Apply rechecks the source, space and exact classification.
An undated reviewed replacement leaves the successor's `validFrom` unknown;
the predecessor's `invalidatedAt` records the first apply instant. An explicitly
dated replacement keeps that date separately from recording time.
Future-effective replacements and reversed date ranges are refused.

The predecessor owns a durable replacement receipt, and the staged successor
stays hidden until linking. A lost reply resumes the same operation key.
The Dreaming Review restore action calls the candidate's `/rollback` endpoint:
it restores the unchanged predecessor and forgets the unchanged successor using
the existing derivative cleanup. Changed successors or later replacements
refuse rollback. Interrupted apply/rollback remains reviewable under its original
identity; never create a replacement attempt to bypass it.

A `rag` reference names an owner document in the memory sources Core searches
(`nestor-memory`, `agent-artifacts`). Core captures its revision fingerprint,
writes the successor in the same source with the reviewed statement and
`memory-review` provenance, then sets the predecessor's `invalidatedAt` and
`supersededBy` through a validity-only rewrite that refuses a changed document.
Current RAG recall excludes the predecessor; owner history keeps it. A retry
resumes by the review key. Restore clears the predecessor's validity and removes
the unchanged successor; a successor that was itself replaced refuses restore.
Unlike notes, the successor is visible from its write until the link a moment
later, so both can briefly appear current. When another write changes the
predecessor before the link, the apply removes its own unlinked successor and
fails; a retry finishes an interrupted removal. RAG's create/resume primitive
stores the initial write key, exact payload fingerprint and native revision in
that first write, before acknowledging it. An existing successor is never
rewritten by a retry. Cleanup and restore use RAG's conditional removal primitive;
Qdrant deletes only points matching the initial proof and native revision in one
storage predicate. A content, label, provenance, validity or other metadata edit
retires this proof. Changed, re-ingested, mixed-revision or legacy successors
without proof remain stored and require reconciliation under the original review
key. A restore interrupted after clearing predecessor validity can therefore
leave both documents current when the successor was edited; its failed result
remains visible for reconciliation. The proof adds no review or run authority.

The synthetic tests cover filtering of owner versus harness/tool content,
secret sanitation, bounded/resumable collection, API retries, idempotent watermarks,
candidate validation and accepted Git evidence. No personal transcript or model
is used. Native runtime formats, schedules and live acceptance are verified per
instance, not by these tests.
