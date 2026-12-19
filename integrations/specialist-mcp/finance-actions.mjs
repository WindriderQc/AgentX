import { isDeepStrictEqual } from 'node:util';
import Ajv from 'ajv';
import { createCorePlanClient, createCoreRulesClient } from '../openclaw/finance-ledger/core-finance.js';

// The runtime confirms the complete arguments once. The underlying client can
// also teach rules across both ledgers. Only pass a single manual decision.
const categorizeSchema = {
  type: 'object', additionalProperties: false, required: ['scope', 'id', 'category', 'tags'],
  properties: {
    scope: { type: 'string', const: 'transaction' },
    id: { type: 'string', pattern: '^[a-f0-9]{24}$' },
    category: { type: 'string', minLength: 1, maxLength: 60, pattern: '^[A-Za-zÀ-ÖØ-öø-ÿ]+(?: [A-Za-zÀ-ÖØ-öø-ÿ]+)*$' },
    // Require canonical tags so Core cannot silently change approved values.
    tags: { type: 'array', maxItems: 8, uniqueItems: true, items: {
      type: 'string', maxLength: 40, pattern: '^(?!.*[0-9]{4})[a-z0-9]+(?:-[a-z0-9]+)*$'
    } }
  }
};

const dateSchema = { type: 'string', pattern: '^[1-9][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$' };
const planSchema = {
  type: 'object', additionalProperties: false, required: ['op', 'section', 'label', 'dueDate'],
  properties: {
    op: { type: 'string', enum: ['add', 'update'] },
    section: { type: 'string', enum: ['openItems', 'watch'] },
    label: { type: 'string', minLength: 1, maxLength: 120, pattern: '^\\S+(?: \\S+)*$' },
    dueDate: dateSchema,
    expectedDueDate: { anyOf: [dateSchema, { type: 'null' }] }
  },
  if: { properties: { op: { const: 'update' } } },
  then: { properties: { expectedDueDate: true }, required: ['expectedDueDate'] },
  else: { properties: { expectedDueDate: false } }
};

const ajv = new Ajv({ strict: true, ownProperties: true });
const validClassification = ajv.compile(categorizeSchema);
const validPlan = ajv.compile(planSchema);
const realDate = date => new Date(date + 'T00:00:00Z').toISOString().slice(0, 10) === date;
const invalid = () => new Error('Invalid or ambiguous finance action. Read the current target before confirming.');
const uncertain = () => new Error('Unverified finance write. Check Core before any retry.');

async function categorize(save, args) {
  if (!validClassification(args)) throw invalid();
  const { scope, category, tags, id } = args;
  const request = { transactions: [{ id, category, tags }] };
  const { saved, transactionsUpdated } = await save(request).catch(() => { throw uncertain(); });
  const row = Array.isArray(saved) && saved.length === 1 && saved[0];
  if (!row || row.id !== id || row.cleared || row.category !== category || !isDeepStrictEqual(row.tags, tags)
      || ![0, 1].includes(transactionsUpdated)) throw uncertain();
  return { authority: 'agentx.core', scope, saved: 1, transactionsUpdated };
}

async function editDeadline(plan, args) {
  if (!validPlan(args) || args.label.length > 120 || /[\p{Cc}\p{Cf}]/u.test(args.label) || !realDate(args.dueDate)
      || (args.expectedDueDate && !realDate(args.expectedDueDate))) throw invalid();
  const { op, section, label, dueDate, expectedDueDate } = args;
  const key = section === 'openItems' ? 'title' : 'what';
  const before = await plan({ action: 'get' }).catch(() => { throw invalid(); });
  const rows = before[section];
  if (!Array.isArray(rows) || rows.length > 40 || rows.some(row => typeof row?.[key] !== 'string')) throw invalid();
  const needle = label.toLowerCase();
  const adding = op === 'add';
  let index = rows.length;
  let operation;
  if (adding) {
    if (rows.length >= 40 || rows.some(row => row[key].toLowerCase() === needle)) throw invalid();
    operation = { op, section, item: { [key]: label, dueDate, kind: 'task' } };
  } else {
    // Core's match searches every string by substring. Require a unique
    // candidate and its exact label. Matching again in Core is safer than
    // writing a stale index if items move between the read and the write.
    const candidates = rows.filter(row => Object.values(row).some(value =>
      typeof value === 'string' && value.toLowerCase().includes(needle)));
    if (candidates.length !== 1 || candidates[0][key] !== label || candidates[0].dueDate !== expectedDueDate
        || dueDate === expectedDueDate) throw invalid();
    index = rows.indexOf(candidates[0]);
    operation = { op, section, match: label, item: { dueDate } };
  }
  const { applied, plan: saved } = await plan({ action: 'apply', ops: [operation] }).catch(() => { throw uncertain(); });
  const result = saved?.[section];
  if (!isDeepStrictEqual(applied, [{ op, section, index }]) || !Array.isArray(result)
      || result.length !== rows.length + Number(adding) || result[index]?.[key] !== label
      || result[index].dueDate !== dueDate || (adding && result[index].kind !== 'task')
      || rows.some((row, i) => !isDeepStrictEqual(result[i], i === index ? { ...row, dueDate } : row))) throw uncertain();
  return { authority: 'agentx.core', op, section, applied: 1 };
}

export function createFinanceActions(options) {
  const save = createCoreRulesClient(options);
  const plan = createCorePlanClient(options);
  return [{
    name: 'finance_categorize',
    description: 'After owner approval, replace category and tags on ONE uniquely identified Core transaction by id. Use scope transaction, the exact category from finance_ledger rules and lowercase ASCII tags ([] clears tags). Does not change rules or move money. Reconcile uncertain writes before retrying.',
    inputSchema: categorizeSchema,
    execute: args => categorize(save, args)
  }, {
    name: 'finance_apply_plan',
    description: 'After owner approval, add one dated task or update only one due date on the personal plan. Read finance_plan first. Use exact title (openItems) or what (watch) as label. For update include expectedDueDate from the current row, null if undated. Dates use YYYY-MM-DD. This can affect Core reminders. Reconcile uncertain writes before retrying.',
    inputSchema: planSchema,
    execute: args => editDeadline(plan, args)
  }];
}
