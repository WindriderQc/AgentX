# Background lookup pilot

The pilot extracts up to three verbatim quotes from a bounded packet supplied
by its parent. The parent checks relevance and decides whether the evidence
answers the question. An empty list gives no evidence of absence.

This is a direct, non-streamed request to Core. It never starts a native agent
or selects a host itself. The existing chat gateway resolves host aliases as
chat targets independently of this task. Only callers submitting
`taskType: subagent_background_lookup` to the generation service need the
versioned expectation. They supply the expected host key, endpoint, exact
model and pinned context. Core checks the resolved route and input/output
budget before dispatch and refuses fallback to another route.

## Qualification

Use one Core revision for the config read and generation. Check compatibility
of direct callers before rollout. The pilot refuses an absent or incompatible
guard version. Stop dispatching before a rollback or a mixed-version upgrade.
If the generation response is lost or its acknowledgement is missing,
reconcile the original request ID and parent ID with the native owner.
Do not replay the request.

Run `node --test integrations/background-lookup/*.test.cjs` from the repository
root for offline packet and guard checks. The Core generation contract suite
also exercises the pilot against the HTTP handler with simulated inference.
Those checks do not measure residency, quality or useful parent/child overlap.

Live qualification requires [queued work and native admission](../../docs/HEAVY_WORK_QUEUE.md).
The CLI is disabled unless an operator explicitly enables it. A native run
requires a compatible parent, one reviewed revision, authorized host policy,
admission and release receipts, and independent evidence for overlapping work.
The pilot receipt leaves `overlapVerified` false.
