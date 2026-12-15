'use strict';

const { forTarget } = require('../../src/services/routing/localToolOffer');

// Exercise the same pre-dispatch projection as the runtime before a mock model sees the request.
function localRequest(body, options, target = {
  model: 'synthetic', hostUrl: 'http://127.0.0.1',
  fetch: async () => ({ ok: true, json: async () => ({ details: { format: 'gguf' }, model_info: { 'general.parameter_count': 10 } }) })
}) {
  return forTarget(body, options || {}, target);
}

function localInference(execute) {
  return { execute: async (body, options) => execute(await localRequest(body, options), options) };
}

module.exports = { localRequest, localInference };
