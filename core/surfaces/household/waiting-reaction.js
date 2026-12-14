'use strict';

/**
 * Waiting reaction of a Family voice turn.
 *
 * One short fixed phrase Nestor may say between the end of the person's words
 * and the reply. It is chosen from a written catalogue by comparing the
 * embedding of what was said with example phrases, through Core's own
 * embedding route. It answers what the person said; it never reports work,
 * promises an outcome or gives Nestor feelings. Categories without reactions
 * exist to be recognised and stay silent.
 *
 * The choice never waits past its deadline and is never retried: a turn
 * without a timely, clear match simply has no reaction.
 */

const { createHash } = require('node:crypto');
const defaultCatalog = require('./waiting-reactions.json');
const { cosine, embedThroughCore, embeddingModel } = require('../../src/services/memoryNoteIndex');

const ENV = 'HOUSEHOLD_FAMILY_WAITING_REACTIONS';
const MODES = Object.freeze(['off', 'observe', 'on']);
const DEADLINE_MS = 300;
const BUILD_EMBED_TIMEOUT_MS = 20000;
const BUILD_RETRY_MS = 60000;
const MIN_WORDS = 3;
const QUIET_MS = 30000;
const MAX_SESSIONS = 500;
const MAX_TEXT = 400;

// Off unless the instance asks for it. `observe` classifies and records the
// result on the turn without saying anything.
function mode(env = process.env) {
  const value = String(env?.[ENV] || '').trim().toLowerCase();
  return MODES.includes(value) ? value : 'off';
}

const words = text => String(text || '').trim().split(/\s+/u).filter(Boolean).length;
const round = value => Math.round(value * 1000) / 1000;

function embedForReaction(text, options = {}) {
  return embedThroughCore(text, { ...options, serviceCaller: 'household-waiting-reaction' });
}

// The model is told what was already said, at the end of the turn's context.
// Kept short: this block leaves the message once the turn is history, and a
// long changing tail costs the model its prompt cache on the next turn.
function contextNote(text, language) {
  return language === 'en'
    ? `\n\nHousehold already said aloud for you: "${text}" Do not repeat it; answer directly.`
    : `\n\nHousehold a déjà dit à voix haute pour toi : « ${text} » Ne le répète pas ; réponds directement.`;
}

function createWaitingReactions({
  catalog = defaultCatalog, embed = embedForReaction, model = embeddingModel, now = Date.now,
  deadlineMs = DEADLINE_MS, minWords = MIN_WORDS, quietMs = QUIET_MS, retryMs = BUILD_RETRY_MS, autoRetries = 10, logger = null
} = {}) {
  const categories = catalog.categories.map(category => ({
    id: category.id, examples: category.examples.slice(), reactions: category.reactions || null
  }));
  const thresholds = { score: Number(catalog.thresholds?.score) || 0, margin: Number(catalog.thresholds?.margin) || 0 };
  const fingerprint = createHash('sha256').update(JSON.stringify(categories.map(c => [c.id, c.examples]))).digest('hex').slice(0, 16);
  let index = null, building = null, failedAt = null, retries = 0, retryTimer = null;
  const sessions = new Map(); // sessionId -> { at, turns: { [category]: count }, last }

  // Vectors of one model and one catalogue only; a changed pin rebuilds them.
  function prepare() {
    const wanted = model();
    if (index?.model === wanted) return Promise.resolve(true);
    if (building?.model === wanted) return building.promise;
    if (failedAt !== null && now() - failedAt < retryMs) return Promise.resolve(false);
    const job = { model: wanted };
    job.promise = (async () => {
      const rows = [];
      for (const category of categories) {
        for (const example of category.examples) {
          rows.push({ category: category.id, vector: await embed(example, { model: wanted, timeoutMs: BUILD_EMBED_TIMEOUT_MS }) });
        }
      }
      index = { model: wanted, rows };
      failedAt = null; retries = 0;
      return true;
    })().catch(error => {
      failedAt = now();
      logger?.warn?.('Waiting reactions: example vectors unavailable', { error: error.message });
      // Core asks for the vectors while it starts, before its own embeddings route
      // answers. Ask again by itself a few times, so the first turn finds them.
      if (retries < autoRetries && !retryTimer) {
        retries += 1;
        retryTimer = setTimeout(() => { retryTimer = null; void prepare(); }, retryMs);
        retryTimer.unref?.();
      }
      return false;
    }).finally(() => { if (building === job) building = null; });
    building = job;
    return job.promise;
  }

  function remember(sessionId) {
    if (!sessions.has(sessionId) && sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
    const state = sessions.get(sessionId) || { at: null, turns: {}, last: '' };
    sessions.set(sessionId, state);
    return state;
  }

  function rank(vector) {
    const best = new Map();
    for (const row of index.rows) {
      const score = cosine(vector, row.vector);
      if (!best.has(row.category) || score > best.get(row.category)) best.set(row.category, score);
    }
    return [...best].map(([category, score]) => ({ category, score })).sort((a, b) => b.score - a.score);
  }

  /**
   * Result: { status, category?, score?, margin?, reaction?, ms, catalog, model }.
   * `status` is `chosen` only when a reaction should be said; every other value
   * names why the turn stays silent.
   */
  async function classify({ text, language = 'fr', sessionId = '' } = {}) {
    const startedAt = now();
    const done = fields => ({ ...fields, ms: Math.max(0, now() - startedAt), catalog: fingerprint, model: index?.model || model() });
    const said = String(text || '').trim().slice(0, MAX_TEXT);
    if (words(said) < minWords) return done({ status: 'too_short' });
    if (index?.model !== model()) { void prepare(); return done({ status: 'index_not_ready' }); }
    let timer;
    const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), deadlineMs); timer.unref?.(); });
    let vector;
    try {
      vector = await Promise.race([embed(said, { model: index.model, timeoutMs: deadlineMs }), late]);
    } catch (error) {
      return done({ status: 'embedding_unavailable' });
    } finally {
      clearTimeout(timer);
    }
    if (!vector) return done({ status: 'deadline' });
    const ranked = rank(vector);
    if (!ranked.length) return done({ status: 'no_match' });
    const [first, second] = ranked;
    const measured = { category: first.category, score: round(first.score), margin: round(first.score - (second ? second.score : 0)) };
    if (first.score < thresholds.score || measured.margin < thresholds.margin) return done({ status: 'no_match', ...measured });
    const category = categories.find(item => item.id === first.category);
    const phrases = category.reactions?.[language === 'en' ? 'en' : 'fr'];
    if (!phrases?.length) return done({ status: 'silent_category', ...measured });
    const state = sessions.get(sessionId) || { at: null, turns: {}, last: '' };
    if (state.at !== null && now() - state.at < quietMs) return done({ status: 'quiet_period', ...measured });
    // Walk the list in order per session, so the same phrase never comes twice in a row.
    let turn = state.turns[category.id] || 0;
    if (phrases.length > 1 && phrases[turn % phrases.length] === state.last) turn += 1;
    return done({ status: 'chosen', ...measured, reaction: phrases[turn % phrases.length], turn });
  }

  // Only a reaction the turn keeps counts for the rotation and the quiet period.
  function commit(sessionId, result) {
    if (result?.status !== 'chosen') return;
    const state = remember(sessionId);
    state.turns[result.category] = result.turn + 1; state.last = result.reaction; state.at = now();
  }

  // What the turn keeps: the decision and its numbers, never the words heard.
  function record(result, { mode: turnMode, said }) {
    if (!result) return null;
    return {
      mode: turnMode, status: result.status, ms: result.ms, catalog: result.catalog, model: result.model,
      ...(result.category ? { category: result.category, score: result.score, margin: result.margin } : {}),
      ...(result.reaction ? { reaction: result.reaction, sent: said === true } : {})
    };
  }

  return { prepare, classify, commit, record, thresholds, fingerprint };
}

module.exports = { createWaitingReactions, contextNote, mode, ENV, MODES, DEADLINE_MS };
