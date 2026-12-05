// Use the same transport as Core and our peer-verified outbound adapters.
// Native fetch adds independent 300-second header/body timeouts and ignores
// Node agents and the legacy timeout option. Long CPU generations must remain
// governed by the caller's AbortSignal/deadline, including body consumption.
const fetchImpl = require('node-fetch');

function benchmarkFetch(url, options = {}) {
    const method = String(options.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
        // node-fetch 2 can mistake a socket handed to a queued request for a
        // truncated chunked response. Retire mutation sockets after the reply.
        const input = options.headers;
        const entries = input && typeof input[Symbol.iterator] === 'function' ? input : Object.entries(input || {});
        const headers = Object.fromEntries([...entries].filter(([name]) => name.toLowerCase() !== 'connection'));
        options = { ...options, headers: { ...headers, Connection: 'close' } };
    }
    // Ollama endpoints are never allowed to redirect the Benchmark service to
    // another network target. Callers may add transport controls, but cannot
    // opt this boundary back out.
    return fetchImpl(url, { ...options, redirect: 'manual' });
}

module.exports = {
    benchmarkFetch
};
