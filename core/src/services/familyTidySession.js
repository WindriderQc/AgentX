'use strict';
const { availableChore } = require('../domains/household/family');

// The Famille conversation owns this activity. Chores, their occurrence and
// their approved pictures are always reread from their respective owners.
function createFamilyTidySession({ conversations, familyTasks, frame, now = Date.now }) {
  function clock(state) {
    return { endsAt: state.endsAt, remainingSeconds: Math.max(0, Math.ceil((state.endsAt - now()) / 1000)) };
  }

  async function readChore(profileId, ref) {
    try { return await familyTasks.readChore({ profileId, ref }); }
    catch (error) { if (error.status === 404) return null; throw error; }
  }

  async function describe(state, selected, query, signal) {
    const task = await readChore(selected.profileId, selected.ref);
    let outcome = 'active', photo = null;
    if (!task || task.status === 'cancelled') outcome = 'task_unavailable';
    else if (task.completionCount !== selected.completionCount || task.dueDay !== selected.dueDay) outcome = 'occurrence_changed';
    else if (!availableChore(task)) outcome = task.status === 'review' ? 'waiting_for_parent' : 'task_unavailable';
    if (outcome === 'active' && task.referencePhotoId) {
      try { photo = await frame.reference(task.referencePhotoId); }
      catch { /* The spoken instructions remain available when the picture is not. */ }
      // A check-in, edit or reassignment can arrive during the photo lookup.
      const latest = await readChore(selected.profileId, selected.ref);
      if (!latest || latest.revision !== task.revision) outcome = 'task_changed';
    }
    const current = await conversations.getSession(query);
    signal?.throwIfAborted();
    if (current?.status !== 'active' || current.familyTidy?.revision !== state.revision) return { outcome: 'session_changed' };
    const time = clock(state);
    if (!time.remainingSeconds) return { outcome: 'expired', ...time };
    if (outcome !== 'active') return { outcome, ...time };
    return { outcome, ...time, task: { ref: task.id, profileId: task.profileId, title: task.title,
      instruction: task.note, revision: task.revision }, photo,
      photoStatus: photo ? 'available' : task.referencePhotoId ? 'unavailable' : 'unassigned' };
  }

  async function perform(args, { session, turnId, signal }) {
    if (!session?.sessionId || session.packId !== 'kidx_nestor' || session.scopeId !== 'family'
      || session.modeId !== 'family' || session.ephemeral || !turnId) return { outcome: 'unavailable' };
    if (!['start', 'focus', 'resume', 'end'].includes(args?.action)
      || (args.action === 'start' && (!Number.isInteger(args.minutes) || args.minutes < 1 || args.minutes > 180))
      || (['start', 'focus'].includes(args.action) && (!args.profileId || !args.ref))) return { outcome: 'invalid' };
    const query = { sessionId: session.sessionId, scopeId: 'family', packId: 'kidx_nestor', modeId: 'family', status: 'active' };
    const saved = await conversations.getSession(query);
    if (!saved || saved.status !== 'active' || saved.ephemeral) return { outcome: 'unavailable' };
    const state = saved.familyTidy;
    const active = state && !state.ended && state.endsAt > now();
    if (args.action === 'resume') {
      if (!active) return state && !state.ended ? { outcome: 'expired', ...clock(state) } : { outcome: 'no_session' };
      const focus = args.profileId ? state.participants.find(row => row.profileId === args.profileId)
        : state.participants.length === 1 ? state.participants[0] : null;
      if (!focus) return { outcome: 'choose_participant', profileIds: state.participants.map(row => row.profileId), ...clock(state) };
      return describe(state, focus, query, signal);
    }
    // A turn can change this activity once. Bind changes to the version the
    // turn started with, including when a slow inference returns out of order.
    if (state?.requests?.includes(turnId)) return { outcome: 'already_applied' };
    if (state?.revision !== session.familyTidy?.revision) return { outcome: 'session_changed' };
    if (args.action === 'start' && active) return { outcome: 'already_running', ...clock(state) };
    if (args.action !== 'start' && !active) return { outcome: 'no_session' };

    const revision = (state?.revision || 0) + 1;
    const requests = [...(state?.requests || []), turnId].slice(-256);
    let next, focus;
    if (args.action === 'end') {
      next = { ...state, revision, requests, ended: true, participants: [] };
    } else {
      const task = await readChore(args.profileId, args.ref);
      if (!availableChore(task)) return { outcome: 'task_unavailable' };
      focus = { ref: task.id, profileId: task.profileId, dueDay: task.dueDay, completionCount: task.completionCount };
      const participants = args.action === 'start' ? [] : state.participants.filter(row => row.profileId !== focus.profileId);
      next = { revision, requests, participants: [...participants, focus],
        endsAt: args.action === 'start' ? now() + args.minutes * 60_000 : state.endsAt };
    }
    signal?.throwIfAborted();
    const condition = { ...query, 'familyTidy.revision': state?.revision ?? null };
    if (args.action !== 'start') condition['familyTidy.endsAt'] = { $gt: now() };
    const updated = await conversations.updateSession(condition, { $set: { familyTidy: next } });
    if (!updated) return { outcome: 'session_changed' };
    if (next.ended) return { outcome: 'ended' };
    return describe(next, focus, query, signal);
  }

  return { perform };
}

module.exports = { createFamilyTidySession };
