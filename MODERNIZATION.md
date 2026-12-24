# Evaluating modernization proposals

Keep the existing stack and service boundaries when correcting a defect.
Record each idea here with its rationale, affected contract and a link to
[the issue tracker](https://github.com/WindriderQc/AgentX/issues)
for execution status. See [architecture](docs/ARCHITECTURE.md) for ownership.

| Question | Evidence to include |
|---|---|
| What needs to change? | Reproduction on the affected revision, affected callers and a measurable success criterion. For dependencies, identify the installed lockfile path and the affected use. |
| What is the baseline? | A repeatable workload, representative data size and observed latency, throughput, memory or failure rate. Keep private measurements and host details outside the product. |
| What must keep working? | Service APIs, stored data, admission and restoration responsibilities, model pins, existing integrations and supported profiles. |
| How is the change reversible? | A bounded rollout, compatibility checks, a rollback trigger and a verified recovery procedure for affected state. |

Use [the heavy-work queue](docs/HEAVY_WORK_QUEUE.md) for live shared compute.
Update the permanent guides when the implementation changes. Earlier candidate
lists and closed defect notes remain available in Git history.

## ImageX service proposal

The [ImageX service design](docs/IMAGEX_SERVICE_PROPOSAL.md) proposes
independent Workshop releases while Core retains shared GPU admission,
recovery and conversation scope. The first experiment isolates worker
execution behind the existing API. The proposal includes a reproducible
baseline, compatibility tests and rollback criteria. No service is enabled
by this document. Track implementation in [AgentX issues](https://github.com/WindriderQc/AgentX/issues).
