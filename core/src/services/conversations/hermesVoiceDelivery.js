'use strict';

// Native storage may expand a paragraph break in plain speech. Keep every
// line intact, and require byte equality for code, tables and display blocks.
function spokenLines(text) {
  return /[<>`|~]|^[ \t]/m.test(text) ? text : text.replace(/\n{2,}/g, '\n');
}

// Hermes can suppress a repeated interim marker while still streaming its
// text. Only the native turn can confirm that those words accompanied tools.
// No row, argument, reasoning or tool result leaves this comparison.
function matchesVoiceTurn(page, state, receipt, streamed) {
  const foreignRun = item => item.run_id != null && item.run_id !== state.runId;
  if (page?.session_id !== receipt.session_id || foreignRun(page) || !Array.isArray(page.data)) return false;
  const start = page.data.findLastIndex(row => row.role === 'user');
  if (start < 0) return false;
  const rows = page.data.slice(start);
  const first = rows[0], last = rows.at(-1);
  const end = receipt.completed_at ?? Date.now() / 1000;
  const outsideRun = time => !Number.isFinite(time) || time < receipt.created_at || time > end;
  if (!Number.isFinite(end) || outsideRun(first.timestamp)
      || rows.some(row => row.session_id !== receipt.session_id || foreignRun(row)
        || row.timestamp != null && outsideRun(row.timestamp))
      || first.role !== 'user' || first.content !== state.requestText
      || last?.role !== 'assistant' || last.tool_calls?.length || last.content !== receipt.output) return false;
  const tools = state.toolReceipts.map(r => r.tool);
  const seen = new Set(), pending = new Set();
  let rest = streamed.trimStart(), commentary = false;
  for (const row of rows.slice(1, -1)) {
    if (row.role === 'tool') {
      if (!pending.delete(row.tool_call_id)) return false;
      continue;
    }
    if (row.role !== 'assistant' || pending.size || !Array.isArray(row.tool_calls) || !row.tool_calls.length) return false;
    // Parallel tools can finish in any order within this phase only.
    const batch = tools.splice(0, row.tool_calls.length);
    for (const call of row.tool_calls) {
      const index = batch.indexOf(call.function?.name);
      if (index < 0 || typeof call.id !== 'string' || !call.id || seen.has(call.id)) return false;
      batch.splice(index, 1);
      seen.add(call.id);
      pending.add(call.id);
    }
    const text = (row.content ?? '').trim();
    if (!rest.startsWith(text)) return false;
    if (text) commentary = true;
    rest = rest.slice(text.length);
    if (/[\p{L}\p{M}\p{N}]$/u.test(text) && /^[\p{L}\p{M}\p{N}]/u.test(rest)) return false;
    rest = rest.trimStart();
  }
  return commentary && !pending.size && !tools.length && spokenLines(rest.trimEnd()) === spokenLines(receipt.output.trim());
}

async function confirmVoiceDelivery(http, state, receipt, streamed) {
  const tools = state.toolReceipts;
  const submitted = state.body?.input?.at(-1);
  if (state.channel !== 'voice' || !tools?.length || tools.length > 24
      || submitted?.role !== 'user' || typeof submitted.content !== 'string' || submitted.content !== state.requestText
      || !state.runId || state.runId !== receipt.run_id || !Number.isFinite(receipt.created_at)
      || receipt.partial || receipt.completed === false || !receipt.output.trim()
      || !streamed.trimEnd().endsWith(receipt.output.trim().split('\n').at(-1))
      || typeof receipt.session_id !== 'string' || !/^[a-zA-Z0-9_:-]{1,180}$/.test(receipt.session_id)) return false;
  // One user, at most one commentary per tool, its results and the final
  // assistant row. A missing, stale or oversized native page proves nothing.
  const path = '/api/sessions/' + encodeURIComponent(receipt.session_id)
    + '/messages?order=latest&limit=' + (2 * tools.length + 2);
  try {
    const response = await http(path, { sessionKey: state.sessionKey, signal: AbortSignal.timeout(2500) });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) return false;
      chunks.push(chunk);
    }
    return matchesVoiceTurn(JSON.parse(Buffer.concat(chunks).toString('utf8')), state, receipt, streamed);
  } catch { return false; }
}

module.exports = { confirmVoiceDelivery };
