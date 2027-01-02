'use strict';

const { hostUrlKey } = require('../../../shared/ollamaHostConfig');
const { endpointGroups } = require('./endpointGroups');

// Which Ollama endpoints read one model store (one directory on disk). It is
// an instance declaration: nothing an endpoint answers proves what it shares.
// A pull or a delete on a declared endpoint changes what every endpoint of its
// store can load. An endpoint no store names is one whose sharing is unknown.
function modelStores(raw = process.env.AGENTX_OLLAMA_MODEL_STORES_JSON) {
  if (raw === undefined || raw === '') return [];
  try {
    const stores = endpointGroups(raw);
    // An Ollama instance reads a single store: naming an endpoint in two of
    // them is a mistake, not a wider store.
    const named = stores.flatMap(store => store.endpoints);
    if (new Set(named).size !== named.length) throw new Error();
    return stores;
  } catch {
    // Do not echo the private inventory or silently discard an invalid entry.
    throw Object.assign(new Error('Ollama model store configuration is invalid'), {
      code: 'ollama_model_store_configuration_invalid', statusCode: 409
    });
  }
}

// Every endpoint of the store this host reads, itself included; null when no
// declared store names it.
function storeEndpoints(host, raw) {
  const key = hostUrlKey(host);
  return modelStores(raw).find(store => store.endpoints.includes(key))?.endpoints || null;
}

module.exports = { modelStores, storeEndpoints };
