'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { loadTasks, InvalidPlan } = require('./tasks');
const { EDIT_FORMAT } = require('./edits');
const { DRAFT_FORMAT } = require('./formats');

const PROTOCOL = 'agentx.collaboration/v6';
const V5 = 'agentx.collaboration/v5';
const V4 = 'agentx.collaboration/v4';
const V3 = 'agentx.collaboration/v3';
const LEGACY = ['agentx.collaboration/v1', 'agentx.collaboration/v2'];
const FALLBACK = 'first-applicable-revision';
const PUBLIC_FALLBACK = 'first-public-passing-revision';
const SEED_STRIDE = 1000;
const STRATEGIES = ['solo', 'independent', 'council', 'board'];
const SETTINGS = { response_mode: 'final_only', sampling_profile: 'controlled',
  temperature: 0.2, top_p: 0.95, top_k: 40, repeat_penalty: 1.1, seed_policy: 'paired_seats' };

function bounded(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidPlan(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

// Only an existing journal can request the previous repair protocol.
function prepareEvaluation(input = {}, priorProtocol) {
  const previous = priorProtocol === V5;
  const { suite = 'math', seats = 2, tokens = 1024, repeats = 1, seed = 101 } = input;
  bounded(seats, 'seats', 2, 4);
  bounded(tokens, 'tokens', 256, 4096);
  bounded(repeats, 'repeats', 1, 5);
  bounded(seed, 'seed', 1, 2_147_000_000);
  const tasks = loadTasks(suite, input.tasks);
  const teamCalls = 2 * seats + 1;
  const armBudget = teamCalls * tokens;
  // Short numerical proposals leave room for review. Code proposals need
  // both the edits and the note. Each standalone strategy keeps its allowance.
  const draft = suite === 'math' ? Math.ceil(tokens / 4) : tokens + Math.floor(tokens / 16);
  const caps = { draft, revision: 2 * tokens - draft, synthesis: tokens, solo: armBudget };
  if (tasks.length * teamCalls > SEED_STRIDE) throw new InvalidPlan('Too many tasks for disjoint seeds');
  const seeds = Array.from({ length: repeats }, (_, i) => seed + i * SEED_STRIDE);
  const reused = (STRATEGIES.length - 2) * seats;
  const trials = tasks.length * repeats;
  const spec = {
    // Only repository selection changes. Math keeps its complete v3 identity.
    protocol: suite === 'repo' ? (previous ? V5 : PROTOCOL) : V3, suite, seats, tokens, repeats, seed, seeds, strategies: [...STRATEGIES],
    sampling: { ...SETTINGS }, armBudget, caps, sharedDrafts: true, patchValidation: suite === 'repo',
    ...(suite === 'repo' && { editFormat: EDIT_FORMAT, draftFormat: DRAFT_FORMAT,
      fallback: FALLBACK, ...(previous ? { publicFallback: PUBLIC_FALLBACK } : { revisionPriority: PUBLIC_FALLBACK }) }),
    tasks: tasks.map(task => ({ id: task.id, fingerprint: task.fingerprint })),
    maxGeneratedTokens: (STRATEGIES.length * armBudget - reused * draft) * trials,
    calls: (1 + (STRATEGIES.length - 1) * teamCalls - reused) * trials
  };
  return { plan: { ...spec, fingerprint: fingerprint(spec) }, tasks };
}

// Rotate strategy order by problem and repetition. A seat receives the same
// seed at the same stage across team arms, different seeds between seats.
function matrix(plan) {
  return plan.tasks.flatMap(({ id }, taskIndex) => Array.from({ length: plan.repeats }, (_, i) => {
    const offset = (taskIndex + i) % STRATEGIES.length;
    return {
      taskId: id, repeat: i + 1,
      // Repetition one preserves the original single-run seeds for every task.
      seed: plan.protocol === 'agentx.collaboration/v1'
        ? plan.seed + (taskIndex * plan.repeats + i) * (2 * plan.seats + 1)
        : plan.seeds[i] + taskIndex * (2 * plan.seats + 1),
      order: STRATEGIES.slice(offset).concat(STRATEGIES.slice(0, offset))
    };
  }));
}

module.exports = { prepareEvaluation, matrix, STRATEGIES, PROTOCOL, V5, V4, V3, LEGACY, FALLBACK, PUBLIC_FALLBACK, InvalidPlan };
