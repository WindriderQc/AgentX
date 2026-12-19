#!/usr/bin/env node
'use strict';

// Only after gateway retirement. Keep the plan and receipts in private storage.
// node scripts/close-retired-household.cjs <ISO cutoff> [--confirm <plan SHA-256>]
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { forSurface } = require('../src/services/surfaceConversationService');
const { withOwnerWrite } = require('../src/services/conversations/writeFence');

const base = { backend: 'openclaw', status: 'active' };
const scope = ({ sessionId, packId, scopeId, modeId, turnCount, updatedAt }) =>
  ({ sessionId, packId, scopeId, modeId, turnCount, updatedAt, ...base });

function held(session, turns, works) {
  if (!(session.packId === 'personal_operator' && session.scopeId === 'personal'
    || session.packId === 'kidx_nestor' && session.scopeId === 'family' && session.modeId === 'family')) return 'other_space';
  if (session.ephemeral || session.imageInspection || session.consultation || session.openCodeRuntime || session.hermesRuntime
      || session.familyTidy || session.toolAction || session.illustrationRetention
      || session.screenCaptures?.some(row => row.status === 'awaiting_consent')
      || session.llmx?.opening && !['completed', 'failed', 'cancelled', 'skipped'].includes(session.llmx.opening.status)) return 'session_state';
  if (turns.length !== session.turnCount || turns.some(row => row.sessionId !== session.sessionId
      || row.scopeId !== session.scopeId || row.packId !== session.packId
      || !['completed', 'failed', 'cancelled', 'not_recorded'].includes(row.outcome)
      || row.sceneProposal && !row.sceneReceipt
      || row.interruptionState && row.interruptionState !== 'confirmed')) return 'turn_state';
  if (works.some(row => !['completed', 'failed', 'cancelled'].includes(row.state)
      || !['not_used', 'completed', 'failed', 'cancelled'].includes(row.guardian?.state)
      || row.nativeQuestions?.intents?.length || row.nativeQuestions?.observations?.length)) return 'work_state';
  if (works.some(row => row.result && row.result.kind !== 'no_work'
      && !['displayed', 'completed', 'interrupted'].includes(row.delivery?.state))) return 'delivery';
  return null;
}

function createOperator({ store = forSurface('household'), db = mongoose.connection, env = process.env } = {}) {
  const exists = (collection, match) => db.collection(collection).findOne(match, { projection: { _id: 1 } });
  async function inspect(row) {
    const { sessionId, conversationId } = row;
    const turns = await store.readTurns(scope(row));
    const works = await db.collection('conversation_work_states').find({ sessionId }, {
      projection: { state: 1, 'guardian.state': 1, 'result.kind': 1, 'delivery.state': 1, nativeQuestions: 1 }
    }).toArray();
    const reason = held(row, turns, works);
    if (reason) return reason;
    if (await exists('conversation_exchange_receipts', { conversationId, state: { $nin: ['completed', 'interrupted', 'erased'] } })) return 'exchange';
    if (await exists('image_operations', { 'conversation.sessionId': sessionId,
      state: { $nin: ['completed', 'failed', 'cancelled', 'archive_failed'] } })) return 'image';
    if (await exists('household_voice_memory_candidates', { sessionId, status: { $nin: ['applied', 'rejected'] } })) return 'memory';
    if (await exists('conversationattachments', { conversationId: row._id })) return 'attachment';
    return null;
  }
  return async function run(before, confirmation) {
    if (env.OPENCLAW_GATEWAY_URL || env.OPENCLAW_GATEWAY_TOKEN) throw new Error('The native gateway must be unconfigured.');
    if (!Number.isFinite(Date.parse(before)) || new Date(before).toISOString() !== before || Date.parse(before) > Date.now()) {
      throw new Error('Choose an explicit past UTC cutoff with milliseconds.');
    }
    const rows = await store.listSessions({ ...base, updatedAt: { $lt: new Date(before) } }, { sort: { sessionId: 1 }, limit: 500 });
    if (rows.length === 500) throw new Error('Narrow the cutoff to fewer than 500 sessions.');
    const plan = { before, candidates: [], held: {} };
    for (const row of rows) {
      const reason = await inspect(row);
      if (reason) plan.held[reason] = (plan.held[reason] || 0) + 1;
      else plan.candidates.push({ ...scope(row), conversationId: row.conversationId });
    }
    const sha256 = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
    if (confirmation === undefined) return { ...plan, sha256, applied: false };
    if (confirmation !== sha256) throw new Error('The retirement plan changed. Inspect the current plan before closing.');
    const closed = [];
    for (const candidate of plan.candidates) {
      const { conversationId, ...match } = candidate;
      await withOwnerWrite(conversationId, async () => {
        const row = await store.getSession({ _id: conversationId, ...match });
        if (!row || await inspect(row)) throw new Error('Session changed. Inspect the remaining plan.');
        const saved = await store.updateSession({ _id: conversationId, ...match }, { $set: { status: 'closed' } });
        if (saved?.status !== 'closed') throw new Error('Close was not confirmed. Inspect the remaining plan.');
        closed.push({ conversationId, updatedAt: saved.updatedAt });
      });
    }
    return { before, sha256, applied: true, closed, held: plan.held };
  };
}

async function main() {
  const [before, flag, hash] = process.argv.slice(2);
  if (!process.env.MONGODB_URI || !(process.argv.length === 3
    || process.argv.length === 5 && flag === '--confirm' && /^[a-f0-9]{64}$/.test(hash))) throw new Error('Expected Core environment, UTC cutoff and optional --confirm SHA-256.');
  await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
  try { process.stdout.write(JSON.stringify(await createOperator()(before, hash)) + '\n'); }
  finally { await mongoose.disconnect(); }
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { createOperator, held };
