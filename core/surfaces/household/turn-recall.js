'use strict';

const { voiceRecallOptions } = require('./voice-note-recall');
const nestorKnowledge = require('./nestor-knowledge');

function approvedLookup({ features, pack, backend, knowledgeState, text, logger, familyMemory, ownerMemory, knowledge }) {
  if (features.knowledgeContext === false || (!pack.childSafe && backend !== 'agentx')) return () => knowledge;
  const memory = pack.childSafe ? familyMemory : ownerMemory;
  return () => nestorKnowledge.retrieve(knowledgeState, pack.id, text, { logger, memory });
}

// Keep the two retrievals in order. They may use the same embedding host.
async function readTurnRecall({ notes, notesEnabled = true, text, personalVoice, limit, logger, readKnowledge, allowMissingNotes }) {
  let memories = [];
  if (notesEnabled) {
    try {
      memories = (await notes.search(text, voiceRecallOptions(text, personalVoice, limit))).notes;
    } catch (error) {
      logger?.error?.('Core note recall failed', { error: error.message });
      if (!allowMissingNotes) return null;
      memories = null;
    }
  }
  return { memories, knowledge: await readKnowledge() };
}

// The native request can fail or be cancelled before its single-use provider
// calls us. Observe rejection now, and fail closed if the provider does run.
function deferredRecall(reading) {
  const result = reading.catch(() => null);
  return async () => {
    const recalled = await result;
    if (!recalled) throw new Error('Family context is unavailable.');
    return recalled;
  };
}

// Compose both paths from the same turn snapshot. Only the recalled notes
// and passages can still be pending. Never forward an incomplete selection.
function selectedContext({ recall, render, before, after }) {
  const compose = value => [before, render(value), after].join('');
  if (typeof recall !== 'function') return { base: compose(recall), knowledge: recall.knowledge };
  const selection = {
    async resolveBase() {
      const value = await recall();
      const base = compose(value);
      selection.knowledge = value.knowledge;
      return base;
    }
  };
  return selection;
}

function completeContext({ base, resolveBase }, brain, work, tail) {
  const compose = start => [start, brain, work, tail].join('').trim();
  if (resolveBase) return { resolveFamilyContext: async () => compose(await resolveBase()) };
  return { turnContext: compose(base) };
}

module.exports = { approvedLookup, readTurnRecall, deferredRecall, selectedContext, completeContext };
