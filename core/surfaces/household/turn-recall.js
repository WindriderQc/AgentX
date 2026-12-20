'use strict';

const { voiceRecallOptions } = require('./voice-note-recall');

// The caller has selected both spaces and awaited any explicit save. Both
// reads use this turn's utterance, never each other's output. A failed note
// read must still stop other lanes before they consult the document store.
async function readTurnRecall({ notes, notesEnabled = true, text, personalVoice, limit, logger, readKnowledge, allowMissingNotes, parallel }) {
  async function readNotes() {
    if (!notesEnabled) return [];
    try {
      return (await notes.search(text, voiceRecallOptions(text, personalVoice, limit))).notes;
    } catch (error) {
      logger?.error?.('Core note recall failed', { error: error.message });
      return null;
    }
  }
  if (parallel && allowMissingNotes) {
    const [memories, knowledge] = await Promise.all([readNotes(), readKnowledge()]);
    return { memories, knowledge };
  }
  const memories = await readNotes();
  if (memories === null && !allowMissingNotes) return null;
  return { memories, knowledge: await readKnowledge() };
}

module.exports = { readTurnRecall };
