// api.js — thin fetch wrappers for the leaderboard-v2 page
// All endpoints confirmed against routes/benchmark/ route files.

import { apiFetch } from '../utils/api.js';

const BASE = '/benchmark/api/benchmark';

export const fetchDashboard = (includeUnavailableModels = false, includeCloud = true) => {
    const params = new URLSearchParams();
    if (includeUnavailableModels) params.set('includeUnavailableModels', '1');
    params.set('includeCloud', includeCloud ? 'true' : 'false');
    const qs = params.toString();
    return apiFetch(`${BASE}/dashboard${qs ? `?${qs}` : ''}`);
};

// axis param ∈ {'composite' (default), 'deterministic', 'subjective'}.
// Composite preserves the historical fetch shape; explicit axes opt into the
// per-signal aggregation paths in src/services/benchmark/index.js.
export const fetchGeneralistLeaderboard = (axis = 'composite', hostScope = 'current', challengeScope = 'advanced', includeUnavailableModels = true, includeCloud = true, reasoningMode = 'all') => {
    const params = new URLSearchParams();
    params.set('series', 'all');
    params.set('reasoningMode', reasoningMode);
    if (axis && axis !== 'composite') params.set('axis', axis);
    if (hostScope) params.set('hostScope', hostScope);
    if (challengeScope) params.set('challengeScope', challengeScope);
    params.set('includeUnavailableModels', includeUnavailableModels ? '1' : '0');
    params.set('includeCloud', includeCloud ? 'true' : 'false');
    const qs = params.toString();
    return apiFetch(`${BASE}/generalist-leaderboard${qs ? `?${qs}` : ''}`);
};

export const fetchGradeReplays = () =>
    apiFetch(`${BASE}/grade-replays/comparison`, { cache: 'no-store' });

export const fetchGroundTruthGaps = () =>
    apiFetch(`${BASE}/judge/ground-truth/gaps`);

export function fetchQualityBreakdown(model, host) {
    const params = new URLSearchParams({ model });
    if (host) params.set('host', host);
    return apiFetch(`${BASE}/quality-breakdown?${params}`);
}

export const fetchBatchQualityBreakdown = (pairs) =>
    apiFetch(`${BASE}/quality-breakdown/batch`, { method: 'POST', body: { pairs } });

function hostNameMapToHosts(payload) {
    const map = payload?.data || payload || {};
    return {
        hosts: Object.entries(map).map(([url, name]) => ({
            id: String(name || url),
            name: String(name || url),
            url,
            available: true,
            models: []
        }))
    };
}

export async function fetchHosts() {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 900);
    try {
        return await apiFetch('/benchmark/api/ollama-hosts', { signal: controller.signal });
    } catch (_) {
        return hostNameMapToHosts(await apiFetch(`${BASE}/host-names`));
    } finally {
        clearTimeout(timeout);
    }
}

export function fetchResults(params = {}) {
    const qs = new URLSearchParams(params).toString();
    return apiFetch(`${BASE}/results/advanced?${qs}`);
}

export function previewCompletion({ model, host, cohort, limit }) {
    const query = new URLSearchParams({ model, host, cohort });
    if (limit !== undefined) query.set('limit', String(limit));
    return apiFetch(`${BASE}/completion?${query}`, { cache: 'no-store' });
}

export function startCompletion({ model, host, cohort, token, limit }) {
    const completion = { model, host, cohort, token };
    if (limit !== undefined) completion.limit = limit;
    return apiFetch(`${BASE}/batch`, { method: 'POST', headers: { 'X-Service-Caller': 'benchmark-ui' }, body: { completion } });
}

export function gradePending({ batchId, model, host, cohort, token, limit }) {
    const completion = { model, host, cohort, token };
    if (limit !== undefined) completion.limit = limit;
    return apiFetch(`${BASE}/batch/${batchId}/rejudge-pending`, {
        method: 'POST', headers: { 'X-Service-Caller': 'benchmark-ui' }, body: { completion }
    });
}
