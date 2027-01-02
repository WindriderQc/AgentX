'use strict';

const { readVerifiedTurn } = require('./hermesVoiceDelivery');

// A native tool event carries a name, never a grant. Match the original
// request, every call/result pair and the final answer in the same native run
// before passing one media action to the active personal surface.
function mediaKey(name) {
  if (typeof name !== 'string') return null;
  if (/^(?:mcp__agentx_owner__|mcp_agentx_owner_)youtube_(?:search|play)$/.test(name)) return 'youtubeTicket';
  if (/^(?:mcp__agentx_owner__|mcp_agentx_owner_)control_presentation$/.test(name)) return 'controlTicket';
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
  if (key === 'controlTicket') return data?.contract === 'agentx.presentation-control/v1' && !failed(data)
    && data.status === 'prepared' && typeof data.controlTicket === 'string' && uuid.test(data.controlTicket) ? data.controlTicket : null;
  return data?.contract === 'agentx.youtube/v1' && !failed(data) && (!data.status || data.status === 'prepared')
    && typeof data.youtubeTicket === 'string' && uuid.test(data.youtubeTicket) ? data.youtubeTicket : null;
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

function toolResult(key, { name, deferred, row }) {
  if (failed(row) || row.content_truncated || row.name && row.name !== name) return null;
  const body = nativeContent(row.content, name);
  if (failed(body)) return null;
  if (!deferred || !body?.results) return mcpValue(key, body);
  if (!Array.isArray(body.results) || body.results.length !== 1) return null;
  const [item] = body.results;
  return failed(item) || item?.name !== name ? null : mcpValue(key, item.result);
}

const search = name => mediaKey(name) === 'youtubeTicket' && name.endsWith('youtube_search');

async function mediaDelivery(http, state, receipt, { signal, youtubeEnabled, soundEnabled }) {
  const tools = state.toolReceipts;
  const enabled = key => key === 'soundId' ? soundEnabled === true : youtubeEnabled === true;
  if (!tools?.length || tools.length > 24 || signal?.aborted || failed(receipt)
      || tools.some(r => r.runId !== state.runId || r.status !== 'completed')) return null;
  const candidates = tools.filter(r => r.tool === 'tool_call' || mediaKey(r.tool));
  if (!candidates.length || candidates.some(r => r.tool !== 'tool_call' && !enabled(mediaKey(r.tool)))) return null;
  if (candidates.length > 1 && (candidates.some(r => !r.callId || r.tool !== 'tool_call' && !search(r.tool))
      || new Set(candidates.map(r => r.callId)).size !== candidates.length)) return null;
  try {
    const turn = await readVerifiedTurn(http, state, receipt, signal);
    if (!turn) return null;
    const calls = turn.results.filter(call => mediaKey(call.name));
    if (calls.length !== candidates.length) return null;
    // A discovery retry can refine a list. Every search must be successful,
    // individually paired and sequential. Never combine or repeat playback.
    const seen = new Set();
    let media, lastPhase;
    for (const call of calls) {
      const key = mediaKey(call.name);
      if (!enabled(key) || calls.length > 1 && (!search(call.name) || call.phase === lastPhase)) return null;
      const value = toolResult(key, call);
      if (!value || seen.has(value)) return null;
      seen.add(value);
      lastPhase = call.phase;
      media = { key, value };
    }
    return media;
  } catch { return null; } // Normal dialogue survives malformed native evidence.
}

module.exports = { mediaDelivery, nativeContent, failed };
