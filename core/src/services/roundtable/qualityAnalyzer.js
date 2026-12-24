/**
 * Roundtable Quality Analyzer
 *
 * Scores agent turns + synthesis using an LLM-as-judge pattern. Calls core's
 * own inference proxy (self-contained — no cross-service dependency on the
 * benchmark judge service). Gracefully no-ops if the judge model can't be
 * reached, so roundtable completion is never blocked by scoring failure.
 */

const logger = require('../../../config/logger');
const { answered, panelEvidence } = require('../../../../shared/councilProtocol');
const { buildJudgePrompt, readScores, planComparisons, compareConclusions } = require('./qualityEvidence');
const Roundtable = require('../../../models/Roundtable');
const { getTargetForModel } = require('../modelRouter');
const { executeAdmittedOllamaAttempt } = require('../routing/inferenceAttemptExecutor');

const { PRODUCT_DEFAULT_MODEL } = require('../modelRouterDefaults');
const JUDGE_MODEL = process.env.ROUNDTABLE_JUDGE_MODEL || PRODUCT_DEFAULT_MODEL;
const JUDGE_TIMEOUT_MS = Number(process.env.ROUNDTABLE_JUDGE_TIMEOUT_MS || 120000);

const AGENT_DIMENSIONS = [
  { name: 'clarity', desc: 'How clear, well-structured, and easy to follow is the response?' },
  { name: 'evidence_quality', desc: 'How well does the agent support claims with reasoning, examples, or evidence?' },
  { name: 'logical_coherence', desc: 'How logically consistent and well-reasoned is the argument?' }
];

const SYNTHESIS_DIMENSIONS = [
  { name: 'coverage', desc: 'How well does the synthesis cover all agent perspectives and key points?' },
  { name: 'fairness', desc: 'How fairly does the synthesis represent different viewpoints without bias?' },
  { name: 'actionability', desc: 'How actionable and useful is the final verdict/recommendation?' }
];

async function callJudge(prompt) {
  const target = getTargetForModel(JUDGE_MODEL);
  if (!target) {
    return { success: false, error: `No host for judge model ${JUDGE_MODEL}` };
  }
  try {
    const attempt = await executeAdmittedOllamaAttempt({
      hostUrl: target,
      model: JUDGE_MODEL,
      payload: {
        model: JUDGE_MODEL,
        prompt,
        format: 'json',
        stream: false,
        options: { temperature: 0.2 }
      },
      useChat: false,
      stream: false,
      timeoutMs: JUDGE_TIMEOUT_MS,
      admissionKind: 'council-quality-judge',
      principal: 'core-council',
      runtimeOptions: { temperature: 0.2 }
    });
    if (!attempt.ok) {
      return { success: false, error: `Judge ${attempt.status}` };
    }
    const data = attempt.data;
    if (data?.done !== true || data.done_reason === 'length') {
      return { success: false, error: 'Judge output incomplete' };
    }
    let scores;
    try { scores = JSON.parse(data.response); } catch { /* Reject partial judge output. */ }
    if (!scores || typeof scores !== 'object' || Array.isArray(scores)) return { success: false, error: 'Failed to parse judge JSON' };
    return { success: true, scores };
  } catch (err) {
    return {
      success: false,
      error: err.isOllamaTimeout === true || err.name === 'AbortError'
        ? `Timeout after ${JUDGE_TIMEOUT_MS}ms`
        : err.message
    };
  }
}

async function analyzeQuality(roundtableId) {
  const doc = await Roundtable.findById(roundtableId);
  if (!doc || doc.status !== 'completed') return null;
  const turns = doc.turns || [];
  if (turns.length === 0) return null;

  logger.info('Starting roundtable quality analysis', { roundtableId, turnsCount: turns.length });

  const errors = [];
  const agentScores = Object.create(null);
  const finalRound = doc.rounds || Math.max(...turns.map(turn => turn.round));
  const agentIds = [...new Set([...(doc.panelConfig || []), ...turns].map(t => t.agentId))];
  const finalTurns = agentIds.map(id => turns.find(t => t.agentId === id && t.round === finalRound));

  for (const [index, agentId] of agentIds.entries()) {
    const turn = finalTurns[index];
    const result = answered(turn)
      ? await callJudge(buildJudgePrompt(AGENT_DIMENSIONS, {
        question: doc.question, role: turn.role, answer: turn.response
      }))
      : { success: false, error: 'No complete final answer' };
    const score = readScores(result, AGENT_DIMENSIONS);
    agentScores[agentId] = { ...score, role: turn?.role || agentId, round: finalRound };
    if (score.error) errors.push({ agentId, error: score.error });
  }

  const plan = planComparisons(finalTurns);
  let synthesisScores = null;
  let relations;
  if (answered(doc.synthesis) && turns.some(answered)) {
    const result = await callJudge(buildJudgePrompt(SYNTHESIS_DIMENSIONS, {
      question: doc.question,
      chair: (doc.interjections || []).filter(item => item.status === 'applied')
        .map(item => ({ round: item.appliedRound, text: item.text })),
      panel: panelEvidence(turns),
      finalRound,
      synthesis: doc.synthesis.response
    }, plan));
    synthesisScores = readScores(result, SYNTHESIS_DIMENSIONS);
    if (synthesisScores.error) errors.push({ agentId: 'synthesizer', error: synthesisScores.error });
    if (result.success) relations = result.scores.relations;
  }

  const agreement = compareConclusions(plan, relations);
  const qualityScores = {
    version: 2,
    agents: agentScores,
    synthesis: synthesisScores,
    agreement,
    agreementIndex: agreement.index,
    analyzedAt: new Date(),
    judgeModel: JUDGE_MODEL,
    errors: errors.length > 0 ? errors : undefined
  };

  await Roundtable.updateOne({ _id: roundtableId }, { $set: { qualityScores } });
  logger.info('Roundtable quality analysis completed', {
    roundtableId, agents: agentIds.length, agreementStatus: agreement.status, errorCount: errors.length
  });
  return qualityScores;
}

module.exports = {
  analyzeQuality,
  AGENT_DIMENSIONS,
  SYNTHESIS_DIMENSIONS,
  _internal: { callJudge }
};
