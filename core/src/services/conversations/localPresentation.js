'use strict';

const { createHash } = require('node:crypto');
const { valid } = require('../../../public/js/conversation-written');

// A separate, model-free mode for explicit-input turns. Never retain user text,
// card contents, page URLs or a history. Decisions only group existing blocks.
function localPresentation({ now, prior, paused, vertical, cadence = 'turns', schedule = setImmediate }) {
  const clock = prior?.clock || { count: 0, last: now(), shape: '' };
  let stopped = false, committed = false, pending = false, layout = null;
  let selected = null, sequence = 0;
  // Only an opaque browser reference plus a match to a committed source can
  // identify a numbered item. Never trust text or a count supplied by the DOM.
  let source = prior?.source || null;
  const fingerprint = value => createHash('sha256').update(value).digest('hex');
  function reference(id, revision, ordinal) {
    if (!selected || selected.id !== id || selected.revision !== revision
      || !Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > selected.items) return null;
    return { traceId: selected.traceId, blockId: selected.blockId, revision, ordinal,
      authority: 'written_reference_only' };
  }
  function observe(n, screen) {
    if (stopped || !Number.isSafeInteger(n) || n <= sequence) return false;
    sequence = n;
    const match = source?.cards.find(card => card.kind === screen?.kind && typeof screen.text === 'string'
      && !screen.truncated && card.hash === fingerprint(screen.text.replace(/[\u0000-\u001f\u007f]/g, ' ')));
    selected = match && source.cards.filter(c => c.hash === match.hash).length === 1 && screen?.status === 'visible' && !screen.partial && screen.id && screen.revision
      && ['text', 'list', 'table'].includes(screen.kind)
      ? { id: screen.id, revision: screen.revision, kind: screen.kind, sequence, traceId: source.traceId,
        blockId: match.blockId, items: match.items } : null;
    return true;
  }
  function commit(turn) {
    if (committed || stopped || paused) return;
    committed = true;
    const { written, traceId, display = [] } = turn || {};
    if (turn?.outcome !== 'completed' || turn.interrupted || !traceId || !valid(written)
      || written.gap || written.status !== 'complete' || written.sourceTurnId !== traceId
      || !Number.isSafeInteger(written.revision) || written.revision < 1
      || !Array.isArray(display) || !display.length || display.length > 6
      || display.some(b => !b?.id || b.partial || typeof b.body !== 'string' || b.body.length > 8000 || !['list', 'table', 'text'].includes(b.kind))) return;
    const kinds = new Map(display.map(b => [b.id, b.kind]));
    const ids = written.segments.filter(s => s.kind === 'display').map(s => s.blockId);
    if (ids.length !== display.length || new Set(ids).size !== ids.length || ids.some(id => !kinds.has(id))) return;
    const cards = display.map(({ id, body, kind }) => {
      const rows = body.trim().split(/\r?\n/);
      const flat = kind === 'list' && rows.every(row => /^[-*•] [^\s]/u.test(row));
      return { kind, blockId: id, items: flat ? rows.length : 0,
        hash: fingerprint(body.replace(/[\u0000-\u001f\u007f]/g, ' ')) };
    });
    const changed = JSON.stringify(source?.cards) !== JSON.stringify(cards);
    source = { traceId, revision: written.revision, cards };
    selected = null;
    const shape = ids.map(id => kinds.get(id)).join(',');
    const important = shape !== clock.shape || vertical;
    const due = cadence === 'time' ? now() - clock.last >= 30000 : clock.count + 1 >= 3;
    if (changed) clock.count++;
    clock.shape = shape;
    if (ids.length < 2) return;
    const suggestion = { traceId, revision: written.revision, ids, mode: vertical ? 'stack' : 'overview' };
    if (!important && (!changed || !due)) { layout = { ...suggestion, reason: 'refresh' }; return; }
    pending = true;
    schedule(() => {
      if (stopped || paused) return;
      pending = false;
      clock.count = 0; clock.last = now();
      layout = { ...suggestion, reason: important ? 'structure' : cadence };
    });
  }
  return {
    clock, observe, commit, reference, get source() { return source; },
    pause() { paused = true; pending = false; layout = null; },
    stop() { stopped = true; selected = layout = null; },
    read() {
      return { localOnly: true, state: paused ? 'paused' : pending ? 'pending' : layout ? 'ready' : 'idle',
        layout, selected, coverage: 'native_layout_only' };
    }
  };
}

module.exports = { localPresentation };
