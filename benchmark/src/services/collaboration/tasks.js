'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { numericEval } = require('../deterministicScorer');
const { loadRepoTasks } = require('../qualification/repoTaskFixtures');
const { buildRepairPrompt, readTaskContext } = require('../qualification/repoQualificationRunner');
const { makePatchValidator, referenceEdits } = require('./patchValidation');
const { numberedContext } = require('./edits');
const { mathDraftInstruction, draftResponseFormat, responseFormat } = require('./formats');
const { gradeRun } = require('../qualification/executableRepoGrader');
const hardPrompts = require('../../../data/benchmark-prompts-hard.json');

const GRADE_TIMEOUT_MS = 5000;
class InvalidPlan extends Error {}

function mathTasks() {
  return hardPrompts.filter(p => p.category === 'math' && p.deterministic_scoring?.type === 'numeric'
    && p.deterministic_scoring.numeric_tolerance === 0).map(prompt => ({
    id: prompt.name.toLowerCase().replace(/\s+/g, '-'),
    question: prompt.prompt,
    draftQuestion: prompt.prompt + '\n\n' + mathDraftInstruction,
    reference: prompt.expected_answer,
    fingerprint: fingerprint(prompt),
    grade(answer) {
      // These six prompts explicitly require a single integer. Never search
      // the response for one number among a list of guesses.
      const pass = /^-?\d+$/.test(answer.trim())
        && numericEval(answer, prompt.expected_answer, { tolerance: 0 }).matched;
      return { pass, outcome: pass ? 'pass' : 'incorrect_number' };
    }
  }));
}

function repairTasks() {
  return loadRepoTasks().map(task => {
    if (!task.fixture.hiddenTest) throw new Error(`Missing hidden test for ${task.id}`);
    const context = readTaskContext(task);
    const numbered = numberedContext(context);
    const question = buildRepairPrompt(task, { context: numbered, responseFormat });
    const draftQuestion = buildRepairPrompt(task, { context: numbered, responseFormat: draftResponseFormat });
    const validatePatch = makePatchValidator(context.editable, task.fixture.strip);
    let example;
    return {
      id: task.id, question, draftQuestion, validatePatch,
      get reference() { return example ??= referenceEdits(context.editable, task.solutionDiff); },
      legacyFingerprint: fingerprint([task.fixtureFingerprint, buildRepairPrompt(task, { context })]),
      v3Fingerprint: fingerprint([task.fixtureFingerprint, question]),
      fingerprint: fingerprint([task.fixtureFingerprint, question, draftQuestion]),
      grade(answer, patch = validatePatch({ answer })) {
        if (patch.status !== 'applies') {
          return { pass: false, outcome: patch.status === 'scope' ? 'scope_violation' : 'patch_rejected' };
        }
        const { grade } = gradeRun({ task: task.id, fixture: task.fixture, diff: patch.diff,
          timeoutMs: GRADE_TIMEOUT_MS, sandbox: true });
        if (grade.reason.startsWith('grader_error:')) throw new Error(`Verifier failed for ${task.id}: ${grade.reason}`);
        const outcome = !grade.applied ? 'patch_rejected' : grade.scopeViolation ? 'scope_violation'
          : !grade.publicPass ? 'public_failed' : !grade.hiddenPass ? 'hidden_failed'
            : grade.pass ? 'pass' : 'regression_failed';
        // Keep the public signal separate from the combined grade. A patch
        // rejected before execution has no public test result.
        return { pass: grade.pass, outcome,
          ...(grade.applied && !grade.scopeViolation && { publicPass: grade.publicPass }) };
      }
    };
  });
}

function loadTasks(suite, ids) {
  if (!['math', 'repo'].includes(suite)) throw new InvalidPlan('Choose the math or repo suite');
  const tasks = suite === 'math' ? mathTasks() : repairTasks();
  if (!tasks.length) throw new Error('No collaboration fixtures');
  if (ids === undefined) return tasks;
  if (!Array.isArray(ids) || !ids.length || ids.length > tasks.length || new Set(ids).size !== ids.length) {
    throw new InvalidPlan('Choose distinct fixture IDs');
  }
  return ids.map(id => {
    const task = tasks.find(entry => entry.id === id);
    if (!task) throw new InvalidPlan('Unknown collaboration fixture');
    return task;
  });
}

function verifyReferences(tasks) {
  for (const task of tasks) {
    const patch = task.validatePatch?.({ answer: task.reference });
    if (task.validatePatch && patch?.status !== 'applies') {
      throw new Error('Reference failed patch validation for ' + task.id);
    }
    const reference = task.grade(task.reference, patch);
    if (!reference.pass) throw new Error(`Reference failed for ${task.id}: ${reference.outcome}`);
  }
}

module.exports = { loadTasks, verifyReferences, GRADE_TIMEOUT_MS, InvalidPlan };
