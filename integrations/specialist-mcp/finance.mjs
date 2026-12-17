import {
  createCoreAlertsClient, createCoreFinanceClient, createCorePlanClient, ledgerInputSchema
} from '../openclaw/finance-ledger/core-finance.js';

// Explicit read calls only. Do not forward model parameters to dual-purpose
// clients where a single "apply" or "report" flag would mutate the ledger.
export function createFinanceTools(options) {
  const ledger = createCoreFinanceClient(options);
  const alerts = createCoreAlertsClient({ ...options, storedOnly: true });
  const plan = createCorePlanClient(options);
  const inputSchema = ledgerInputSchema();
  // Explicit list of read operations. GET documents reconciles links in Core.
  const reads = ['balances', 'transactions', 'monthly', 'yearly', 'insights', 'categories',
    'uncategorized', 'rules', 'statements', 'coverage', 'goals', 'review'];
  inputSchema.properties.action.enum = reads;
  delete inputSchema.properties.minCents;
  return [{
    name: 'finance_ledger',
    description: 'Read the Core ledger. Use coverage to check date gaps, then quote only Core display amounts with dates, scope and units. Unknown or missing coverage is not zero. Choose perso or corp for book queries. Rules are shared, goals and review are personal. Never calculate amounts or substitute another scope.',
    inputSchema,
    execute(args) {
      if (!reads.includes(args.action)) throw new Error('Not a ledger read.');
      return ledger(args);
    }
  }, {
    name: 'finance_plan',
    description: 'Read the current personal plan, budget, debts, goals and deadlines. No edits.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['get'] } }, additionalProperties: false },
    execute: () => plan({ action: 'get' })
  }, {
    name: 'finance_alerts',
    description: 'List stored alerts including acknowledged entries. Check dates and truncation. Does not refresh or report alerts.',
    inputSchema: { type: 'object', properties: { action: { type: 'string', enum: ['list'] } }, additionalProperties: false },
    execute: () => alerts({ report: false })
  }];
}
