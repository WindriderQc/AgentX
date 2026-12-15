import { digest, nowIso, readState, updateState } from "./store.js";
import { verifiedIssResult } from './iss-evidence.js';
import { nativeActionProvenance } from '../action-provenance.mjs';
import { isNativeToolCallId } from '../../../shared/nativeToolCallId.cjs';
import { createWorkQueueClient, morningQueueExample } from './work-queue.js';
import { createCoreFinanceBriefClient } from './core-finance-brief.js';
import { lifeAtlasBrief } from './core-atlas.js';

export function decodeResult(result) {
  if (result?.isError) return { error: "tool_error" };
  if (result?.structuredContent) return result.structuredContent;
  // Native OpenClaw MCP keeps the server payload inside transport details.
  if (result?.details?.structuredContent) return result.details.structuredContent;
  if (result?.details) return result.details;
  const text = result?.content?.find(item => item.type === "text")?.text;
  if (text) { try { return JSON.parse(text); } catch { return null; } }
  return result && typeof result === "object" ? result : null;
}

export async function agentxRead(baseUrl, name, args, fetchImpl = fetch) {
  if (!["list_personal_tasks", "personal_briefing", "rag_search", "network_devices", "storage_summary", "find_files", "gpu_status", "read_presentation", "janitor_report_view"].includes(name)) throw new Error("Unsupported Nestor read");
  const response = await fetchImpl(new URL("/mcp", baseUrl), {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: "nestor-read", method: "tools/call", params: { name, arguments: args } }),
  });
  if (!response.ok) throw new Error("AgentX source unavailable");
  const body = await response.json();
  // A refused argument is the caller's to correct; it is not an outage.
  const refused = body.result?.isError ? body.result.structuredContent : null;
  if (refused?.error === "INVALID_ARGUMENTS") throw new Error(`Invalid request: ${String(refused.message || "").slice(0, 300)}`);
  const data = decodeResult(body.result);
  if (body.error || body.result?.isError || !data || data.error || data.ok === false) throw new Error("AgentX source unavailable");
  return data;
}

export async function contextFor(workspace, query, { includeMemory = false, includeTasks = false, sessionKey, readTasks, readNotes } = {}) {
  const state = await readState(workspace);
  const memoryConsulted = includeMemory;
  const memory = memoryConsulted ? await readNotes({ action: 'context', query, limit: 4 }) : { notes: [] };
  const notes = memory.notes.slice(0, 4).map(note => ({ id: note.id, kind: note.kind,
    sourceRef: 'agentx-note:' + note.id, text: note.text.slice(0, 800),
    textTruncated: note.text.length > 800, expiresAt: note.expiresAt }));
  // The continuity endpoint retains full evidence. Conversational context only
  // needs recent outcomes from this native session, never another chat's calls.
  const receipts = sessionKey ? state.receipts.filter(r => r.sessionKey === sessionKey).slice(-4)
    .map(({ id, tool, status, resultRef, observed, deliveryState, at, queueRequest }) =>
      ({ id, tool, status, resultRef, observed, deliveryState, at, ...(queueRequest && { queueRequest }) })) : [];
  const result = { generatedAt: nowIso(), notes,
    previousGoal: state.goal && Date.now() - Date.parse(state.goal.at) < 86400000 ? state.goal : null,
    receipts, sources: { personal_memory: memoryConsulted ? "available" : "not_consulted", calendar: "not_consulted", ledger: "not_consulted" } };
  if (includeTasks) {
    try {
      const data = await readTasks();
      if (!Array.isArray(data.tasks)) throw new Error("Invalid task response");
      result.tasks = data.tasks.slice(0, 12).map(({ id, title, status, dueAt, dueLocal, relevantUntilLocal,
        priority, lane, dueToday, overdue, recheck, expired, currentness, evidenceSignals, dossierReview, dossierHistory }) =>
        ({ id, title, status, dueAt, dueLocal, relevantUntilLocal, priority, lane, dueToday, overdue, recheck, expired,
          ...(currentness && { currentness }), ...(evidenceSignals && { evidenceSignals }),
          ...(dossierReview && { dossierReview: { id: dossierReview.id, state: dossierReview.state,
            action: dossierReview.action, observedAt: dossierReview.observedAt, fullReadTool: 'personal_task_dossier' } }),
          ...(dossierHistory && { dossierHistory: { id: dossierHistory.id, decision: dossierHistory.decision,
            observedAt: dossierHistory.observedAt, fullReadTool: 'personal_task_dossier' } }) }));
      result.sources.personal_tasks = "available";
      result.taskCoverage = { returned: result.tasks.length,
        total: Number.isInteger(data.totalCount) ? data.totalCount : null,
        hasMore: data.hasMore === true || data.tasks.length > result.tasks.length,
        dueTodayCount: data.dueTodayCount, overdueCount: data.overdueCount,
        todayLocal: data.todayLocal, fullReadTool: 'list_personal_tasks' };
    } catch { result.sources.personal_tasks = "unavailable"; }
  }
  return result;
}

export async function recordTool(workspace, event, context, { config, pluginConfig } = {}) {
  const tool = String(event.toolName || "");
  if (!tool || ['tool_call', 'tool_search'].includes(tool)) return;
  const data = decodeResult(event.result);
  const healthTool = ['agentx__check_health', 'check_health'].includes(tool);
  const healthResult = healthTool && typeof data?.ok === 'boolean'
    && typeof data?.core?.mongodb === 'string' && typeof data?.core?.ollama === 'string'
    && typeof data?.rag?.ok === 'boolean';
  const failed = Boolean(event.error || event.result?.isError || data?.error || (data?.ok === false && !healthResult));
  const task = data?.task || data;
  const soundTool = ['agentx__get_sound', 'get_sound'].includes(tool);
  const soundId = !failed && soundTool && data?.status === 'available'
    && /^[a-z][a-z0-9-]{0,63}$/.test(data?.sound?.id || '') ? data.sound.id : null;
  // A published family plant Core picked (#1707); Core shows its card only from this receipt.
  const plantTool = ['agentx__get_plant', 'get_plant'].includes(tool);
  const plantId = !failed && plantTool && data?.status === 'available'
    && /^[a-f0-9]{24}$/.test(data?.plant?.id || '') ? data.plant.id : null;
  const localImage = ['local_image', 'imagex'].includes(tool) && data?.ok === true && data?.operation?.id;
  const imageOperation = !failed && localImage && event.params?.action === 'create'
    && data.acceptedAction?.operationId === data.operation.id
    && /^[a-f0-9-]{36}$/.test(data.operation.id) && /^[a-f0-9]{64}$/.test(data.acceptedAction.actionKey || '')
    ? { id: data.operation.id, actionKey: data.acceptedAction.actionKey } : null;
  const queueRequest = tool === 'work_queue' && data?.authority === 'core.heavy-work-queue'
    && /^[a-f0-9-]{36}$/.test(data.id || '')
    && ['requested', 'reserved', 'dispatching', 'running', 'uncertain', 'completed', 'failed', 'cancelled'].includes(data.state)
    ? { id: data.id, state: data.state } : null;
  const queueRead = tool === 'work_queue' && ((data?.authority === 'core.heavy-work-queue'
    && Array.isArray(data.jobs) && Number.isInteger(data.count) && data.count >= data.jobs.length)
    || (data?.authority === 'core.alerts' && ((Array.isArray(data.notifications) && Number.isInteger(data.count))
      || (data.acknowledged === true && /^[a-f0-9]{24}$/.test(data.id || '')))));
  const acceptedWork = tool === 'conversation_work' && data?.authority === 'core.conversation-works'
    && data.accepted === true && /^[a-f0-9]{64}$/.test(data.id || '') && ['pending', 'completed', 'failed', 'cancelled'].includes(data.execution);
  const workRead = tool === 'conversation_work' && data?.authority === 'core.conversation-works'
    && data.receipt?.tool === 'tasks.personal.list' && data.receipt.status === 'verified'
    && data.receipt.runId === (context.runId || event.runId) && /^[a-f0-9]{64}$/.test(data.receipt.id || '');
  const guardianReceipt = data?.receipt, guardianResult = data?.result;
  const guardianIdentity = /^[a-z][a-z0-9_-]{0,63}$/.test(context.agentId || '')
    && !['main', 'family', pluginConfig?.conversationWorkAgentId].includes(context.agentId)
    && context.agentId === pluginConfig?.conversationGuardianAgentId
    && new RegExp(`^agent:${context.agentId}:household:direct:[a-f0-9-]{36}$`).test(context.sessionKey || '')
    && /^resp_[a-f0-9-]{36}$/.test(context.runId || event.runId || '')
    && isNativeToolCallId(context.toolCallId || event.toolCallId);
  const guardianRead = !failed && guardianIdentity && tool === 'conversation_work' && data?.authority === 'core.conversation-works'
    && event.params?.operation === 'guardian_read' && data.reused !== true
    && guardianReceipt?.status === 'completed' && guardianResult?.receipt?.status === 'completed'
    && guardianResult.receipt.authority === 'core.guardian-reads'
    && guardianReceipt.agentId === context.agentId && guardianReceipt.sessionKey === context.sessionKey
    && guardianReceipt.runId === (context.runId || event.runId)
    && guardianReceipt.callId === (context.toolCallId || event.toolCallId)
    && (!event.runId || !context.runId || event.runId === context.runId)
    && (!event.toolCallId || !context.toolCallId || event.toolCallId === context.toolCallId)
    && guardianReceipt.tool === event.params?.name && guardianResult.receipt.tool === guardianReceipt.tool
    && guardianResult.message?.tool_name === guardianReceipt.tool && typeof guardianResult.message?.content === 'string'
    && guardianResult.receipt.resultSha256 === digest(guardianResult.message.content)
    && guardianReceipt.id === digest(JSON.stringify([context.agentId, context.sessionKey, guardianReceipt.runId, guardianReceipt.callId]));
  const workPublished = tool === 'conversation_work' && data?.authority === 'core.conversation-works'
    && data.published === true && /^[a-f0-9]{64}$/.test(data.id || '') && data.resultVersion === 1;
  const issRead = ['iss_passes', 'agentx__iss_passes'].includes(tool) && verifiedIssResult(data);
  const proved = issRead || acceptedWork || workRead || guardianRead || workPublished || (localImage ? data.operation.state === 'completed' && data.operation.runtimeRestored === true && Boolean(data.operation.artifact?.sha256)
    : tool === 'work_queue' ? Boolean(queueRequest || queueRead)
    : tool === "personal_memory" ? data?.ok === true
    : soundTool ? Boolean(soundId)
    : plantTool ? Boolean(plantId)
    : healthTool ? healthResult
    : /agentx__(add|update|complete)_personal_task/.test(tool) ? Boolean(task?.id && task?.status)
      : tool === "agentx__list_personal_tasks" ? Array.isArray(data?.tasks)
      : tool === "agentx__shopping_list" ? Array.isArray(data?.items) : false);
  const resultRef = localImage ? `local-image:${data.operation.id}`
    : queueRequest ? `heavy-work:${queueRequest.id}`
    : tool === "personal_memory" && data?.id ? `personal-note:${data.id}`
    : /agentx__(add|update|complete)_personal_task/.test(tool) && task?.id ? `personal-task:${task.id}` : null;
  const id = digest(`${context.runId || event.runId || ""}:${context.toolCallId || event.toolCallId || digest(JSON.stringify(event.params || {}))}:${tool}`).slice(0, 24);
  return updateState(workspace, state => ({ ...state, receipts: [...state.receipts.filter(r => r.id !== id),
    { id, tool, status: failed ? "failed" : proved ? "verified" : "unknown", resultRef,
      runId: context.runId || event.runId || null, sessionKey: context.sessionKey || null,
      observed: event.result !== undefined,
      provenance: nativeActionProvenance(context, config, pluginConfig),
      ...(soundId ? { soundId } : {}),
      ...(plantId ? { plantId } : {}),
      ...(imageOperation ? { imageOperation } : {}),
      ...(queueRequest ? { queueRequest } : {}),
      ...(workRead ? { workRead: { id: data.receipt.id, tool: data.receipt.tool } } : {}),
      ...(guardianRead ? { guardianRead: { id: guardianReceipt.id, tool: guardianReceipt.tool, status: guardianReceipt.status,
        agentId: guardianReceipt.agentId, sessionKey: guardianReceipt.sessionKey, runId: guardianReceipt.runId,
        callId: guardianReceipt.callId, at: guardianReceipt.at, resultSha256: guardianResult.receipt.resultSha256 } } : {}),
      ...(workPublished ? { workPublished: { id: data.id, resultVersion: data.resultVersion } } : {}),
      ...(acceptedWork ? { acceptedWork: { id: data.id, state: data.state } } : {}),
      deliveryState: "unknown", at: nowIso() }].slice(-40) }));
}

// Project native lifecycle evidence into the existing private receipt capsule.
// This does not execute, retry, schedule or retain another conversation.
export async function recordRun(workspace, event, context, { config, pluginConfig } = {}) {
  const runId = event.runId || context.runId;
  if (!runId) return;
  return updateState(workspace, state => ({ ...state,
    runs: [...(state.runs || []).filter(run => run.runId !== runId), {
      runId, sessionKey: context.sessionKey, status: event.success ? "completed" : "failed",
      model: context.modelId || null, provider: context.modelProviderId || null,
      provenance: nativeActionProvenance(context, config, pluginConfig),
      at: nowIso(), durationMs: event.durationMs || null
    }].slice(-40)
  }));
}

// Core owns connection state; this harness reports only its read coverage.
export function briefingFromCore(data, queue) {
  if (typeof data?.text !== "string" || !data.text) throw new Error("Personal briefing unavailable");
  const brief = { calendar: "not_consulted", ...data, deliveryState: "not_requested" };
  if (queue === undefined) return brief;

  const summary = queue?.summary;
  const counts = summary?.counts;
  const slots = summary?.reservations;
  let line = 'Travaux lourds — file de Core indisponible.';
  brief.workQueueSummary = null;
  brief.workQueueExample = null;
  if (queue?.authority === 'core.heavy-work-queue' && summary?.schema === 'agentx.heavy-work-summary/v1'
    && [counts?.automatic_queue, counts?.action_required, slots?.total, slots?.upcoming, slots?.open, slots?.expired, slots?.invalid]
      .every(value => Number.isSafeInteger(value) && value >= 0)) {
    brief.workQueueSummary = summary;
    const invalid = slots.invalid ? `, à vérifier ${slots.invalid}` : '';
    line = `Travaux lourds — ${counts.automatic_queue} en file automatique, ${counts.action_required} en attente d’action. `
      + `Réservations ${slots.total} (à venir ${slots.upcoming}, ouvertes ${slots.open}, expirées ${slots.expired}${invalid}).`;
    if (counts.automatic_queue) line += ' Départ automatique soumis à la fenêtre et à l’admission native.';
    brief.workQueueExample = morningQueueExample(queue.jobs);
  }
  // Core orders the personal lines by priority. Keep its urgent lines at the top of the six-line reminder.
  const queueLines = brief.workQueueExample ? [line, brief.workQueueExample.text] : [line];
  brief.lines = [...data.text.split('\n').slice(0, 6 - queueLines.length), ...queueLines];
  brief.text = brief.lines.join('\n');
  return brief;
}

export async function readMorningBriefing(baseUrl, { includeWorkQueue } = {}, fetchImpl = fetch) {
  const personal = await agentxRead(baseUrl, 'personal_briefing', {}, fetchImpl);
  const readQueue = createWorkQueueClient({ baseUrl, fetchImpl });
  const queue = includeWorkQueue === true ? await readQueue({ action: 'list', limit: 5 }).catch(() => null) : undefined;
  const brief = briefingFromCore(personal, queue);
  try { brief.workQueue = await readQueue({ action: 'notifications', limit: 5 }); }
  catch (error) { brief.workQueue = { available: false, warning: error.message }; }
  const finance = await createCoreFinanceBriefClient({ baseUrl, fetchImpl })().catch(() => null);
  if (finance) brief.finance = finance;
  const lifeAtlas = await lifeAtlasBrief({ baseUrl, fetchImpl }).catch(() => null);
  if (lifeAtlas) brief.lifeAtlas = lifeAtlas;
  return brief;
}
