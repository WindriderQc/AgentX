// OpenClaw bounds each escaped child result in the requester's settle prompt.
const childResultLimit = 512;
const handoff = 'Write a plain-text handoff to the requesting agent in the language of the task, within 400 characters. Lead with the requested result from the ledger receipt, its unit and period. For an average include the denominator. Include any uncertainty or coverage limit that could change its meaning. If the receipt cannot support an answer, say what is missing. Omit progress narration, tables and tool instructions.';

export function registerFinanceHandoff(api) {
  const plugins = api.config?.plugins;
  const finance = plugins?.entries?.['finance-ledger'];
  if (!finance || finance.enabled === false || plugins.enabled === false
      || plugins.deny?.includes('finance-ledger')
      || plugins.allow?.length && !plugins.allow.includes('finance-ledger')) return;
  const ids = finance.config?.agentIds;
  const agents = new Set(Array.isArray(ids) && ids.length ? ids : ['comptable']);
  function isFinanceChild(ctx) {
    if (!agents.has(ctx?.agentId)) return false;
    const [scope, agent, kind, id, ...rest] = (ctx.sessionKey || '').split(':');
    return scope === 'agent' && agent === ctx.agentId && kind === 'subagent'
      && Boolean(id) && !rest.length;
  }
  api.on('before_prompt_build', (_event, ctx) => {
    if (isFinanceChild(ctx)) return { appendSystemContext: handoff };
  });
  api.on('before_agent_finalize', (event, ctx) => {
    if (!isFinanceChild(ctx) || event.sessionKey && event.sessionKey !== ctx.sessionKey
        || typeof event.lastAssistantMessage !== 'string') return;
    const escapedLength = event.lastAssistantMessage.trim().replace(/[<>]/g, '&lt;').length;
    if (escapedLength <= childResultLimit) return;
    return { action: 'revise', reason: 'The delegated finance reply exceeds the native child result budget.',
      retry: { idempotencyKey: 'finance-child-handoff', maxAttempts: 1,
        instruction: handoff + ' Rephrase the existing evidence only. Do not call another tool.' } };
  });
}
