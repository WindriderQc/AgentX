'use strict';

// The next Family voice turn, prepared while this one is spoken.
//
// A turn's final message carries the context selected for it; the history
// keeps only the request. The next prompt therefore changes where this turn's
// final message began. A model that resumes its prompt cache only near the end
// of the previous prompt then reads everything again: seconds of silence
// before the first word of every follow-up. As soon as a reply is written,
// Core sends the model the beginning the next turn will have (the same system
// message, tools and reference, the history, then this request and its reply)
// and asks for one token. The next turn only appends to that cached prompt.
//
// The preparation is not a turn: nothing is recorded, spoken or shown, its
// token is discarded and no tool can run. It goes to the host, model and
// context size that answered the turn, and only while that host is idle, so it
// never loads a model or waits in front of someone else. One that fails or is
// refused costs only the old delay. A Household reply that arrives while one
// runs lets it finish, because the rest of that read is shorter than reading
// the whole prompt again and a Family turn is refused on a busy host; one
// still running LIMITS.waitMs after it began is cancelled.
//
// Off unless the instance sets HOUSEHOLD_FAMILY_PROMPT_PRIME=true.

const LIMITS = Object.freeze({ waitMs: 5000, releaseMs: 1000, deadlineMs: 20000, conversations: 8 });
const running = new Map(); // sessionId -> { done: a promise that never rejects, controller, startedAt }
// A request that ignores its cancellation is forgotten, so it cannot hold later replies.
const forget = (sessionId, entry) => { if (running.get(sessionId) === entry) running.delete(sessionId); };
const after = (ms, value) => { let timer; return { promise: new Promise(resolve => { timer = setTimeout(resolve, ms, value); }), clear: () => clearTimeout(timer) }; };

function applies(request = {}, env = {}) {
  const { session = {} } = request;
  return String(env.HOUSEHOLD_FAMILY_PROMPT_PRIME || '').trim().toLowerCase() === 'true'
    && request.backend === 'agentx' && request.channel === 'voice'
    && session.packId === 'kidx_nestor' && session.scopeId === 'family'
    && !session.ephemeral && !session.llmx && !request.openTarget && !request.relayOccupation && !request.attachments?.length;
}

/** Settles when no preparation holds the model; one that began more than `waitMs` ago is cancelled. */
async function settled({ waitMs = LIMITS.waitMs, releaseMs = LIMITS.releaseMs } = {}) {
  await Promise.all([...running].map(async ([sessionId, entry]) => {
    const late = after(Math.max(0, entry.startedAt + waitMs - Date.now()), 'late');
    const outcome = await Promise.race([entry.done, late.promise]);
    late.clear();
    if (outcome !== 'late') return;
    entry.controller.abort(new Error('A Household reply needs the model.'));
    const release = after(releaseMs);
    await Promise.race([entry.done, release.promise]);
    release.clear();
    forget(sessionId, entry);
  }));
}

/**
 * `base` is the first request of the reply ({ body, localToolOffer }), `metadata`
 * what Core reported for it, `prefix` its messages before the final one and
 * `history` where the dialogue sits in them ({ start, count }).
 */
function start({ sessionId, inference, consumerContract, base, metadata = {}, prefix, history, text, reply, deadlineMs = LIMITS.deadlineMs }) {
  const continuity = metadata.conversationContinuity?.state;
  // The relay-aware path named its target: the preparation names the same one.
  const target = continuity === 'primary' ? { model: metadata.model, hostUrl: metadata.hostUrl, numCtx: metadata.options?.num_ctx } : null;
  if (!sessionId || running.has(sessionId) || running.size >= LIMITS.conversations || !base?.body || !Array.isArray(prefix)
      || (continuity && continuity !== 'primary') || (target && !(target.model && target.hostUrl && target.numCtx > 0))
      || !String(text || '').trim() || !String(reply || '').trim()) return false;
  const controller = new AbortController(), entry = { controller, startedAt: Date.now() };
  const timer = setTimeout(() => { controller.abort(new Error('The next-turn preparation timed out.')); forget(sessionId, entry); }, deadlineMs);
  timer.unref?.();
  const body = { ...base.body,
    ...(target && { model: target.model, exclusiveHost: false, options: { ...base.body.options, num_ctx: target.numCtx } }),
    messages: [...prefix, { role: 'user', content: text }, { role: 'assistant', content: reply }, { role: 'user', content: '.' }],
    stream: false, max_tokens: 1, callerDetail: `agentx-household/prompt-prime/${base.body.callerDetail?.split('/')[1] || 'family'}` };
  const options = { signal: controller.signal, consumerContract, retry: { enabled: false }, requireIdleHost: true,
    ...(target && { hostUrl: target.hostUrl, ...(metadata.topology && { topology: metadata.topology }) }),
    ...(base.localToolOffer && { localToolOffer: { ...base.localToolOffer, granted: false } }),
    ...(history && { dialogueHistory: { start: history.start, count: history.count + 2,
      ...(metadata.topology?.laneContext && { laneContext: metadata.topology.laneContext }) } }) };
  entry.done = Promise.resolve().then(() => inference.execute(body, options)).catch(() => null)
    .finally(() => { clearTimeout(timer); forget(sessionId, entry); });
  running.set(sessionId, entry);
  return true;
}

module.exports = { applies, settled, start, LIMITS };
