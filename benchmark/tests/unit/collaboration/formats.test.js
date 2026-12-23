'use strict';

const { fingerprint } = require('../../../../shared/workerContract');
const { prepareEvaluation } = require('../../../src/services/collaboration/plan');
const { runEvaluation, parseDraft } = require('../../../src/services/collaboration/evaluation');
const { makePatchValidator } = require('../../../src/services/collaboration/patchValidation');
const { draftResponseFormat, responseFormat } = require('../../../src/services/collaboration/formats');
const { loadRepoTasks } = require('../../../src/services/qualification/repoTaskFixtures');

test('all repairs give the blind draft exactly one format and keep the same task and final question', () => {
  const { tasks } = prepareEvaluation({ suite: 'repo' });
  const fixtures = loadRepoTasks();
  expect(tasks).toHaveLength(13);
  for (const t of tasks) {
    const { fixtureFingerprint } = fixtures.find(f => f.id === t.id);
    expect(t.question.endsWith(responseFormat)).toBe(true);
    expect(t.draftQuestion).toBe(t.question.slice(0, -responseFormat.length) + draftResponseFormat);
    expect(t.draftQuestion.match(/## Response format/g)).toHaveLength(1);
    expect(t.draftQuestion).not.toMatch(/only REPLACE blocks|unified diff|For this first draft only/i);
    expect(t.draftQuestion).not.toContain(t.reference);
    expect(t.v3Fingerprint).toBe(fingerprint([fixtureFingerprint, t.question]));
    expect(t.fingerprint).toBe(fingerprint([fixtureFingerprint, t.question, t.draftQuestion]));
  }
});

test('the draft example round-trips through the production note parser and Git check', () => {
  const example = draftResponseFormat.slice(draftResponseFormat.indexOf('\nCHECK:') + 1);
  const validate = makePatchValidator([{ path: 'src/example.js', content: 'function double(n) {\n  return n;\n}\n' }]);
  for (const text of [example, example.replaceAll('\n', '\r\n')]) {
    const { note, answer } = parseDraft(text);
    expect(note).toBe('double(4) returns 8.');
    expect(answer).toMatch(/^REPLACE src\/example\.js 2 2/);
    expect(validate({ answer })).toMatchObject({ status: 'applies', diff: expect.not.stringContaining('CHECK:') });
    // Only the draft path strips a leading CHECK. Final output stays strict.
    expect(validate({ answer: text })).toEqual({ status: 'malformed' });
    expect(validate({ answer: parseDraft('CHECK: duplicate\n' + text).answer })).toEqual({ status: 'malformed' });
  }
});

test('the joint count requires a note and an applicable edit from the same member', async () => {
  const prep = prepareEvaluation({ suite: 'repo', tasks: ['sum-sign'], seats: 3 });
  const task = prep.tasks[0];
  task.grade = (_text, patch) => patch.status === 'applies'
    ? { pass: false, outcome: 'hidden_failed', publicPass: true }
    : { pass: false, outcome: 'patch_rejected' };
  const drafts = ['CHECK: present but invalid\ninvalid', task.reference, 'CHECK: valid note\n' + task.reference];
  const callModel = jest.fn(async ({ messages }) => ({
    content: messages[1].content === task.draftQuestion ? drafts.shift() : task.reference,
    doneReason: 'stop', metrics: { evalCount: 10 }
  }));
  const { report } = await runEvaluation({ ...prep, callModel });
  expect(callModel).toHaveBeenCalledTimes(13);
  expect(report.execution.skippedSyntheses).toBe(3);
  expect(drafts).toEqual([]);
  for (const strategy of ['board', 'independent', 'council']) {
    const result = report.strategies[strategy];
    expect(result.team).toMatchObject({ samples: 3, notesWritten: 2, notesWithApplicablePatch: 1, initialAccuracy: 0 });
    expect(result.patches.draft).toEqual({ applies: 2, malformed: 1 });
  }
});
