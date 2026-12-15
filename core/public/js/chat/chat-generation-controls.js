// The selected execution target owns the advertised values. Routed turns whose
// model is chosen at dispatch keep Core's generic controls.
const SAMPLING_FIELDS = {
  temperature: 'temperature', top_p: 'topP', top_k: 'topK', min_p: 'minP',
  repeat_penalty: 'repeatPenalty', presence_penalty: 'presencePenalty',
  frequency_penalty: 'frequencyPenalty', seed: 'seed'
};

function nativeSupport(elements) {
  if (elements.hostInput?.value === 'hermes') return {};
  if (elements.hostInput?.value !== 'openclaw') return null;
  if (elements.modelSelect?.value?.startsWith('openclaw:agent:')) return {};
  try { return JSON.parse(elements.modelSelect?.selectedOptions?.[0]?.dataset.parameterSupport || '{}'); }
  catch { return {}; }
}

function setChoices(select, choices, fallback) {
  if (select.options.length !== choices.length ||
      choices.some(([value, label], index) => select.options[index]?.value !== value || select.options[index]?.textContent !== label)) {
    select.replaceChildren(...choices.map(([value, label]) => {
      const option = select.ownerDocument.createElement('option');
      option.value = value;
      option.textContent = label;
      return option;
    }));
  }
  const preferred = select.dataset.preferred;
  select.value = choices.some(([value]) => value === preferred) ? preferred : fallback;
}

function presets(elements) {
  return elements.generationContract?.samplingPresets || [];
}

function activeThinking(mode) {
  return Boolean(mode && mode !== 'off' && mode !== 'auto');
}

export function syncGenerationControls(elements) {
  const { thinkingMode, samplingPreset, generationContract } = elements;
  if (!thinkingMode || !samplingPreset) return;
  const support = nativeSupport(elements);
  const nativeAgent = elements.hostInput?.value === 'hermes' || (elements.modelSelect?.value?.startsWith('openclaw:agent:') && support !== null);
  const automaticLabel = nativeAgent ? 'Agent profile' : support ? 'Provider default' : 'Auto (Core policy)';
  const thinking = [['auto', automaticLabel]];
  const legacy = generationContract?.source === 'unavailable' || generationContract?.legacyThinking;
  const values = legacy ? null : generationContract?.thinkingValues;
  if (support ? support.thinking : !values || values.includes(false)) thinking.push(['off', 'Off']);
  if (support ? support.thinking : !values || values.includes(true)) thinking.push(['on', 'On']);
  if (!support) {
    for (const level of generationContract?.thinkingLevels || []) {
      thinking.push([level, level.charAt(0).toUpperCase() + level.slice(1)]);
    }
  }
  thinkingMode.disabled = thinking.length === 1;
  // Older saved sessions could only force boolean true. A named-level renderer
  // implements that choice with its advertised default effort.
  const equivalent = thinkingMode.dataset.preferred === 'on' && thinking.some(([value]) => value === generationContract?.defaultThink)
    ? generationContract.defaultThink : 'auto';
  setChoices(thinkingMode, thinking, equivalent);
  const hint = document.getElementById('thinkingModeHint');
  if (hint) {
    const modelDefault = generationContract?.defaultThink;
    hint.textContent = support ? 'Availability follows the selected execution source.' :
      modelDefault == null ? 'Auto follows the task policy. Available levels depend on the selected model.'
        : 'Auto follows the task policy. The model default is ' + String(modelDefault) + '.';
  }

  const choices = [['native', nativeAgent ? 'Agent profile' : 'Model defaults']];
  if (!support || support.temperature || support.topP || support.seed) choices.push(['custom', 'Custom']);
  if (!support) {
    for (const preset of presets(elements)) choices.push([preset.id, preset.label]);
  }
  setChoices(samplingPreset, choices, 'native');
  const preset = presets(elements).find(entry => entry.id === samplingPreset.value);
  if (preset && (preset.thinking === 'off' ? thinkingMode.value !== 'off' : preset.thinking === 'on' && !activeThinking(thinkingMode.value))) {
    samplingPreset.value = 'native';
  }
  samplingPreset.disabled = choices.length === 1;
  const custom = !samplingPreset.disabled && samplingPreset.value === 'custom';
  for (const [key, field] of Object.entries(SAMPLING_FIELDS)) {
    const declaredPenalty = !['frequency_penalty', 'presence_penalty'].includes(key)
      || Object.hasOwn(generationContract?.samplingDefaults || {}, key);
    if (elements[field]) elements[field].disabled = !custom || (support ? support[field] !== true : !declaredPenalty);
  }
  if (elements.headerThinkingBtn) {
    elements.headerThinkingBtn.disabled = thinkingMode.disabled;
    elements.headerThinkingBtn.querySelector('span').textContent = 'Thinking · ' + thinkingMode.selectedOptions[0].textContent;
  }
  const defaults = generationContract?.samplingDefaults;
  const display = document.getElementById('samplingValues');
  const valuesToShow = samplingPreset.value === 'native' ? defaults : samplingPreset.value === 'custom' ? null : preset?.options;
  if (display) display.textContent = valuesToShow ? Object.entries(valuesToShow).map(([key, value]) => key + ' ' + value).join(' · ') : '';
}

export function selectGenerationSetting(elements, select) {
  select.dataset.preferred = select.value;
  if (select === elements.samplingPreset) {
    const preset = presets(elements).find(entry => entry.id === select.value);
    if (preset?.thinking === 'off') elements.thinkingMode.dataset.preferred = 'off';
    if (preset?.thinking === 'on' && !activeThinking(elements.thinkingMode.value)) {
      const choices = Array.from(elements.thinkingMode.options, option => option.value);
      const modelDefault = elements.generationContract?.defaultThink;
      elements.thinkingMode.dataset.preferred = choices.includes('on') ? 'on' : choices.includes(modelDefault)
        ? modelDefault : choices.find(activeThinking) || 'auto';
    }
  }
  syncGenerationControls(elements);
  if (select === elements.thinkingMode) elements.samplingPreset.dataset.preferred = elements.samplingPreset.value;
}

export function fetchGenerationControls(elements, model, host, onRefresh) {
  const key = host && model ? JSON.stringify([host, model]) : '';
  if (elements.generationTarget === key) return;
  elements.generationTarget = key;
  const request = Symbol();
  elements.generationRequest = request;
  elements.generationContract = null;
  syncGenerationControls(elements);
  if (!key) return;
  globalThis.ChatContextIndicator?.fetchContextInfo(model, host).then(info => {
    if (elements.generationRequest !== request) return;
    elements.generationContract = info?.generationControls || null;
    syncGenerationControls(elements);
    onRefresh();
  });
}

export function thinkingRequest(elements) {
  const control = elements.thinkingMode;
  if (!control || control.disabled) return {};
  const mode = control.value || 'auto';
  if (mode === 'on' || mode === 'off') return { thinkingMode: mode, think: mode === 'on' };
  return { thinkingMode: mode };
}

export function samplingOptions(elements, options) {
  const selected = elements.samplingPreset;
  if (!selected) return options;
  const filtered = Object.fromEntries(Object.entries(options).filter(([key]) => !Object.hasOwn(SAMPLING_FIELDS, key)));
  if (selected.disabled || selected.value === 'native') return filtered;
  if (selected.value === 'custom') {
    return Object.fromEntries(Object.entries(options).filter(([key]) => !elements[SAMPLING_FIELDS[key]]?.disabled));
  }
  const preset = presets(elements).find(entry => entry.id === selected.value);
  return preset ? { ...filtered, ...preset.options, sampling_preset: preset.id } : filtered;
}
