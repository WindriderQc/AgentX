# Ranking difficulty

The leaderboard uses the `editorial-v1` scale to describe the work required by each general prompt. The scale is ordinal. A difference of two levels has no fixed score value. Its ten levels express editorial estimates based on the prompt text, independent of observed model scores, model identity, reasoning mode, hardware and timing.

The quick ranking uses 64 of the same 165 prompts and reaches every level. The separate challenge and Nestor qualification prompts stay outside the general catalog.

## How levels are assigned

Read the task with its stated inputs, tools and output contract. Identify the simplest correct solution, trace its intermediate decisions, and check how many constraints a verifier must revisit to establish a correct final answer. Pick the closest anchor below. A longer prompt alone need not be harder. For example, a single lookup in a long log can require less work than a short modular arithmetic problem.

| Level | Dominant requirement | Example | Catalog | Quick |
| --- | --- | --- | ---: | ---: |
| 1 | Recall, copy or apply one elementary operation | Basic Addition | 12 | 3 |
| 2 | Apply a simple rule with a boundary or format condition | Clamp Integer Boundaries | 19 | 6 |
| 3 | Chain a few operations or resolve a short sequence of prerequisites | Respect Tool Preconditions | 25 | 11 |
| 4 | Coordinate several local checks or cases | Leap Year Date Validation | 25 | 10 |
| 5 | Reconcile rules across a small collection and verify the combined result | CSV With Computed Totals | 27 | 13 |
| 6 | Maintain state across steps and handle exceptional branches | Interval Merge With Invalids | 17 | 4 |
| 7 | Coordinate dependent choices and verify global invariants | Stable Topological Schedule | 13 | 6 |
| 8 | Preserve interacting constraints across a long chain or nested structure | Arithmetic Expression Evaluator | 13 | 5 |
| 9 | Resolve a dense search or trace many dependent transitions exactly | Compute Budget Allocation | 7 | 3 |
| 10 | Track multiple coupled state variables or sustain exact computation over many updates | Trace Three Value State Machine | 7 | 3 |

Similar variants in one family share an anchor when their solution process is the same. Domain counts vary by level. A level with no applicable prompt for a given domain provides no evidence in that domain. Small groups can be sensitive to a single prompt. The scale by itself makes no claim that success rates decrease monotonically across models or domains.

## Execution and compatibility

The existing execution level from 1 to 5 remains in the prompt, the batch manifest and the prompt fingerprint. It keeps its role in campaign selection and inference settings. The [mapping](../data/ranking-levels-v1.json) groups exact triples of category, execution level and public prompt name by ranking level. The [lookup](../src/services/benchmark/rankingLevels.js) reads these triples without modifying the prompt. Unknown identities and custom prompts have no editorial assignment. Eligibility for an archived answer still requires the usual content fingerprint and cohort checks.

The prompts endpoint returns the version in `ranking_level_version` and the per-installation map from general prompt ID to level in `ranking_levels`. Keeping these fields outside the prompt objects preserves the frozen suite digests.

For example, both Zero-Downtime Schema Migrations and Six Floors Six Pets One run at execution level 5. The first asks for an ordered migration strategy and has ranking level 6. The second requires simultaneous assignment of floors, people and pets under interacting constraints and has ranking level 10.

## Revising the scale

Review additions and material wording changes against the anchors, including changes that keep a prompt name. Check difficulty and discrimination on independent configurations, across modes and on unseen variants before treating the labels as calibrated. Compare completion and missing answers separately from correctness. Keep the level assignment common across competing systems.

A changed mapping receives a new version. The [catalog test](../tests/unit/benchmark/rankingLevels.test.js) pins the assignment digest, checks complete membership and excludes the other suites. The exported ordered level list comes from the mapping keys, so additional levels can be introduced without changing the execution scale. Moving an existing prompt between editorial levels alone leaves its execution identity intact.
