// The server owns the versioned prompt list. Check it against the same catalog
// response before estimating or submitting the run.
import { esc } from './helpers.js';

export const CORE_SUITE = 'core-v1';
export const SK_SUITE = 'bv2_promptSuite';

export function resolveFixedCore(suite, catalog) {
    const unavailable = { id: CORE_SUITE, available: false, count: 0, levels: [], prompts: [],
        error: suite?.error || 'The catalog does not contain the complete Fixed core v1.' };
    if (suite?.id !== CORE_SUITE || suite.available !== true) return unavailable;
    const ids = suite.prompt_ids;
    const levels = suite.levels;
    if (!Array.isArray(ids) || !ids.length || ids.length !== suite.count || new Set(ids).size !== ids.length
        || !Array.isArray(levels) || !levels.length || new Set(levels).size !== levels.length) return unavailable;
    const byId = new Map(catalog.map(prompt => [prompt._id, prompt]));
    const prompts = ids.map(id => byId.get(id));
    if (prompts.some(prompt => !prompt)) return unavailable;
    const actualLevels = new Set(prompts.map(prompt => Number(prompt.level)));
    if (levels.length !== actualLevels.size || !levels.every(level => actualLevels.has(level))) return unavailable;
    return { id: CORE_SUITE, available: true, count: ids.length, prompt_ids: ids, levels, prompts };
}

export function buildSuiteSelect(core, selected) {
    return `<label class="bf-field-mini"><span>Prompt selection</span>
      <select class="bf-select" id="bv2-prompt-suite" data-core-count="${core.count}" data-core-level-count="${core.levels.length}">
        <option value="custom">Custom test depth</option>
        <option value="${CORE_SUITE}" ${selected ? 'selected' : ''} ${core.available ? '' : 'disabled'}>Fixed core v1${core.available ? ` (${core.count} prompts)` : ' (unavailable)'}</option>
      </select></label>${core.available ? '' : `<small>${esc(core.error)}</small>`}`;
}
