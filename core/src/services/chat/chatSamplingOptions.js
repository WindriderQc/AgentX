'use strict';

const { sanitizeOptions } = require('../../helpers/ollamaUtils');
const { getModelGenerationControls } = require('../modelGenerationControls');

async function chatSamplingOptions(options = {}, host, model, signal, readControls = getModelGenerationControls) {
  const sanitized = sanitizeOptions(options) || {};
  const penaltyKeys = ['presence_penalty', 'frequency_penalty'].filter(key =>
    options[key] !== undefined && options[key] !== null && options[key] !== '');
  if (!options.sampling_preset && !penaltyKeys.length) return sanitized;
  const controls = await readControls(host, model, { signal });
  if (options.sampling_preset) {
    const preset = controls.samplingPresets.find(item => item.id === options.sampling_preset);
    if (!preset) {
      throw Object.assign(new Error('The selected sampling preset is unavailable on the routed model.'), {
        statusCode: 400, code: 'UNSUPPORTED_SAMPLING_PRESET'
      });
    }
    // Use the server's recipe, including any values missing from older clients.
    return { ...sanitized, ...preset.options };
  }
  // Older Ollama runners reject these keys. Forward explicitly set penalties
  // only where the native manifest declares them, including a deliberate zero.
  for (const key of penaltyKeys) {
    const value = Number(options[key]);
    if (Object.hasOwn(controls.samplingDefaults, key) && Number.isFinite(value)) sanitized[key] = value;
  }
  return sanitized;
}

module.exports = { chatSamplingOptions };
