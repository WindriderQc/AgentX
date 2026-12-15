// A Core row ID identifies a transaction, even when the lookup did not
// identify which purchase the owner meant. Scope lookup receipts to the child.
function childKey(context) {
  return context?.sessionKey?.startsWith(`agent:${context.agentId}:subagent:`) ? context.sessionKey : undefined;
}

const lookupRequired = {
  status: 'lookup_required',
  transactionsUpdated: 0,
  instruction: 'Look up each purchase with finance_ledger transactions using the identifying details from the requester. For a specific date set both from and to.'
};

export function createPurchaseSelection() {
  const sessions = new Map();

  function observe(context, result) {
    const key = childKey(context);
    if (!key || result.action !== 'transactions' || result.authority !== 'agentx.core') return result;
    const filter = result.requested || {};
    if (!filter.q && !filter.from && !filter.to && !filter.account) return result;

    let state = sessions.get(key);
    if (!state) {
      // Untracked children can still read, but cannot authorize a transaction.
      if (sessions.size >= 1024) return result;
      state = { selected: new Set() };
      sessions.set(key, state);
    }
    if (state.choice) return { ...result, purchaseSelection: state.choice };
    const rows = result.rows || [];
    const count = result.totals?.count;
    if (count === 1 && result.truncated === false && rows.length === 1 && rows[0].id) {
      state.selected.add(rows[0].id);
    } else if (count > 1) {
      state.choice = {
        status: 'selection_required',
        transactionsUpdated: 0,
        count,
        candidates: rows.slice(0, 8).map(({ date, flowDisplay, flowCents, description, accountCode }) =>
          ({ date, flowDisplay, flowCents, description, accountCode })),
        instruction: 'For an individual purchase, tell the requester the candidate dates and amounts and ask which to classify. Wait for the owner’s choice. Do not pick a row or substitute a merchant rule.'
      };
      return { ...result, purchaseSelection: state.choice };
    }
    return result;
  }

  function beforeDecision(context, input) {
    const key = childKey(context);
    if (!key) return;
    const state = sessions.get(key);
    // Narrower retries and merchant rules in the same child are not new owner input.
    if (state?.choice) return state.choice;
    if (input.transactions?.some(item => !state?.selected.has(item.id))) return lookupRequired;
  }

  return { observe, beforeDecision, end: key => sessions.delete(key) };
}
