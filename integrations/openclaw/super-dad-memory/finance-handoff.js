// OpenClaw bounds each escaped child result in the requester's settle prompt.
const childResultLimit = 512;
const ledgerHandoff = 'Write a plain-text handoff to the requesting agent in the language of the task, within 400 characters. Lead with the requested result from the ledger receipt, its unit and period. For an average include the denominator. Include any uncertainty or coverage limit that could change its meaning. If the receipt cannot support an answer, say what is missing. Omit progress narration, tables and tool instructions.';

export function registerFinanceHandoff(api) {
  registerHandoff(api, 'finance-ledger', 'comptable', 'finance', ledgerHandoff);
}

export function registerSecretaryHandoff(api) {
  const mailHandoff = 'Write a plain-text handoff to the requesting agent in the language of the task, within 400 characters. Start with the exact requested facts from the opened email, including any requested reference, amount and merchant. Distinguish the message date from a purchase date. If the body gives no purchase date, say it is unknown. Only include email metadata when relevant to the question. Preserve uncertainty and never invent a missing value.';
  registerHandoff(api, 'gmail-secretary', 'secretary', 'mail', mailHandoff);
}

function registerHandoff(api, pluginId, defaultAgent, kind, handoff) {
  const plugins = api.config?.plugins;
  const entry = plugins?.entries?.[pluginId];
  if (!entry || entry.enabled === false || plugins.enabled === false
      || plugins.deny?.includes(pluginId)
      || plugins.allow?.length && !plugins.allow.includes(pluginId)) return;
  const ids = entry.config?.agentIds;
  const agents = new Set(Array.isArray(ids) && ids.length ? ids : [defaultAgent]);
  function isChild(ctx) {
    if (!agents.has(ctx?.agentId)) return false;
    const [scope, agent, kind, id, ...rest] = (ctx.sessionKey || '').split(':');
    return scope === 'agent' && agent === ctx.agentId && kind === 'subagent'
      && Boolean(id) && !rest.length;
  }
  api.on('before_prompt_build', (_event, ctx) => {
    if (isChild(ctx)) return { appendSystemContext: handoff };
  });
  api.on('before_agent_finalize', (event, ctx) => {
    if (!isChild(ctx) || event.sessionKey && event.sessionKey !== ctx.sessionKey
        || typeof event.lastAssistantMessage !== 'string') return;
    const escapedLength = event.lastAssistantMessage.trim().replace(/[<>]/g, '&lt;').length;
    if (escapedLength <= childResultLimit) return;
    return { action: 'revise', reason: `The delegated ${kind} reply exceeds the native child result budget.`,
      retry: { idempotencyKey: `${kind}-child-handoff`, maxAttempts: 1,
        instruction: handoff + ' Rephrase the existing evidence only. Do not call another tool.' } };
  });
}
