import { isTranslationSession } from '../../../shared/quotedTranslation.cjs';
import { readState } from "./store.js";
import { nativeSettlementPath, nativeToolChecks } from './tool-evidence.js';
import { isNativeToolCallId } from '../../../shared/nativeToolCallId.cjs';
import { openclawTurnUsage } from '../../../shared/openclawTurnUsage.cjs';

const invalid = message => Object.assign(new Error(message), { statusCode: 400 });
const householdAgent = key => isTranslationSession(key) ? 'main' : /^agent:([a-z0-9][a-z0-9_-]*):household:direct:[a-f0-9-]{36}$/.exec(key || '')?.[1];

export function configuredAgents(config = {}) {
  return config.agents?.entries || Object.fromEntries((config.agents?.list || []).map(agent => [agent.id, agent]));
}

export function householdWorkspace(context, config, resolveWorkspace) {
  const agent = householdAgent(context.sessionKey);
  if (!agent || context.agentId !== agent || !configuredAgents(config)[agent]) return null;
  return resolveWorkspace ? resolveWorkspace(agent) : configuredAgents(config)[agent].workspace || null;
}

// Display only: the native model object stays in OpenClaw. No model is selected
// from this projection and no credential, path, prompt or tool allowlist leaves it.
export function agentCatalog(config = {}, modelFor = () => null) {
  return Object.entries(configuredAgents(config)).map(([id, agent]) => ({
    id, name: agent.identity?.name || agent.name || id,
    model: modelFor(id) || null,
    toolsProfile: agent.tools?.profile || config.tools?.profile || null,
    personalNotes: id === 'main'
  }));
}
// Native evidence is projected without copying the transcript or owning notes.
const finalText = message => {
  if (message?.stopReason !== 'stop' || message.phase === 'commentary' || !Array.isArray(message.content)
      || message.content.some(part => part.type === 'toolCall')) return '';
  return message.content.filter(part => part.type === 'text').map(part => part.text || '').join('\n').trim();
};
const yielded = message => message?.stopReason === 'toolUse' && Array.isArray(message.content)
  && message.content.some(part => part.type === 'toolCall' && part.name === 'sessions_yield');
// These tools finish in a background task: the run ends on the call, and the
// task's completion run (`<tool>:<taskId>:...`) answers this session afterwards.
const BACKGROUND_TOOLS = new Set(['image_generate']);
const backgroundTool = message => message?.stopReason === 'toolUse' && Array.isArray(message.content)
  && message.content.filter(part => part?.type === 'toolCall')
    .map(part => part.name === 'tool_call' ? String(part.arguments?.id || '').split(':').at(-1) : part.name)
    .find(name => BACKGROUND_TOOLS.has(name));

export function nativeTurnAnswer(history, sessionKey, runId) {
  const unavailable = { status: 'unavailable', source: 'openclaw/sessions.get', runId };
  if (history?.sessionKey !== sessionKey || !Array.isArray(history.messages)) return unavailable;
  const messages = history.messages;
  const last = messages.findLastIndex(row => row?.role === 'assistant' && row.__openclaw?.runId === runId);
  const message = messages[last];
  // A run that delegated to a sub-agent ends on sessions_yield. Its answer
  // arrives in the native announce run that settles this session afterwards.
  const later = messages.slice(last + 1);
  const next = later.findIndex(row => row?.role === 'assistant' && /^resp_/.test(row.__openclaw?.runId || ''));
  const sameTurn = next < 0 ? later : later.slice(0, next);
  if (yielded(message)) {
    const settle = `announce:requester-settle:${sessionKey.split(':')[1]}:${sessionKey}:`;
    const reply = sameTurn.filter(row => row?.role === 'assistant' && row.__openclaw?.runId?.startsWith(settle)).at(-1);
    const text = finalText(reply);
    return text ? { status: 'ready', source: 'openclaw/sessions.get', runId, deliveredBy: reply.__openclaw.runId, messageId: reply.__openclaw.id, text }
      : { status: 'yielded', source: 'openclaw/sessions.get', runId };
  }
  const background = backgroundTool(message);
  if (background) {
    // Only completions before the next Household turn belong to this one.
    const reply = sameTurn.filter(row => row?.role === 'assistant'
      && row.__openclaw?.runId?.startsWith(`${background}:`) && finalText(row)).at(-1);
    return reply ? { status: 'ready', source: 'openclaw/sessions.get', runId, deliveredBy: reply.__openclaw.runId,
      messageId: reply.__openclaw.id, text: finalText(reply) } : { status: 'yielded', source: 'openclaw/sessions.get', runId };
  }
  const text = finalText(message);
  return text ? { status: 'ready', source: 'openclaw/sessions.get', runId, messageId: message.__openclaw.id, text } : unavailable;
}

// A provider can persist an assistant terminal error or a failed-before-reply
// marker even when agent_end is missing or reports success. The exact native
// transcript is authoritative; absence is not a stop.
export function nativeTurnFailure(history, sessionKey, runId) {
  if (history?.sessionKey !== sessionKey || !Array.isArray(history.messages)) return null;
  const terminal = history.messages.findLast(row => row?.role === 'assistant' && row.__openclaw?.runId === runId);
  if (finalText(terminal)) return null;
  const marker = terminal?.stopReason === 'error' ? terminal : history.messages.findLast(row => row?.role === 'custom'
    && row.customType === 'run-failed-before-reply' && row.details?.runId === runId
    && typeof row.__openclaw?.id === 'string' && row.__openclaw.id.length > 0
    && row.__openclaw.id.length <= 200);
  if (!marker || typeof marker.__openclaw?.id !== 'string' || !marker.__openclaw.id || marker.__openclaw.id.length > 200) return null;
  const at = marker.__openclaw.recordTimestampMs ?? marker.timestamp;
  return { runId, sessionKey, status: 'failed', model: null, provider: null,
    at: Number.isFinite(at) && Math.abs(at) <= 8640000000000000 ? new Date(at).toISOString() : null,
    durationMs: null, source: 'openclaw/sessions.get', messageId: marker.__openclaw.id };
}

// What the run is doing, for a spoken progress line: tool names and a target
// agent id only. Arguments, results and commentary never leave OpenClaw.
const safeName = value => typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,120}$/.test(value) ? value : null;
export function nativeTurnProgress(history, sessionKey, runId) {
  if (history?.sessionKey !== sessionKey || !Array.isArray(history.messages)) return [];
  return history.messages.filter(row => row?.role === 'assistant' && row.__openclaw?.runId === runId && Array.isArray(row.content))
    .flatMap(row => row.content.map((part, index) => ({ part, id: isNativeToolCallId(part?.id) ? part.id : `${row.__openclaw.id}:${index}` })))
    .filter(({ part }) => part?.type === 'toolCall' && safeName(part.name))
    .map(({ part, id }) => {
      // Deferred tools run through tool_call with the native tool id inside.
      const wrapped = part.name === 'tool_call' && safeName(part.arguments?.id);
      const args = (wrapped ? part.arguments.args : part.arguments) || {};
      const agentId = typeof args.agentId === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(args.agentId) ? args.agentId : undefined;
      return { id, tool: wrapped ? wrapped.split(':').at(-1) : part.name, ...(agentId ? { agentId } : {}) };
    });
}

export function continuityOperations({ workspace, config, resolveWorkspace, modelFor, readHistory, workAgentId, guardianAgentId, quotedTranslationV1 = false }) {
  if (['main', 'family', workAgentId].includes(guardianAgentId)) guardianAgentId = undefined;
  return async request => {
    if (!request || typeof request !== "object" || Array.isArray(request)) throw invalid("Expected an object");
    const operation = request.operation;
    let result;
    if (operation === 'agents') {
      if (!config) throw new Error('Native agent configuration unavailable');
      result = { agents: agentCatalog(config, modelFor).filter(agent => agent.id !== workAgentId)
        .map(agent => agent.id === guardianAgentId ? { ...agent, internal: true } : agent),
        capabilities: { isolatedWork: true, nativeReadBudget: true, nativeConversation: true, ...(quotedTranslationV1 && { quotedTranslationV1: true }) } };
    } else if (operation === 'work_attempt') {
      const agent = householdAgent(request.sessionKey);
      const isolatedMain = agent === 'main' || request.isolatedConsultation === true && ['secretary', 'comptable', 'leadx', 'cloudx'].includes(agent);
      if (!isolatedMain && (!workAgentId || agent !== workAgentId)) throw invalid('A configured worker attempt is required');
      const agentWorkspace = householdWorkspace({ agentId: agent, sessionKey: request.sessionKey }, config, resolveWorkspace);
      if (!agentWorkspace) throw invalid('The native worker is unavailable');
      const history = await readHistory(request.sessionKey);
      const ids = [...new Set((history?.sessionKey === request.sessionKey ? history.messages || [] : [])
        .filter(message => message.role === 'assistant').map(message => message.__openclaw?.runId)
        .filter(id => /^resp_[a-f0-9-]{36}$/.test(id || '')))];
      const state = await readState(agentWorkspace);
      const runs = (state.runs || []).filter(run => run.sessionKey === request.sessionKey);
      const candidates = [...new Set([...ids, ...runs.map(run => run.runId)].filter(id => /^resp_[a-f0-9-]{36}$/.test(id || '')))];
      // A work session owns one initial Responses run. Ambiguity is retained,
      // never resolved by choosing a later run or starting another attempt.
      const runId = request.runId || (isolatedMain ? candidates.length === 1 ? candidates[0] : null : ids.at(-1) || runs.at(-1)?.runId) || null;
      const capsule = runs.find(run => run.runId === runId) || null;
      const failure = nativeTurnFailure(history, request.sessionKey, runId);
      result = { sessionKey: request.sessionKey, runId, run: capsule?.status === 'failed' ? capsule : failure || capsule,
        status: runId ? 'observed' : 'unknown', source: 'openclaw/sessions.get' };
      // No history or capsule absence is a proof that a request was not sent.
    } else if (operation === 'foreground_continuation') {
      const { sessionKey, runId, continuationId } = request;
      if (householdAgent(sessionKey) !== 'main' || !/^resp_[a-f0-9-]{36}$/.test(runId || '')) throw invalid('A Main turn is required');
      const path = nativeSettlementPath(await readHistory(sessionKey), sessionKey, runId, continuationId);
      result = { sessionKey, runId, continuationId, verified: Boolean(path) };
    } else if (operation === "turn") {
      const agent = householdAgent(request.sessionKey);
      if (!/^resp_[a-f0-9-]{36}$/.test(request.runId || "") || !agent) {
        throw invalid("A Household agent turn is required");
      }
      const agentWorkspace = config ? householdWorkspace({ agentId: agent, sessionKey: request.sessionKey }, config, resolveWorkspace)
        : agent === 'main' ? workspace : null;
      if (!agentWorkspace) throw invalid('The native agent is unavailable');
      const state = await readState(agentWorkspace);
      const matches = row => row.runId === request.runId && row.sessionKey === request.sessionKey;
      result = { run: (state.runs || []).find(matches) || null, receipts: state.receipts.filter(matches) };
      // Read the existing native transcript, never copy another conversation
      // into the receipt capsule. Responses SSE merges tool preambles and final
      // text, so only a completed native assistant message is safe to deliver.
      let history;
      try { if (typeof readHistory === 'function') history = await readHistory(request.sessionKey); }
      catch {
        // Preserve the fresh run/tool capsule while distinguishing a failed
        // transcript read from a successful non-final or invalid observation.
        result.answerObservation = { status: 'unavailable', reason: 'read_failed',
          source: 'openclaw/sessions.get', runId: request.runId, sessionKey: request.sessionKey };
      }
      const failure = nativeTurnFailure(history, request.sessionKey, request.runId);
      if (result.run?.status !== 'failed' && failure) result.run = failure;
      result.answer = nativeTurnAnswer(history, request.sessionKey, request.runId);
      if (result.run && result.answer.status === 'ready' && !result.answer.deliveredBy) {
        result.run = { ...result.run, usage: openclawTurnUsage(history, request.sessionKey, request.runId) };
      }
      result.progress = nativeTurnProgress(history, request.sessionKey, request.runId);
      result.toolChecks = nativeToolChecks(history, request.sessionKey, request.runId, result.answer.deliveredBy);
      if (result.answer.deliveredBy && result.toolChecks.settledChild === null) {
        const path = nativeSettlementPath(history, request.sessionKey, request.runId, result.answer.deliveredBy);
        if (path?.length > 1) Object.assign(result.toolChecks, { settledPath: path, settledChild: path.at(-1) });
      }
    } else throw invalid("Choose agents or turn; notes belong to AgentX Core");
    return { ok: true, authority: "openclaw.nestor", operation, ...result };
  };
}

export function continuityHttpHandler(operate, unavailableMessage = "Nestor personal notes are unavailable") {
  return async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const send = (status, body) => { res.statusCode = status; res.end(JSON.stringify(body)); return true; };
    if (req.method !== "POST") { res.setHeader("Allow", "POST"); return send(405, { ok: false, message: "Use POST" }); }
    const controller = new AbortController();
    const closed = () => { if (!res.writableEnded) controller.abort(); };
    res.once('close', closed);
    try {
      let bytes = 0;
      const chunks = [];
      for await (const chunk of req) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 16384) return send(413, { ok: false, message: "Request is too large" });
        chunks.push(Buffer.from(chunk));
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { throw invalid("Invalid JSON"); }
      return send(200, await operate(body, { signal: controller.signal }));
    } catch (error) {
      return send(error.statusCode === 400 ? 400 : 503, { ok: false,
        message: error.statusCode === 400 ? error.message : unavailableMessage });
    } finally { res.off('close', closed); }
  };
}
