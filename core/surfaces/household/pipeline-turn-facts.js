'use strict';

const { pipelineTurn, requestsPipelineStatus } = require('./native-pipeline-policy');
const spoken = require('../../src/services/pipelineSpokenFacts');

// Read the Pipeline only for a Pipeline turn (#924). A failed read leaves the
// turn as it was: the model still has its own tools, Core adds no sentence.
async function factsFor(text, presentation, { read = spoken.read } = {}) {
  if (!pipelineTurn(text, presentation)) return null;
  try { return await read({ taskIds: String(text || '').match(/\b\d{3,4}\b/g) || [] }); } catch { return null; }
}

function answerFor(facts, catalog, language) {
  if (!facts) return null;
  return block => {
    const target = catalog?.parse?.(block.body);
    return target?.page === 'pipeline' ? spoken.sentence(facts, target.focus, language) : '';
  };
}

async function statusReply(text, language, signal) {
  if (!requestsPipelineStatus(text)) return null;
  signal?.throwIfAborted();
  const counts = await spoken.readCounts().catch(() => null);
  signal?.throwIfAborted();
  const reply = counts ? spoken.sentence({ counts }, {}, language)
    : language === 'en' ? 'I couldn’t read the current Pipeline status from Core.'
    : 'Je n’ai pas pu lire le statut actuel du Pipeline dans Core.';
  const authority = 'core.pipeline';
  return {
    text: reply,
    metadata: { model: 'agentx-status', routingSource: 'core/pipeline-status' },
    continuity: { status: 'not-required', source: authority },
    tools: { authority, status: 'observed', receipts: [{
      tool: 'pipeline_status', status: counts ? 'completed' : 'failed',
      ...(counts && { observedAt: new Date().toISOString() })
    }] }
  };
}

module.exports = { factsFor, answerFor, statusReply };
