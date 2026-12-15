/* Session-local turn receipts. The route and observations belong to a completed
   attempt. Changing a control only affects the next attempt. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    const mount = () => api.mount(root.document);
    if (root.document.readyState === 'loading') root.document.addEventListener('DOMContentLoaded', mount, { once: true });
    else mount();
  }
})(typeof window === 'undefined' ? globalThis : window, function () {
  'use strict';
  const LIMIT = 32;
  const observations = [
    ['firstSignalMs', 'End of speech → first estimated reply sound', 'voice'],
    ['firstTextMs', 'Request → first visible text'],
    ['firstVoiceTextMs', 'Voice request → first reply text delta', 'voice'],
    ['firstNativeMs', 'Model dispatch → first output'],
    ['promptEvalMs', 'Model reads input'],
    ['sttMs', 'Transcription time reported by service', 'voice'],
    ['silenceMs', 'Wait for silence', 'voice'],
    ['sentenceMs', 'First text → first speakable phrase', 'voice'],
    ['ttsMs', 'Synthesis request → audio headers', 'voice'],
    ['totalMs', 'Request → reply complete'],
    ['tokensIn', 'Input tokens', 'count'],
    ['tokensOut', 'Output tokens', 'count'],
    ['tokensPerSecond', 'Output tokens / second', 'rate']
  ];
  const settings = {
    requestedTarget: 'Requested target', requestedModel: 'Requested model', persona: 'Persona', routingMode: 'Routing mode', useRag: 'RAG', webSearch: 'Web search',
    ragTopK: 'RAG result limit', ragExpand: 'RAG query expansion', ragHybrid: 'Hybrid retrieval',
    ragRerank: 'RAG reranking', ragCompress: 'RAG compression', streaming: 'Streaming', thinkingMode: 'Thinking', systemChars: 'System instruction characters',
    historyMessages: 'History messages', sampling_preset: 'Sampling preset', min_p: 'Min P', temperature: 'Temperature', top_p: 'Top P', top_k: 'Top K',
    num_ctx: 'Context window', num_predict: 'Output token limit', seed: 'Seed', stop: 'Stop sequences',
    repeat_penalty: 'Repeat penalty', presence_penalty: 'Presence penalty',
    frequency_penalty: 'Frequency penalty', keep_alive: 'Keep alive',
    voiceProfile: 'Voice profile', engine: 'Conversation engine', voiceLanguage: 'Voice language', voiceChoice: 'Selected voice', interruption: 'Allow interruption',
    threshold: 'Microphone threshold', minimumVoiceMs: 'Minimum speech (ms)',
    endSilenceMs: 'End of speech silence (ms)', interruptionSilenceMs: 'Interruption silence (ms)'
  };
  const finite = val => typeof val === 'number' && Number.isFinite(val) && val >= 0;
  const missing = '—';
  const duration = ms => ms < 1000 ? Math.round(ms) + ' ms' : (Math.round(ms / 10) / 100).toFixed(2) + ' s';

  function mergeReceipt(records, receipt) {
    if (typeof receipt?.turnId !== 'string' || !receipt.turnId) return records;
    const previous = records.find(row => row.turnId === receipt.turnId);
    const next = {
      ...previous, ...receipt,
      metrics: { ...previous?.metrics, ...receipt.metrics }, settings: { ...previous?.settings, ...receipt.settings },
      sequence: previous?.sequence ?? (records.at(-1)?.sequence || 0) + 1
    };
    if (previous) return records.map(row => row === previous ? next : row);
    return [...records, next].slice(-LIMIT);
  }
  function optionLabel(row) {
    const channel = row.channel === 'voice' ? 'Voice' : row.channel === 'text' ? 'Text' : 'Turn';
    return [String(row.sequence) + ' · ' + channel, row.settings?.voiceProfile, row.model, row.status === 'failed' || row.status === 'interrupted' ? row.status : null].filter(Boolean).join(' · ');
  }
  function valueText(value) {
    if (typeof value === 'boolean') return value ? 'On' : 'Off';
    if (Array.isArray(value)) return value.length ? value.map(valueText).join(', ') : 'None';
    if (value === null || value === undefined || value === '' || typeof value === 'object') return missing;
    return String(value);
  }
  function comparisonRows(base, next) {
    const rows = [];
    const detail = (title, a, b) => ({ title, a: valueText(a), b: valueText(b), difference: missing });
    // An explicitly unknown observation differs from an empty comparison slot.
    const served = (row, key) => row?.[key] === null ? 'Inconnu' : row?.[key];
    rows.push(detail('Served model', served(base, 'model'), served(next, 'model')), detail('Served host', served(base, 'host'), served(next, 'host')),
      detail('Turn outcome', base?.status, next?.status));
    const kinds = { conversation_reply: 'Conversation reply', work_acknowledgment: 'Work acknowledgment', guardian_relay: 'Relay reply', automatic_service_notice: 'Automatic service notice' };
    if (base?.responseKind || next?.responseKind) rows.push(detail('Response type', kinds[base?.responseKind], kinds[next?.responseKind]));
    const optional = {
      playbackOutcome: 'Playback outcome', sttModel: 'Observed transcription model', ttsProvider: 'Observed speech provider', ttsVoice: 'Observed synthesis voice', recognitionMode: 'Observed recognition mode', effectiveContext: 'Effective context window',
      effectiveThinking: 'Thinking sent to the model', thinkingSource: 'Thinking policy source',
      cache: 'Prompt cache', toolsOfferedCount: 'Tools offered (count)', toolReceiptsCount: 'Tool receipts (count)', ragUsed: 'RAG used', toolsUsed: 'Tools used', toolsStatus: 'Tool evidence'
    };
    for (const [key, label] of Object.entries(optional)) {
      if ([base, next].some(row => row?.[key] != null)) rows.push(detail(label, base?.[key], next?.[key]));
    }
    for (const [key, title, kind] of observations) {
      if (kind === 'voice' && base?.channel !== 'voice' && next?.channel !== 'voice') continue;
      const read = row => kind === 'voice' && row?.channel !== 'voice' ? null : row?.metrics?.[key];
      const left = read(base), right = read(next);
      const fmt = kind === 'rate' ? n => n.toFixed(1) : kind === 'count' ? n => n.toLocaleString() : duration;
      const diff = finite(left) && finite(right) ? right - left : null;
      rows.push({ title, a: finite(left) ? fmt(left) : missing, b: finite(right) ? fmt(right) : missing,
        difference: diff === null ? missing : (diff < 0 ? '−' : diff > 0 ? '+' : '') + fmt(Math.abs(diff)) });
    }
    function requested(row, key) {
      if (key.startsWith('rag') && !row?.settings?.useRag) return null;
      return row?.settings?.[key];
    }
    const keys = Object.keys(settings).filter(key => requested(base, key) != null || requested(next, key) != null);
    if (keys.length) rows.push({ section: 'Requested settings' });
    for (const key of keys) rows.push(detail(settings[key], requested(base, key), requested(next, key)));
    return rows;
  }
  function mount(doc) {
    const dialog = doc.getElementById('benchComparison'), open = doc.getElementById('benchCompare');
    if (!dialog || !open) return;
    const base = doc.getElementById('benchBaseline'), candidate = doc.getElementById('benchCandidate');
    const output = doc.getElementById('benchComparisonMetrics'), latest = doc.getElementById('benchLatestTiming');
    let records = [], userPicked = false;
    function renderTable() {
      const left = records.find(row => row.turnId === base.value);
      const right = records.find(row => row.turnId === candidate.value);
      const tr = (row) => {
        const line = doc.createElement('tr'), heading = doc.createElement('th');
        heading.scope = 'row';
        heading.textContent = row.section || row.title;
        line.append(heading);
        if (row.section) {
          heading.colSpan = 4;
          line.className = 'bench-comparison__section';
        } else {
          for (const value of [row.a, row.b, row.difference]) {
            const cell = doc.createElement('td');
            cell.textContent = value;
            line.append(cell);
          }
        }
        return line;
      };
      output.replaceChildren(...comparisonRows(left, right).map(tr));
    }
    function render() {
      doc.getElementById('benchComparisonEmpty').hidden = Boolean(records.length);
      doc.getElementById('benchComparisonBody').hidden = !records.length;
      const oldBase = base.value, oldCandidate = candidate.value;
      const has = id => records.some(row => row.turnId === id);
      function options(select, empty) {
        const make = (value, label) => { const item = doc.createElement('option'); item.value = value; item.textContent = label; return item; };
        const nodes = records.map(row => make(row.turnId, optionLabel(row)));
        if (empty) nodes.unshift(make('', 'Choose a turn'));
        select.replaceChildren(...nodes);
      }
      options(base, false);
      options(candidate, true);
      const single = records.length < 2, last = records.at(-1);
      base.value = userPicked && has(oldBase) ? oldBase : (records.at(single ? -1 : -2)?.turnId || '');
      candidate.value = userPicked && has(oldCandidate) ? oldCandidate : (single ? '' : last.turnId);
      candidate.disabled = single;
      if (last) {
        const voice = last.channel === 'voice', ms = last.metrics[voice ? 'firstSignalMs' : 'firstTextMs'];
        latest.textContent = finite(ms) ? (voice ? 'Est. first sound ' : 'First text ') + duration(ms) : '';
      }
      renderTable();
    }
    doc.addEventListener('agentx:playground-receipt', event => {
      const updated = mergeReceipt(records, event.detail);
      if (updated !== records) { records = updated; render(); }
    });
    for (const select of [base, candidate]) select.addEventListener('change', () => { userPicked = true; renderTable(); });
    open.addEventListener('click', () => { render(); if (!dialog.open) dialog.showModal(); });
  }
  return { mergeReceipt, comparisonRows, mount };
});
