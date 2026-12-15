// The canonical controls describe the next turn. Compare them with the turn
// that opened or last continued this view before transferring its transcript.
export function selectedTurn(elements) {
  const mode = elements.routingModeSelect?.value || 'standard';
  const model = mode === 'manual' ? elements.modelSelect?.value || '' : '';
  const host = mode === 'manual' ? elements.hostInput?.value || '' : '';
  const native = ['openclaw', 'hermes'].includes(host) && model.startsWith(host + ':agent:') ? model : '';
  const persona = native ? '' : elements.promptSelect?.value || 'default_chat';
  const version = native ? '' : elements.promptSelect?.dataset?.promptVersion || '';
  return { mode, model, host, native, persona, version };
}

function describe(selection) {
  if (selection.native) return selection.native.replace(':agent:', ' · ');
  const target = selection.model || ({ quick: 'Core · Fast', standard: 'Core · Balanced', deep: 'Core · Deep reasoning' })[selection.mode] || 'selected host';
  return target + ' / ' + (selection.persona === '__playground_none__' ? 'None' : selection.persona || 'default_chat') +
    (selection.version ? ' v' + selection.version : '');
}

export function reviewThreadChange(elements, state, helpers) {
  const before = state.threadSelection;
  if (!before || (!state.history?.length && !state.hermesThread && !state.conversationId) || !globalThis.document?.getElementById?.('chatBench')) return false;
  const after = selectedTurn(elements);
  if (after.mode === 'manual' && !after.model) return false;
  if (Object.keys(after).every(key => before[key] === after[key])) return false;

  const isolated = before.native !== after.native;
  const change = describe(before) + ' → ' + describe(after);
  const runtime = helpers.runtimeChange?.();
  helpers.setFeedback(change + (isolated
    ? '. Start a new thread to keep each native profile’s history separate.'
    : '. The next reply can use this conversation or start with an empty history.') + (runtime?.pending ? ' ' + runtime.message : ''), 'warning');
  const notice = document.getElementById('chatNotice');
  if (!notice) return true;
  notice.dataset.threadReview = 'true';
  function action(label, apply) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ghost small';
    button.textContent = label;
    button.onclick = () => {
      if (Object.keys(after).some(key => selectedTurn(elements)[key] !== after[key])) {
        reviewThreadChange(elements, state, helpers);
        return;
      }
      apply();
      if (runtime?.pending) state.pendingRuntimeNoticeKey = runtime.key;
      helpers.setFeedback('', 'muted');
      elements.messageInput.focus();
    };
    notice.append(' ', button);
  }
  action('New thread', () => helpers.clearChat({ keepDraft: true }));
  if (!isolated) action('Keep thread', () => { state.threadSelection = after; });
  return true;
}
