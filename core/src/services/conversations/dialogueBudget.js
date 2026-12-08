'use strict';

const HISTORY_BUDGET = Object.freeze({ defaultTokens: 4096, min: 256, max: 8192 });

// Keep a contiguous suffix of dialogue. A user message and its answer move
// together. Standalone events and unanswered requests occupy their own slot.
function recentExchanges(messages, fits) {
  let start = messages.length;
  while (start > 0) {
    const last = start - 1;
    const first = messages[last].role === 'assistant' && messages[last - 1]?.role === 'user' ? last - 1 : last;
    if (!fits(messages.slice(first))) break;
    start = first;
  }
  return messages.slice(start);
}

function limitHistory(messages, tokens) {
  const { estimateInputTokens } = require('../inferenceContractService');
  return recentExchanges(messages, history => estimateInputTokens({ messages: history }).tokens <= tokens);
}

function fitDialogueToContext({ messages, system, tools, windowTokens, outputTokens }, range) {
  if (!range?.count || !Array.isArray(messages) || !Number.isFinite(windowTokens) || windowTokens <= 0 || !(outputTokens > 0)) return messages;
  const end = range.start + range.count;
  const before = messages.slice(0, range.start), after = messages.slice(end);
  const withHistory = history => [...before, ...history, ...after];
  const { estimateInputTokens } = require('../inferenceContractService');
  const available = windowTokens - outputTokens;
  const history = recentExchanges(messages.slice(range.start, end),
    selected => estimateInputTokens({ system, tools, messages: withHistory(selected) }).tokens <= available);
  return withHistory(history);
}

module.exports = { HISTORY_BUDGET, recentExchanges, limitHistory, fitDialogueToContext };
