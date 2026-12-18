'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { loadTasks, InvalidPlan } = require('./tasks');

const PROTOCOL = 'agentx.collaboration/v1';
const STRATEGIES = ['solo', 'independent', 'council', 'board'];
const SETTINGS = { response_mode: 'final_only', sampling_profile: 'controlled',
  temperature: 0.2, top_p: 0.95, top_k: 40, repeat_penalty: 1.1, seed_policy: 'paired_seats' };

function bounded(value, name, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new InvalidPlan(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

function prepareEvaluation(input = {}) {
  const { suite = 'math', seats = 2, tokens = 1024, repeats = 1, seed = 101 } = input;
  bounded(seats, 'seats', 2, 4);
  bounded(tokens, 'tokens', 256, 4096);
  bounded(repeats, 'repeats', 1, 5);
  bounded(seed, 'seed', 1, 2_147_000_000);
  const tasks = loadTasks(suite, input.tasks);
  const teamCalls = 2 * seats + 1;
  const armBudget = teamCalls * tokens;
  const spec = {
    protocol: PROTOCOL, suite, seats, tokens, repeats, seed, strategies: [...STRATEGIES],
    sampling: { ...SETTINGS }, armBudget,
    tasks: tasks.map(task => ({ id: task.id, fingerprint: task.fingerprint })),
    maxGeneratedTokens: STRATEGIES.length * armBudget * tasks.length * repeats,
    calls: (1 + (STRATEGIES.length - 1) * teamCalls) * tasks.length * repeats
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
      seed: plan.seed + (taskIndex * plan.repeats + i) * (2 * plan.seats + 1),
      order: STRATEGIES.slice(offset).concat(STRATEGIES.slice(0, offset))
    };
  }));
}

module.exports = { prepareEvaluation, matrix, STRATEGIES, PROTOCOL, InvalidPlan };
