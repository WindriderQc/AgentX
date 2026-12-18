'use strict';

const { setImmediate: yieldToHeartbeat } = require('node:timers/promises');
const { fingerprint } = require('../../../../shared/workerContract');
const {
  buildRebuttalMessages, buildSynthesisRequest, panelEvidence, withCouncilAdvisoryGuard
} = require('../../../../shared/councilProtocol');
const { visibleContent } = require('../../helpers/ollamaResponseHandler');
const { matrix } = require('./plan');
const { summarize } = require('./report');

const MAX_NOTE = 360;
const participant = { role: 'system', content: withCouncilAdvisoryGuard(
  'Solve the task independently. Verify your answer and follow the required output format.'
) };
const chair = { role: 'system', content: withCouncilAdvisoryGuard(
  'Resolve the task from the evidence. Check each proposed result independently before returning one final answer.'
) };
const draftInstruction = `For this first draft only, prefix your answer with one line starting CHECK: and a falsifiable claim or test a peer can verify (at most ${MAX_NOTE} characters). Then start a new line with the complete answer in the requested format. Do not include private reasoning.`;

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
  return [participant, ...buildRebuttalMessages(question, visible, id, 2)];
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
  return task.grade(reply.answer);
}

async function runArm({ plan, task, pair, strategy, callModel, dryRun, onDispatch, now }) {
  const start = now();
  const calls = [];
  const drafts = [];
  const revisions = [];
  const key = { taskId: task.id, repeat: pair.repeat, strategy };
  async function ask(phase, seat, messages) {
    const cap = phase === 'solo' ? plan.armBudget : plan.tokens;
    const seed = pair.seed + calls.length;
    const call = { ...key, phase, seat, cap, seed, promptHash: fingerprint(messages) };
    await onDispatch(call, [...calls]);
    const reply = dryRun
      ? { content: (phase === 'draft' ? 'CHECK: Verify the supplied reference.\n' : '') + task.reference }
      : await callModel({ messages, seed, cap });
    // The admitted adapter owns exact terminal proof. No thinking, prompts,
    // raw answers, test output or judge feedback enter the receipt.
    // A trailing space on a unified-diff context line is significant.
    const text = typeof reply.content === 'string' ? visibleContent(reply.content) : '';
    const truncated = reply.doneReason === 'length';
    const tokensOut = dryRun ? null : checkedTokens(reply.metrics?.evalCount, cap, 'output');
    const tokensIn = dryRun || reply.metrics?.promptEvalCount == null ? null
      : checkedTokens(reply.metrics.promptEvalCount, Number.MAX_SAFE_INTEGER, 'input');
    calls.push({ phase, seat, seed, cap, promptHash: call.promptHash, answerHash: fingerprint(text),
      tokensIn, tokensOut, truncated });
    const visible = truncated ? '' : text;
    const parsed = phase === 'draft' ? parseDraft(visible) : { answer: visible, note: '' };
    return { agentId: `seat-${seat}`, role: `Participant ${seat}`, round: phase === 'draft' ? 1 : 2,
      response: visible, answer: parsed.answer, note: parsed.note, truncated };
  }

  const question = task.question;
  let final;
  if (strategy === 'solo') {
    final = await ask('solo', null, [participant, { role: 'user', content: question }]);
  } else {
    for (let seat = 1; seat <= plan.seats; seat++) {
      drafts.push(await ask('draft', seat, [participant, { role: 'user', content: question + '\n\n' + draftInstruction }]));
    }
    for (const [i, draft] of drafts.entries()) {
      revisions.push(await ask('revision', i + 1, reviewMessages(question, drafts, draft.agentId, strategy)));
    }
    const evidence = panelEvidence([...drafts, ...revisions]);
    final = await ask('synthesis', null, [chair, {
      role: 'user', content: buildSynthesisRequest(question, JSON.stringify(evidence))
    }]);
  }
  const end = now();

  // Grade only after selection. The private tests never pick the best sample
  // or tell a participant which answer to copy.
  const members = [];
  for (const [i, draft] of drafts.entries()) {
    await yieldToHeartbeat();
    const initial = answerGrade(task, draft);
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
  const verdict = answerGrade(task, final);
  return { ...key, calls, members, verdict, durationMs: Math.round(end - start), verificationMs: Math.round(now() - end) };
}

async function runEvaluation({ plan, tasks, callModel, dryRun = false, onDispatch = async () => {},
  onArm = async () => {}, now = () => performance.now() }) {
  if (!dryRun && typeof callModel !== 'function') throw new Error('An admitted model is required');
  const rows = [];
  for (const pair of matrix(plan)) {
    const task = tasks.find(t => t.id === pair.taskId);
    if (!task || task.fingerprint !== plan.tasks.find(t => t.id === pair.taskId).fingerprint) {
      throw new Error('Collaboration fixture changed');
    }
    for (const strategy of pair.order) {
      const row = await runArm({ plan, task, pair, strategy, callModel, dryRun, onDispatch, now });
      if (dryRun && (!row.verdict.pass || row.members.some(m => !m.initial.pass || !m.revised.pass))) {
        throw new Error(`Reference failed in ${strategy} for ${task.id}`);
      }
      await onArm(row);
      rows.push(row);
    }
  }
  return { rows, report: summarize(plan, rows, dryRun) };
}

module.exports = { runEvaluation, parseDraft, reviewMessages };
