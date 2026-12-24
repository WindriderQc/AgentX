'use strict';

// The subscription can emit completed messages as individual events or in the
// last response. Both representations, when present, must agree.
function check(value) {
  if (!value) throw new Error('Unconfirmed CloudX completion');
}

function text(items) {
  check(Array.isArray(items));
  return items.map(item => {
    if (item.type === 'reasoning') return '';
    check(item.type === 'message' && item.role === 'assistant' && item.status === 'completed' && Array.isArray(item.content));
    return item.content.map(block => {
      check(block.type === 'output_text' && typeof block.text === 'string');
      return block.text;
    }).join('');
  }).join('');
}

async function readReportResponse(response, model) {
  check(response.status === 200 && response.body);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '', bytes = 0, terminal, done = false, id;
  const items = [];
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    check(bytes <= 8_000_000);
    pending += decoder.decode(chunk, { stream: true });
    const records = pending.split(/\r?\n\r?\n/);
    pending = records.pop();
    for (const record of records) {
      const lines = record.split(/\r?\n/).filter(line => line && !line.startsWith(':'));
      if (!lines.length) continue;
      const names = lines.filter(line => line.startsWith('event:'));
      const parts = lines.filter(line => line.startsWith('data:'));
      check(!done && names.length <= 1 && parts.length && names.length + parts.length === lines.length);
      const data = parts.map(line => line.slice(5).trimStart()).join('\n');
      if (data === '[DONE]') { done = true; continue; }
      const event = JSON.parse(data);
      check(!terminal && typeof event.type === 'string' && (!names.length || names[0].slice(6).trim() === event.type)
        && !event.error && !/call|tool|refusal|failed|error|incomplete/.test(event.type));
      if (!id) {
        id = event.response?.id;
        check(event.type === 'response.created' && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(id));
      } else check(event.type !== 'response.created');
      if (event.response) check(event.response.id === id);
      if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
        check(['message', 'reasoning'].includes(event.item?.type));
        if (event.type.endsWith('.done')) {
          check(event.output_index === items.length);
          items.push(event.item);
        }
      }
      if (event.type === 'response.completed') {
        terminal = event.response;
        check(terminal?.status === 'completed' && !terminal.error && !terminal.incomplete_details && terminal.model === model);
      }
    }
  }
  check(!(pending + decoder.decode()).trim() && terminal);
  const answer = text(terminal.output?.length ? terminal.output : items);
  check(answer.trim() && (!items.length || text(items) === answer));
  const usage = terminal.usage;
  check(['input_tokens', 'output_tokens', 'total_tokens'].every(key => Number.isSafeInteger(usage?.[key]) && usage[key] > 0)
    && usage.input_tokens + usage.output_tokens === usage.total_tokens);
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  check(Number.isSafeInteger(cached) && cached >= 0 && cached <= usage.input_tokens);
  return { answer, id, inputTokens: usage.input_tokens, outputTokens: usage.output_tokens, cachedInputTokens: cached };
}
module.exports = { readReportResponse };
