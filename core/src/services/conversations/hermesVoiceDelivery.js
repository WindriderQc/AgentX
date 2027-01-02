'use strict';

// Native storage may expand a paragraph break in plain speech. Keep every
// line intact, and require byte equality for code, tables and display blocks.
function spokenLines(text) {
  return /[<>`|~]|^[ \t]/m.test(text) ? text : text.replace(/\n{2,}/g, '\n');
}

// A deferred call remains tool_call in the journal, while tool.completed
// and the stored tool_name normally identify the resolved tool.
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;
function resolvedName(call) {
  if (call?.name !== 'tool_call') return call?.name;
  const args = decode(call.arguments);
  if (args.calls == null) return args.name?.trim();
  if (args.name || args.id) return null;
  const calls = decode(args.calls);
  const single = Array.isArray(calls) ? calls.length === 1 && calls[0] : calls;
  return single?.name?.trim();
}

function verifiedTurn(page, state, receipt, submitted) {
  const foreignRun = item => item.run_id != null && item.run_id !== state.runId;
  if (page?.session_id !== receipt.session_id || foreignRun(page) || !Array.isArray(page.data)) return null;
  const start = page.data.findLastIndex(row => row.role === 'user');
  if (start < 0) return null;
  const rows = page.data.slice(start);
  const first = rows[0], tail = rows.at(-1);
  const end = receipt.completed_at ?? receipt.updated_at ?? Date.now() / 1000;
  const outsideRun = time => !Number.isFinite(time) || time < receipt.created_at || time > end;
  if (!Number.isFinite(end) || outsideRun(first.timestamp) || first.content !== submitted.content
      || rows.some(row => row.session_id !== receipt.session_id || foreignRun(row)
        || row.timestamp != null && outsideRun(row.timestamp))) return null;
  // The current native store appends one empty metadata row. It must still
  // belong to this session and time window, and cannot hide another message.
  if (tail.role === 'session_meta' && (tail.content ?? '') === '' && !tail.content_truncated
      && (tail.tool_calls == null || Array.isArray(tail.tool_calls) && !tail.tool_calls.length)
      && !tail.tool_call_id && !tail.tool_name && !tail.reasoning && !tail.reasoning_content) rows.pop();
  const last = rows.at(-1);
  if (last?.role !== 'assistant' || last.tool_calls?.length || last.content !== receipt.output) return null;
  const tools = [...state.toolReceipts], commentary = [], results = [];
  const seen = new Set(), pending = new Map();
  for (const row of rows.slice(1, -1)) {
    if (row.role === 'tool') {
      const call = pending.get(row.tool_call_id);
      if (!call || row.tool_name && row.tool_name !== call.name) return null;
      pending.delete(row.tool_call_id);
      results.push({ ...call, row });
      continue;
    }
    if (row.role !== 'assistant' || pending.size || !Array.isArray(row.tool_calls) || !row.tool_calls.length) return null;
    commentary.push((row.content ?? '').trim());
    // Parallel tools can finish in any order within this phase only.
    const batch = tools.splice(0, row.tool_calls.length);
    for (const { id, function: call } of row.tool_calls) {
      const name = resolvedName(call), deferred = call?.name === 'tool_call';
      if (!name || name === 'tool_call') return null;
      const index = batch.findIndex(r => (r.tool === name || deferred && r.tool === 'tool_call')
        && (r.callId == null || r.callId === id));
      if (index < 0 || typeof id !== 'string' || !id || seen.has(id)) return null;
      batch.splice(index, 1);
      seen.add(id);
      pending.set(id, { name, deferred, phase: commentary.length });
    }
  }
  return !pending.size && !tools.length ? { commentary, results } : null;
}

// Both consumers verify the whole stored turn. Rows and tool arguments
// never enter the public result, speech or durable Core journal.
async function readVerifiedTurn(http, state, receipt, signal) {
  const tools = state.toolReceipts;
  const submitted = state.body?.input?.at(-1);
  if (!tools?.length || tools.length > 24 || signal?.aborted
      || submitted?.role !== 'user' || typeof submitted.content !== 'string' || !submitted.content.trim()
      || !state.runId || state.runId !== receipt.run_id || !Number.isFinite(receipt.created_at)
      || receipt.status !== 'completed' || receipt.partial || receipt.completed === false || receipt.interrupted
      || typeof receipt.output !== 'string' || !receipt.output.trim()
      || typeof receipt.session_id !== 'string' || !/^[a-zA-Z0-9_:-]{1,180}$/.test(receipt.session_id)) return null;
  // One user, at most one commentary per tool, its results and the final
  // assistant row, plus the optional empty session metadata trailer.
  const path = '/api/sessions/' + encodeURIComponent(receipt.session_id)
    + '/messages?order=latest&limit=' + (2 * tools.length + 3);
  try {
    const timeout = AbortSignal.timeout(2500);
    const read = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await http(path, { sessionKey: state.sessionKey, signal: read });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024 || read.aborted) return null;
      chunks.push(chunk);
    }
    return read.aborted ? null : verifiedTurn(JSON.parse(Buffer.concat(chunks).toString('utf8')), state, receipt, submitted);
  } catch { return null; }
}

// Hermes can suppress an interim marker while still streaming its text.
// Account for every word of every phase before comparing the final speech.
async function confirmVoiceDelivery(http, state, receipt, streamed) {
  if (state.channel !== 'voice' || state.body?.input?.at(-1)?.content !== state.requestText
      || !streamed.trimEnd().endsWith(receipt.output.trim().split('\n').at(-1))) return false;
  const turn = await readVerifiedTurn(http, state, receipt);
  if (!turn?.commentary.some(Boolean)) return false;
  let rest = streamed.trimStart();
  for (const text of turn.commentary) {
    if (!rest.startsWith(text)) return false;
    rest = rest.slice(text.length);
    if (/[\p{L}\p{M}\p{N}]$/u.test(text) && /^[\p{L}\p{M}\p{N}]/u.test(rest)) return false;
    rest = rest.trimStart();
  }
  return spokenLines(rest.trimEnd()) === spokenLines(receipt.output.trim());
}

// Diagnostic only, after rejection. Keep neither a second copy of the
// stream nor snippets/hashes. This never changes admission or delivery.
function compareChannels({ streamed, interimEnd }, output) {
  const left = streamed.slice(interimEnd || 0).trimStart(), right = output.trimStart();
  const lengths = { streamLength: left.length, receiptLength: right.length, interimLength: interimEnd || 0 };
  if (Math.max(left.length, right.length) > 32768) return { ...lengths, coverage: 'size_only' };
  try {
    const { createReplyChannels } = require('../voice/replyChannels');
    const project = text => {
      const channels = createReplyChannels({ allowLegacyReport: true });
      channels.push(text);
      const { say, display, written } = channels.end();
      return { speech: say, display, order: written.segments.map(s => s.blockId || s.kind),
        counts: { speechLength: say.length, blocks: display.length, partial: display.some(b => b.partial) } };
    };
    let common = 0;
    while (common < left.length && left[common] === right[common]) common++;
    const a = project(left), b = project(right);
    return { ...lengths, coverage: 'voice_projection', common, stream: a.counts, receipt: b.counts,
      sameSpeech: a.speech === b.speech, sameDisplay: JSON.stringify(a.display) === JSON.stringify(b.display),
      sameOrder: JSON.stringify(a.order) === JSON.stringify(b.order),
      whitespaceOnly: left.replace(/\s+/gu, ' ') === right.replace(/\s+/gu, ' ') };
  } catch { return { ...lengths, coverage: 'size_only' }; }
}

module.exports = { confirmVoiceDelivery, readVerifiedTurn, compareChannels };
