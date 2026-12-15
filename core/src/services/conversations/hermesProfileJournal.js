'use strict';

const { createHash } = require('node:crypto');
const { fault } = require('./hermesRunTransport');

// The caller binds forSurface(surface) at installation. The existing canonical
// store already makes sessionId, packId and scopeId immutable and fences writes.
function createHermesProfileJournal(conversations) {
  const scope = binding => ({ sessionId: binding.conversationId, packId: binding.profileId, scopeId: binding.ownerId });
  const trace = (binding, turnId) => createHash('sha256').update(JSON.stringify([binding, turnId])).digest('hex');
  async function previous(binding, turnId) {
    return conversations.getTurn({ ...scope(binding), traceId: trace(binding, turnId) });
  }
  return {
    async create(binding, agentSessionKey) {
      await conversations.createSession({ ...scope(binding), agentId: binding.profileId, agentSessionKey, backend: 'hermes', modeId: 'native', status: 'active' });
    },
    async load(binding) {
      return conversations.getSession({ ...scope(binding), agentId: binding.profileId, backend: 'hermes', status: 'active' });
    },
    list(ownerId, profileId) {
      return conversations.listSessions({ scopeId: ownerId, packId: profileId, agentId: profileId, backend: 'hermes', status: 'active' });
    },
    read(binding) {
      return conversations.readTurns({ ...scope(binding), agentId: binding.profileId, backend: 'hermes', status: 'active' });
    },
    previous,
    async persist(binding, state, expected) {
      const basis = Object.fromEntries(Object.entries(expected).map(([key, value]) =>
        ['hermesRuntime.' + key, value === undefined ? { $exists: false } : value]));
      const updated = await conversations.updateSession({ ...scope(binding), agentId: binding.profileId, backend: 'hermes', status: 'active', ...basis },
        { $set: { hermesRuntime: state } });
      if (!updated) throw fault('The native conversation changed before its journal could be updated.', 'HERMES_JOURNAL_CONFLICT', 409);
    },
    async archive(binding, state) {
      const receipt = state.receipt;
      // A terminal failure closes the turn without exposing native diagnostics
      // or treating a divergent stream as a completed reply.
      if (!receipt || receipt.run_id !== state.runId || !['completed', 'failed', 'cancelled', 'interrupted'].includes(receipt.status)
          || receipt.status === 'completed' && (receipt.completed === false || receipt.partial === true || !receipt.output?.trim())) {
        throw fault('The native reply is unconfirmed.');
      }
      const outcome = state.deliveryError ? 'failed' : receipt.status;
      const replyText = outcome === 'completed' ? receipt.output : '';
      function verify(saved) {
        if (saved?.toolEvidence?.runId !== state.runId || saved.inputText !== state.requestText || saved.replyText !== replyText || saved.outcome !== outcome) {
          throw fault('The saved turn conflicts with its native receipt.', 'HERMES_TURN_CONFLICT', 409);
        }
      }
      const saved = await previous(binding, state.turnId);
      if (saved) return verify(saved);
      try {
        await conversations.recordTurn({
          ...scope(binding), traceId: trace(binding, state.turnId), clientTurnId: state.turnId,
          modeId: 'native', channel: state.channel, inputText: state.requestText, replyText, outcome,
          routingSource: 'hermes/' + binding.profileId, model: receipt.runtime?.model || '', modelProvider: receipt.runtime?.provider || '',
          usage: receipt.usage, toolEvidence: { authority: 'hermes', runId: state.runId, receipts: state.toolReceipts || [] }
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        verify(await previous(binding, state.turnId));
      }
    }
  };
}

module.exports = { createHermesProfileJournal };
