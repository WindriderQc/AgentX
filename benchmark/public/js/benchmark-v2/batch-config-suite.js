// Resolve each versioned manifest against its own catalog before submitting it.
import { esc } from './helpers.js';

export const SK_SUITE = 'bv2_promptSuite';
const SUITE_LABELS = new Map([
    ['ranking-v1', 'Ranking core v1'],
    ['nestor-v1', 'Nestor qualification v1']
]);

function unavailableSuite(id, label, error) {
    return { id, label, available: false, count: 0, levels: [], prompts: [], error };
}

function resolveSuite(id, label, manifest, catalog) {
    const unavailable = unavailableSuite(id, label, manifest?.error || `The catalog does not contain the complete ${label}.`);
    if (manifest?.available !== true) return unavailable;
    const ids = manifest.prompt_ids;
    const levels = manifest.levels;
    if (!Array.isArray(ids) || !ids.length || ids.length !== manifest.count || new Set(ids).size !== ids.length
        || !Array.isArray(levels) || !levels.length || new Set(levels).size !== levels.length) return unavailable;
    const byId = new Map((Array.isArray(catalog) ? catalog : []).map(prompt => [prompt._id, prompt]));
    const prompts = ids.map(key => byId.get(key));
    if (prompts.some(prompt => !prompt)) return unavailable;
    const actualLevels = new Set(prompts.map(prompt => Number(prompt.level)));
    if (levels.length !== actualLevels.size || !levels.every(level => actualLevels.has(level))) return unavailable;
    return { id, label, available: true, count: ids.length, prompt_ids: ids, levels, prompts };
}

export function resolvePromptSuites(manifests, generalPrompts, qualificationPrompts) {
    const advertised = Array.isArray(manifests) ? manifests : [];
    return new Map(Array.from(SUITE_LABELS, ([id, label]) => {
        const candidates = advertised.filter(suite => suite?.id === id);
        const catalog = id === 'nestor-v1' ? qualificationPrompts : generalPrompts;
        return [id, resolveSuite(id, label, candidates.length === 1 ? candidates[0] : null, catalog)];
    }));
}

export function selectedPromptSuite(suites, id) {
    if (!id || id === 'custom') return null;
    const active = suites.get(id);
    if (active) return active;
    const retired = id === 'core-v1';
    const message = retired ? 'Fixed core v1 was retired.' : 'This prompt suite is unavailable.';
    return unavailableSuite(id, retired ? 'Fixed core v1' : id, `${message} Choose a new prompt selection to launch a batch.`);
}

export function buildSuiteSelect(suites, selected) {
    const current = selectedPromptSuite(suites, selected);
    const choices = [...suites.values()];
    if (current && !suites.has(current.id)) choices.push(current);
    const options = choices.map(suite => `<option value="${esc(suite.id)}" data-prompt-count="${suite.count}" data-level-count="${suite.levels.length}"
        ${suite.id === selected ? 'selected' : ''} ${suite.available ? '' : `disabled title="${esc(suite.error)}"`}>${esc(suite.label)}${suite.available ? ` (${suite.count} prompts)` : ' (unavailable)'}</option>`);
    return `<label class="bf-field-mini"><span>Prompt selection</span>
      <select class="bf-select" id="bv2-prompt-suite">
        <option value="custom">Custom test depth</option>${options.join('')}
      </select></label><small id="bv2-prompt-suite-status" role="status" aria-live="polite"></small>`;
}
