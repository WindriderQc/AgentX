'use strict';

const { setImmediate: yieldToHeartbeat } = require('node:timers/promises');
const { fingerprint } = require('../../../../shared/workerContract');
const {
  buildRebuttalMessages, buildSynthesisRequest, panelEvidence, withCouncilAdvisoryGuard
} = require('../../../../shared/councilProtocol');
const { visibleContent } = require('../../helpers/ollamaResponseHandler');
const { matrix } = require('./plan');
const { MAX_NOTE } = require('./formats');
const { patchFeedback } = require('./patchValidation');
const { prioritySeat, selectRevision } = require('./selection');
const { summarize } = require('./report');

const participant = { role: 'system', content: withCouncilAdvisoryGuard(
  'Solve the task independently. Verify your answer and follow the required output format.'
) };
const chair = { role: 'system', content: withCouncilAdvisoryGuard(
  'Resolve the task from the evidence. Check each proposed result independently before returning one final answer.'
) };

function parseDraft(text) {
  const match = /^\s*CHECK:[ \t]*([^\r\n]*)(?:\r?\n|$)/i.exec(text);
  if (!match) return { note: '', answer: text };
  return { note: match[1].trim().slice(0, MAX_NOTE), answer: text.slice(match[0].length) };
}

function reviewMessages(question, drafts, id, strategy) {
  // The independent arm has the same opportunity for self-correction, but
  // cannot read other candidates. The board is a frozen, one-round snapshot.
  const visible = drafts.flatMap(draft => {
    if (draft.agentId === id || strategy === 'council') return [draft];
    if (strategy === 'board' && draft.note) return [{ ...draft, response: draft.note }];
    return [];
  });
  const messages = [participant, ...buildRebuttalMessages(question, visible, id, 2)];
  // Each seat gets the same diagnostic on its own proposal. A peer's
  // applicability signal must never leak through a note or a blind review.
  messages.at(-1).content += patchFeedback(drafts.filter(draft => draft.agentId === id));
  return messages;
}

function checkedTokens(value, limit, label) {
  if (!Number.isSafeInteger(value) || value < 0 || value > limit) {
    throw new Error(`Invalid ${label} token receipt`);
  }
  return value;
}

function answerGrade(task, reply) {
  if (reply.truncated) return { pass: false, outcome: 'truncated' };
  if (!reply.answer.trim()) return { pass: false, outcome: 'empty' };
  return task.grade(reply.answer, reply.patch);
}

async function runArm({ plan, task, pair, strategy, shared, callModel, dryRun, now, checkActive }) {
  const start = now();
  const calls = [];
  const drafts = [];
  const revisions = [];
  const reuse = strategy !== 'solo' && Boolean(shared.drafts);
  const key = { taskId: task.id, repeat: pair.repeat, strategy };
  async function ask(phase, seat, messages) {
    const cap = plan.caps[phase];
    const seed = pair.seed + calls.length;
    const call = { ...key, phase, seat, cap, seed, promptHash: fingerprint(messages) };
    const reply = dryRun
      ? { content: (phase === 'draft' ? 'CHECK: Verify the supplied reference.\n' : '') + task.reference }
      : await callModel({ messages, seed, cap }, call, [...calls]);
    // The admitted adapter owns exact terminal proof. No thinking, prompts,
    // raw answers, test output or judge feedback enter the receipt.
    // Preserve significant whitespace on replacement lines.
    const text = typeof reply.content === 'string' ? visibleContent(reply.content) : '';
    const truncated = reply.doneReason === 'length';
    const tokensOut = dryRun ? null : checkedTokens(reply.metrics?.evalCount, cap, 'output');
    const tokensIn = dryRun || reply.metrics?.promptEvalCount == null ? null
      : checkedTokens(reply.metrics.promptEvalCount, Number.MAX_SAFE_INTEGER, 'input');
    const visible = truncated ? '' : text;
    const parsed = phase === 'draft' ? parseDraft(visible) : { answer: visible, note: '' };
    const patch = task.validatePatch?.({ answer: parsed.answer, truncated });
    calls.push({ phase, seat, seed, cap, promptHash: call.promptHash, answerHash: fingerprint(text),
      tokensIn, tokensOut, truncated, ...(patch && { patch: patch.status }),
      ...(patch?.diff && { patchHash: fingerprint(patch.diff) }) });
    return { agentId: `seat-${seat}`, role: `Participant ${seat}`, round: phase === 'draft' ? 1 : 2,
      response: visible, answer: parsed.answer, note: parsed.note, truncated, patch };
  }

  const question = task.question;
  async function synthesize() {
    const turns = [...drafts, ...revisions];
    const evidence = panelEvidence(turns);
    return ask('synthesis', null, [chair, {
      role: 'user', content: buildSynthesisRequest(question + patchFeedback(turns), JSON.stringify(evidence))
    }]);
  }
  let final;
  if (strategy === 'solo') {
    final = await ask('solo', null, [participant, { role: 'user', content: question }]);
  } else {
    if (reuse) {
      drafts.push(...shared.drafts);
      calls.push(...shared.receipts.map(call => ({ ...call, reused: true })));
    } else {
      for (let seat = 1; seat <= plan.seats; seat++) {
        drafts.push(await ask('draft', seat, [participant, { role: 'user', content: task.draftQuestion }]));
      }
      shared.drafts = drafts.slice();
      shared.receipts = calls.map(call => ({ ...call }));
      shared.durationMs = Math.round(now() - start);
      shared.grades = [];
    }
    for (const [i, draft] of drafts.entries()) {
      revisions.push(await ask('revision', i + 1, reviewMessages(question, drafts, draft.agentId, strategy)));
    }
    if (!plan.revisionPriority) final = await synthesize();
  }
  const gradingStart = now();
  let duration = gradingStart - start;
  // All revisions are committed. Grade each physical answer once. Test
  // output never enters a prompt or the evidence sent to the chair.
  const members = [];
  for (const [i, draft] of drafts.entries()) {
    await yieldToHeartbeat();
    await checkActive();
    shared.grades[i] ??= answerGrade(task, draft);
    const initial = { ...shared.grades[i] };
    await checkActive();
    const revised = answerGrade(task, revisions[i]);
    const peers = drafts.filter(peer => peer !== draft && (strategy === 'board'
      ? peer.note : strategy === 'council' && peer.response.trim()));
    members.push({
      initial, revised, posted: Boolean(draft.note),
      peersSeen: peers.length,
      changed: draft.answer !== revisions[i].answer,
      matchedPeer: Boolean(revisions[i].answer.trim()) && peers.some(peer => peer.answer === revisions[i].answer)
    });
  }
  await checkActive();
  const directSeat = prioritySeat(plan, calls, members.map(m => m.revised.publicPass));
  let verdict, fallback;
  if (directSeat !== null) {
    verdict = { ...members[directSeat - 1].revised };
  } else {
    if (!final) {
      const chairStart = now();
      final = await synthesize();
      duration += now() - chairStart;
      await checkActive();
    }
    const original = answerGrade(task, final);
    const seat = selectRevision(plan, calls, members, original);
    if (seat !== null) fallback = { seat, original };
    verdict = seat === null ? original : { ...members[seat - 1].revised };
  }
  // Standalone costs include the same draft work in every team. Campaign
  // totals count the actual time and calls only once.
  const draftMs = drafts.length ? shared.durationMs : 0;
  return { ...key, calls, members, verdict, ...(fallback && { fallback }),
    ...(directSeat !== null && { directSeat }),
    draftMs, durationMs: Math.round(duration) + (reuse ? draftMs : 0),
    verificationMs: Math.round(now() - start - duration) };
}

async function runEvaluation({ plan, tasks, callModel, dryRun = false, initialRows = [],
  onArm = async () => {}, checkActive = async () => {}, now = () => performance.now() }) {
  if (!dryRun && typeof callModel !== 'function') throw new Error('An admitted model is required');
  const rows = [...initialRows];
  const start = rows.length / plan.strategies.length;
  if (!Number.isInteger(start)) throw new Error('Cannot resume a partial trial');
  for (const pair of matrix(plan).slice(start)) {
    const task = tasks.find(t => t.id === pair.taskId);
    if (!task || task.fingerprint !== plan.tasks.find(t => t.id === pair.taskId).fingerprint) {
      throw new Error('Collaboration fixture changed');
    }
    const shared = {};
    for (const strategy of pair.order) {
      const row = await runArm({ plan, task, pair, strategy, shared, callModel, dryRun, now, checkActive });
      if (dryRun && (!row.verdict.pass || row.members.some(m => !m.initial.pass || !m.revised.pass)
          || row.calls.some(c => c.patch && c.patch !== 'applies'))) {
        throw new Error(`Reference failed in ${strategy} for ${task.id}`);
      }
      await onArm(row, rows.length + 1 === plan.tasks.length * plan.repeats * plan.strategies.length);
      rows.push(row);
    }
  }
  return { rows, report: summarize(plan, rows, dryRun) };
}

module.exports = { runEvaluation, parseDraft, reviewMessages };
