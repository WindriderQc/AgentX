// helpers.js — shared utilities for benchmark-v2 modules
// localStorage wrappers, HTML escaping, model name normalization

// Bump BV2_SCHEMA_VERSION when changing the shape of any bv2_* stored value.
export const BV2_SCHEMA_VERSION = '2';
const BV2_SCHEMA_KEY = 'bv2_schema_version';

/**
 * Check localStorage schema version on load.
 * If the stored version doesn't match BV2_SCHEMA_VERSION, clear all bv2_* keys
 * and write the new version. Prevents stale localStorage from causing confusing bugs.
 */
export function ensureBv2Schema() {
    try {
        const stored = localStorage.getItem(BV2_SCHEMA_KEY);
        if (stored === BV2_SCHEMA_VERSION) return;

        // Version mismatch — clear all bv2_* keys
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && key.startsWith('bv2_')) keysToRemove.push(key);
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
        localStorage.setItem(BV2_SCHEMA_KEY, BV2_SCHEMA_VERSION);
    } catch (_) { /* localStorage unavailable */ }
}

export function save(key, val)    { try { localStorage.setItem(key, typeof val === 'string' ? val : JSON.stringify(val)); } catch (_) {} }
export function load(key)         { try { return localStorage.getItem(key); } catch (_) { return null; } }
export function loadObj(key)      { try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : {}; } catch (_) { return {}; } }
export function loadSet(key)      { try { const r = localStorage.getItem(key); return r ? new Set(JSON.parse(r)) : null; } catch (_) { return null; } }
export function loadArr(key)      { try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : []; } catch (_) { return []; } }

// Normalize only Ollama's implicit `:latest` alias. Namespaces are identity.
export function normModel(n) {
    const trimmed = String(n || '').trim().replace(/:latest$/i, '');
    return trimmed;
}
export function esc(s)            { return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
export function fmtNum(n)         { return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); }

export function smallBatchError(models, cloudJudge, think) {
    if (models.length !== 1 || models[0].dataset.executionKind === 'harness' || cloudJudge) {
        return 'Choose exactly one local model and a local judge for a small batch.';
    }
    if (think !== 'true' && think !== 'false') {
        return 'Set Thinking Policy to Force off or Force on to keep the small batch in one ranked series.';
    }
    return '';
}

/** One workload estimate for configuration, launch review and the floating shortcut. */
export function readComparisonWorkload(container) {
    const models = container?.querySelectorAll('.bv2-model-cb:checked') || [];
    const modelCount = models.length;
    const depths = Array.from(container?.querySelectorAll('.bv2-depth-radio:checked') || []);
    const suite = container?.querySelector('#bv2-prompt-suite');
    const fixed = suite && suite.value !== 'custom';
    const selected = suite?.selectedOptions?.[0]?.dataset;
    const promptCount = fixed ? Number(selected?.promptCount || 0) : depths.reduce((sum, radio) => sum + (Number(radio.dataset.promptCount) || 0), 0);
    const activeLevels = fixed ? Number(selected?.levelCount || 0) : depths.filter(radio => radio.dataset.depth !== 'off').length;
    const smallBatch = selected?.smallBatch === 'true';
    const selectionError = smallBatch ? smallBatchError(models,
        container.querySelector('input[name="bv2-cloud-judge"]:checked')?.value,
        container.querySelector('#bv2-think')?.value) : '';
    const repeats = smallBatch ? 1 : Math.max(1, Math.min(5, parseInt(container?.querySelector('#bv2-adv-exec_repeats')?.value, 10) || 1));
    const testCount = selectionError ? 0 : promptCount * modelCount * repeats;
    const estimatedMinutes = Math.ceil(testCount * 30 / 60); // Rough 30 seconds per test, not measured runtime.
    const repeatLabel = repeats > 1 ? ` × ${repeats} repeats` : '';
    return { modelCount, promptCount, activeLevels, repeats, repeatLabel, testCount, estimatedMinutes, selectionError };
}
