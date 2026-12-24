'use strict';

// A native Hermes approval, answered by the person in the live conversation.
// Hermes owns the request, its deadline and the effect of each choice. Core
// relays one explicit answer to the exact request and never decides itself.
const OFFERED = ['deny', 'once', 'always'];
const COMMAND_LIMIT = 20000;
const problem = (message, code, statusCode) => Object.assign(new Error(message), { code, statusCode });
const text = value => typeof value === 'string' ? value.trim() : '';

function createApprovals({ submit, onActivity, now = Date.now }) {
  const open = new Map();
  let sequence = 0;

  function settle(id) {
    if (!open.delete(id)) return;
    onActivity({ kind: 'approval_settled', agentId: 'hermes', approvalId: id });
  }

  async function answer(row, choice) {
    if (open.get(row.id) !== row) throw problem('This request is no longer waiting.', 'HERMES_APPROVAL_CLOSED', 409);
    if (!row.choices.includes(choice)) throw problem('Hermes does not offer this choice.', 'HERMES_APPROVAL_CHOICE', 400);
    // One answer per request. A lost response is never compensated by another
    // one: Hermes either applied it or refuses the action at its own deadline.
    if (row.answered) throw problem('This request already has an answer.', 'HERMES_APPROVAL_ANSWERED', 409);
    row.answered = true;
    let receipt;
    try {
      receipt = await submit({ request_id: row.id,
        ...(row.generation !== null && { execution_generation: row.generation }), choice });
    } catch (error) {
      if (/^HERMES_HTTP_4\d\d$/.test(error.code || '')) return 'closed';
      throw problem('Hermes did not confirm this answer. It will not be sent again.', 'HERMES_APPROVAL_UNCONFIRMED', 503);
    }
    return receipt?.status === 'resolved' || receipt?.resolved > 0 ? 'accepted' : 'closed';
  }

  return {
    // False means the request cannot be shown faithfully; the caller stops the run.
    receive(event) {
      const id = event.prompt_id || event.request_id;
      if (typeof id !== 'string' || !id || id.length > 256) return false;
      if (open.has(id)) return true; // Hermes replays a pending request to a joining observer.
      const command = text(event.command), description = text(event.description);
      if (!command && !description) return false;
      const native = Array.isArray(event.choices) ? event.choices : ['once', 'deny'];
      // A command too long to display in full can only be refused.
      const truncated = command.length > COMMAND_LIMIT;
      const choices = OFFERED.filter(choice => choice === 'deny' || (!truncated && native.includes(choice)));
      const remaining = Number.isFinite(event.deadline_at) ? event.deadline_at * 1000 - now()
        : Number.isFinite(event.timeout_s) ? event.timeout_s * 1000 : null;
      const row = { id, choices, answered: false,
        generation: Number.isInteger(event.execution_generation) ? event.execution_generation : null };
      open.set(id, row);
      onActivity({ kind: 'approval', agentId: 'hermes', approval: { id, sequence: ++sequence, choices,
        command: command.slice(0, COMMAND_LIMIT), description: description.slice(0, 1000), truncated,
        why: text(event.why).slice(0, 1000), runsOn: text(event.runs_on).slice(0, 80),
        remainingMs: remaining === null ? null : Math.max(0, Math.round(remaining)),
        respond: choice => answer(row, choice) } });
      return true;
    },
    settled(event) {
      const id = event.prompt_id || event.request_id;
      if (id) settle(id); else [...open.keys()].forEach(settle);
    },
    close() { [...open.keys()].forEach(settle); }
  };
}

module.exports = { createApprovals, COMMAND_LIMIT };
