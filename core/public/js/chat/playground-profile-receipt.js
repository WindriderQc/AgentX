/* Only a profile test explicitly opened by the Playground shares timings with its launching tab. */
(function (root, factory) {
  const api = factory(() => typeof module === 'object' && module.exports ? require('../voice/voice-timeline') : root.AgentXVoiceTimeline);
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.AgentXPlaygroundProfileChannel = api;
    root.AgentXPlaygroundProfileReceipt = api.connect(root);
  }
})(typeof window === 'undefined' ? globalThis : window, function (timeline) {
  'use strict';
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  const scopes = { '/panel': 'family', '/dad': 'personal', '/lecture': 'reading' };
  const kinds = ['conversation_reply','work_acknowledgment','guardian_relay','automatic_service_notice'];
  const outcomes = ['completed', 'user_paused', 'interrupted', 'playback_error', 'failed'];
  const fields = ['firstSignalMs', 'firstVoiceTextMs', 'sttMs', 'silenceMs', 'sentenceMs', 'ttsMs'];
  const contract = 'agentx.playground.voice-test/v1';
  function clean(row) {
    if (!row || row.contract !== contract || !uuid.test(row.id) || !Object.values(scopes).includes(row.scope)
      || !Number.isSafeInteger(row.revision) || row.revision < 1 || row.revision > 1000) return null;
    const receipt = { turnId: row.id, channel: 'voice', settings: { voiceProfile: { family: 'Family', personal: 'Personal', reading: 'Reading' }[row.scope] }, metrics: {} };
    for (const key of fields) if (Number.isFinite(row.metrics?.[key]) && row.metrics[key] >= 0 && row.metrics[key] <= 3600000) receipt.metrics[key] = row.metrics[key];
    Object.assign(receipt, timeline()?.equipmentReceipt?.(row));
    if (kinds.includes(row.responseKind)) receipt.responseKind = row.responseKind;
    for (const key of ['toolsOfferedCount','toolReceiptsCount']) {
      if (Number.isInteger(row[key]) && row[key] >= 0 && row[key] <= 1000) receipt[key] = row[key];
    }
    if (typeof row.ragUsed === 'boolean') receipt.ragUsed = row.ragUsed;
    if (outcomes.includes(row.outcome)) receipt.playbackOutcome = row.outcome;
    if (typeof row.model === 'string' && !/^(?:bearer|sk-|gh[pousr]_|eyJ|api[_-]?key|token[=:])/i.test(row.model) && /^[\w.:-]{1,96}(?:\/[\w.:-]{1,96})?$/.test(row.model)) receipt.model = row.model;
    if (['agentx','openclaw','hermes'].includes(row.engine)) receipt.settings.engine = row.engine;
    return receipt;
  }
  function openChannel(env, token) {
    try { return env.BroadcastChannel ? new env.BroadcastChannel('agentx.voice-test.' + token) : null; } catch { return null; }
  }
  function listen(env, token, scope, publish) {
    if (!uuid.test(token) || !env.BroadcastChannel) return null;
    const channel = openChannel(env, token), versions = new Map();
    if (!channel) return null;
    channel.onmessage = ({ data }) => {
      const receipt = clean(data);
      if (!receipt || data.scope !== scope || data.revision <= (versions.get(data.id) || 0)) return;
      versions.set(data.id, data.revision);
      if (versions.size > 32) versions.delete(versions.keys().next().value);
      publish(receipt);
    };
    return channel;
  }
  function connect(env) {
    const scope = scopes[env.location.pathname];
    const token = new URLSearchParams(env.location.hash.slice(1)).get('voice-test');
    if (!scope || !uuid.test(token || '')) return null;
    let channel = openChannel(env, token);
    const banner = env.document?.getElementById('playgroundProfileTest');
    if (banner) {
      banner.hidden = false;
      banner.querySelector('button').addEventListener('click', () => {
        env.close();
        banner.querySelector('span').textContent = 'Switch back to the original Playground tab to compare turns.';
      });
    }
    const turns = new Map();
    function update(space, turnId, patch) {
      if (!channel || space !== scope || !uuid.test(turnId || '')) return;
      let row = turns.get(turnId);
      if (!row) {
        if (turns.size >= 32) turns.delete(turns.keys().next().value);
        row = { contract, scope, id: env.crypto.randomUUID(), revision: 0, metrics: {} };
        turns.set(turnId, row);
      }
      const next = { ...row, ...patch, metrics: { ...row.metrics, ...patch.metrics } };
      if (JSON.stringify(next) === JSON.stringify(row)) return;
      next.revision++;
      turns.set(turnId, next);
      // A server completion alone can be a typed turn. Only a voice report belongs in this comparison.
      if (Object.keys(next.metrics).length || next.outcome) {
        try { channel.postMessage(next); } catch { /* Diagnostics must not interrupt the native turn or its receipt. */ }
      }
    }
    env.addEventListener('pagehide', () => { channel?.close(); channel = null; });
    env.addEventListener('pageshow', event => { if (event.persisted && !channel) channel = openChannel(env, token); });
    return {
      scope,
      turn(space, turnId, result) {
        const model = typeof result?.model === 'string' ? result.model : result?.model?.model;
        const engine = result?.routing?.backend;
        const evidence = { responseKind: result?.tools?.reason === 'automatic_service_notice' ? 'automatic_service_notice' : result?.phaseEvidence?.responseKind,
          ragUsed: result?.knowledge?.used, toolsOfferedCount: Array.isArray(result?.tools?.offered) ? result.tools.offered.length : undefined,
          toolReceiptsCount: Array.isArray(result?.tools?.receipts) ? result.tools.receipts.length : undefined };
        const value = clean({ contract, scope, id: turnId, revision: 1, model, engine, ...evidence });
        if (value) update(space, turnId, { ...(value.model && { model: value.model }), ...(value.settings.engine && { engine: value.settings.engine }),
          ...Object.fromEntries(Object.keys(evidence).filter(key => key in value).map(key => [key,value[key]])) });
      },
      timings(space, turnId, observed) {
        const receipt = env.AgentXVoiceTimeline?.comparisonReceipt(observed);
        if (!receipt) return;
        const metrics = Object.fromEntries(fields.filter(key => key in receipt.metrics).map(key => [key, receipt.metrics[key]]));
        const equipment = Object.fromEntries(['sttModel', 'ttsProvider', 'ttsVoice', 'recognitionMode'].filter(key => receipt[key]).map(key => [key,receipt[key]]));
        update(space, turnId, { metrics, ...equipment, ...(receipt.playbackOutcome && { outcome: receipt.playbackOutcome }) });
      }
    };
  }
  return { listen, connect, clean };
});
