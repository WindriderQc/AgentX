'use strict';

// A native tool event carries a name, never a grant. Match the original
// request, every call/result pair and the final answer in the same native run
// before passing one media action to the active personal surface.
function mediaKey(name) {
  if (typeof name !== 'string') return null;
  if (/^(?:mcp__agentx_owner__|mcp_agentx_owner_)youtube_(?:search|play)$/.test(name)) return 'youtubeTicket';
  if (/^(?:mcp__agentx_core__|mcp_agentx_core_)get_sound$/.test(name)) return 'soundId';
  return null;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const failed = value => value?.error || value?.isError || value?.is_error || value?.ok === false
  || value?.success === false || ['failed', 'error', 'cancelled', 'interrupted'].includes(value?.status);
const decode = value => typeof value === 'string' ? JSON.parse(value) : value;

function validatedValue(key, data) {
  if (key === 'soundId') {
    const id = data?.sound?.id;
    return !failed(data) && data?.status === 'available' && data.playback === 'client_required'
      && data.playbackRequested === true && typeof id === 'string' && /^[a-z0-9_-]{1,80}$/.test(id) ? id : null;
  }
  return data?.contract === 'agentx.youtube/v1' && !failed(data) && (!data.status || data.status === 'prepared')
    && typeof data.youtubeTicket === 'string' && uuid.test(data.youtubeTicket) ? data.youtubeTicket : null;
}

// Hermes stores a deferred assistant call as tool_call but emits its resolved
// name in tool.completed and tool_name. Only a single local call can match.
function resolvedName(call) {
  if (call?.name !== 'tool_call') return call?.name;
  const args = decode(call.arguments);
  if (args.calls == null) return args.name?.trim();
  if (args.name || args.id) return null;
  const calls = decode(args.calls);
  const single = Array.isArray(calls) ? calls.length === 1 && calls[0] : calls;
  return single?.name?.trim();
}

// Native Hermes wraps the MCP JSON in one labelled external-data block.
// Strip only this envelope, with its source checked against the stored call.
function nativeContent(raw, name) {
  if (typeof raw !== 'string' || !raw.startsWith('<untrusted_tool_result')) return decode(raw);
  const header = '<untrusted_tool_result source="' + name + '">\n';
  const trailer = '\n</untrusted_tool_result>';
  const start = raw.indexOf('\n\n', header.length);
  if (!raw.startsWith(header) || !raw.endsWith(trailer) || start < 0
      || raw.slice(header.length, start).includes('\n')) return null;
  return decode(raw.slice(start + 2, -trailer.length));
}

// Only decode the MCP result envelope. Do not search text, arguments, titles
// or arbitrary nested JSON for tokens.
function mcpValue(key, raw) {
  const result = decode(raw);
  if (failed(result)) return null;
  if (result?.contract || result?.sound) return validatedValue(key, result);
  // Hermes serializes the JSON text block under "result" and normally
  // deduplicates the corresponding structuredContent.
  if (result?.result != null) {
    const value = validatedValue(key, decode(result.result));
    return result.content || result.structuredContent && validatedValue(key, result.structuredContent) !== value ? null : value;
  }
  const content = Array.isArray(result) ? result : result?.content;
  if (!content) return validatedValue(key, result?.structuredContent);
  if (!Array.isArray(content) || content.length !== 1 || content[0].type !== 'text') return null;
  const value = validatedValue(key, decode(content[0].text));
  return result.structuredContent && validatedValue(key, result.structuredContent) !== value ? null : value;
}

function toolResult(key, { name, deferred }, row) {
  if (failed(row) || row.content_truncated || row.name && row.name !== name || row.tool_name && row.tool_name !== name) return null;
  const body = nativeContent(row.content, name);
  if (failed(body)) return null;
  if (!deferred || !body?.results) return mcpValue(key, body);
  if (!Array.isArray(body.results) || body.results.length !== 1) return null;
  const [item] = body.results;
  return failed(item) || item?.name !== name ? null : mcpValue(key, item.result);
}

function verifiedMedia(page, state, receipt, submitted, enabled) {
  const foreign = row => row.run_id != null && row.run_id !== state.runId;
  if (page?.session_id !== receipt.session_id || foreign(page) || !Array.isArray(page.data)) return null;
  const start = page.data.findLastIndex(row => row.role === 'user');
  if (start < 0) return null;
  const rows = page.data.slice(start), first = rows[0], last = rows.at(-1);
  const end = receipt.completed_at ?? receipt.updated_at ?? Date.now() / 1000;
  const outside = time => !Number.isFinite(time) || time < receipt.created_at || time > end;
  if (!Number.isFinite(end) || outside(first.timestamp) || first.content !== submitted.content
      || rows.some(row => row.session_id !== receipt.session_id || foreign(row) || row.timestamp != null && outside(row.timestamp))
      || last.role !== 'assistant' || last.tool_calls?.length || last.content !== receipt.output) return null;
  const tools = [...state.toolReceipts];
  const seen = new Set(), pending = new Map();
  let media;
  for (const row of rows.slice(1, -1)) {
    if (row.role === 'tool') {
      const call = pending.get(row.tool_call_id);
      if (!call) return null;
      pending.delete(row.tool_call_id);
      const key = mediaKey(call.name);
      if (key) {
        if (media || !enabled(key)) return null;
        const value = toolResult(key, call, row);
        if (!value) return null;
        media = { key, value };
      }
      continue;
    }
    if (row.role !== 'assistant' || pending.size || !Array.isArray(row.tool_calls) || !row.tool_calls.length) return null;
    // Parallel completions can be permuted only inside their own batch.
    const batch = tools.splice(0, row.tool_calls.length);
    for (const { id, function: call } of row.tool_calls) {
      const name = resolvedName(call), deferred = call?.name === 'tool_call';
      if (!name || name === 'tool_call') return null;
      const index = batch.findIndex(r => (r.tool === name || deferred && r.tool === 'tool_call')
        && (r.callId == null || r.callId === id));
      if (index < 0 || typeof id !== 'string' || !id || seen.has(id)) return null;
      batch.splice(index, 1);
      seen.add(id);
      pending.set(id, { name, deferred });
    }
  }
  return !pending.size && !tools.length ? media : null;
}

async function mediaDelivery(http, state, receipt, { signal, youtubeEnabled, soundEnabled }) {
  const tools = state.toolReceipts, submitted = state.body?.input?.at(-1);
  const enabled = key => key === 'soundId' ? soundEnabled === true : youtubeEnabled === true;
  const candidates = tools?.filter(r => r.tool === 'tool_call' || mediaKey(r.tool));
  if (!tools?.length || tools.length > 24 || signal?.aborted
      || candidates.length !== 1 || candidates[0].tool !== 'tool_call' && !enabled(mediaKey(candidates[0].tool))
      || tools.some(r => r.runId !== state.runId || r.status !== 'completed')
      || submitted?.role !== 'user' || typeof submitted.content !== 'string' || !submitted.content.trim()
      || !state.runId || state.runId !== receipt.run_id || !Number.isFinite(receipt.created_at)
      || receipt.status !== 'completed' || receipt.partial || receipt.completed === false || receipt.interrupted || failed(receipt)
      || typeof receipt.output !== 'string' || !receipt.output.trim()
      || typeof receipt.session_id !== 'string' || !/^[a-zA-Z0-9_:-]{1,180}$/.test(receipt.session_id)) return null;
  const path = '/api/sessions/' + encodeURIComponent(receipt.session_id)
    + '/messages?order=latest&limit=' + (2 * tools.length + 2);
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
    return read.aborted ? null : verifiedMedia(JSON.parse(Buffer.concat(chunks).toString('utf8')), state, receipt, submitted, enabled);
  } catch { return null; } // Normal dialogue survives unavailable or malformed native evidence.
}

module.exports = { mediaDelivery };
