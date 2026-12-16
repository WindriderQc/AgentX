// Resolve each versioned manifest against its own catalog before submitting it.
import { esc } from './helpers.js';
import { CATEGORY_KEYS } from '../benchmark-categories.js';

export const SK_SUITE = 'bv2_promptSuite';
const QUICK = 'ranking-v2';
const FULL = 'general-full';
const CHALLENGE = 'challenge-v1';
const SUITE_LABELS = new Map([
    [QUICK, 'Quick ranking'],
    [FULL, 'Full ranking'],
    [CHALLENGE, 'Advanced challenge'],
    ['nestor-v1', 'Nestor qualification v1']
]);

export function initialPromptSelection(savedSuite, savedDepth) {
    return savedSuite || (savedDepth ? 'custom' : QUICK);
}

export function suiteRequest(suite) {
    const levels = suite.levels;
    // A subset of the general catalog is never a server suite.
    if (suite.explicit) return { levels, prompt_ids: suite.prompt_ids };
    return suite.id === FULL
        ? { levels, depth_config: Object.fromEntries(levels.map(level => [level, 'full'])) }
        : { levels, prompt_suite: suite.id, prompt_ids: suite.prompt_ids };
}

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

function validGeneralPrompt(p, reserved) {
    return Number.isInteger(p.level) && p.level >= 1 && p.level <= 5
        && typeof p._id === 'string' && /^[a-f0-9]{24}$/.test(p._id) && !reserved.has(p._id);
}

// Keep exact IDs and execution levels in the saved key so a changed catalog
// cannot broaden a previous selection.
function explicitSelection(key, label, prompts) {
    const id = `${key}:${prompts.map(p => p.level + p._id).join(',')}`;
    const levels = [...new Set(prompts.map(p => p.level))].sort((a, b) => a - b);
    return { id, label, explicit: true, available: true, count: prompts.length, prompts, levels,
        prompt_ids: prompts.map(p => p._id) };
}

function smallBatchSelection(quick, general, reserved) {
    const label = 'Small batch';
    const unavailable = unavailableSuite('small-batch', label, 'Small batch requires Quick ranking with all eight categories.');
    if (!quick.available || CATEGORY_KEYS.length !== 8) return unavailable;
    // Use the first question in manifest order per category, independent of database order.
    const prompts = CATEGORY_KEYS.map(category => quick.prompts.find(p => p.category === category));
    if (prompts.some(p => !p || !validGeneralPrompt(p, reserved)
        || general.filter(row => row._id === p._id).length !== 1)) return unavailable;
    return { ...explicitSelection('small-batch', label, prompts), smallBatch: true,
        hint: 'Choose one local model, a local judge and Force off or Force on under Thinking Policy. Each launch runs the same eight questions once, one per category, then stops. Runtime varies. Choose Resume on the leaderboard for the next batch.' };
}

function rankingSelections(general, reserved) {
    const buckets = new Map();
    const seen = new Set();
    for (const p of general) {
        if (p?.ranking_level == null) continue;
        if (!Number.isSafeInteger(p.ranking_level) || p.ranking_level < 1
            || !validGeneralPrompt(p, reserved) || seen.has(p._id)) return [];
        seen.add(p._id);
        if (!buckets.has(p.ranking_level)) buckets.set(p.ranking_level, []);
        buckets.get(p.ranking_level).push(p);
    }
    return [...buckets].sort(([a], [b]) => a - b).map(([rankingLevel, prompts]) => {
        const label = `Ranking level ${rankingLevel}`;
        prompts.sort((a, b) => a.level - b.level || a._id.localeCompare(b._id));
        const selection = explicitSelection(`ranking-level-${rankingLevel}`, label, prompts);
        if (prompts.length > 100) return unavailableSuite(selection.id, label, 'Explicit selections are limited to 100 prompts.');
        return { ...selection, rankingLevel,
            hint: `Runs every question at this difficulty again, including completed ones. Execution levels ${selection.levels.map(l => 'L' + l).join(', ')}.` };
    });
}

export function selectionFromConfig(suites, config) {
    if (config?.prompt_suite && config.prompt_suite !== 'custom') return config.prompt_suite;
    if (!config?.prompt_ids?.length) return 'custom';
    // Templates and previous batches store subsets by ID. Never silently widen them.
    for (const suite of suites.values()) {
        if (suite.explicit && suite.prompt_ids.length === config.prompt_ids.length
            && suite.prompt_ids.every((id, i) => id === config.prompt_ids[i])
            && suite.levels.length === config.levels?.length
            && suite.levels.every((level, i) => level === config.levels[i])) return suite.id;
    }
    return 'ranking-level-unavailable';
}

export function resolvePromptSuites(manifests, generalPrompts, qualificationPrompts, challengePrompts) {
    const advertised = Array.isArray(manifests) ? manifests : [];
    const suites = new Map(Array.from(SUITE_LABELS, ([id, label]) => {
        if (id === FULL) {
            const prompts = Array.isArray(generalPrompts) ? generalPrompts : [];
            const levels = [1, 2, 3, 4, 5];
            const available = levels.every(level => prompts.some(p => Number(p.level) === level));
            return [id, available
                ? { id, label, available, count: prompts.length, levels, prompts,
                    hint: 'Starts a fresh run of every general prompt. To run only the missing prompts, use the leaderboard.' }
                : unavailableSuite(id, label, 'The full general catalog is unavailable.')];
        }
        const candidates = advertised.filter(suite => suite?.id === id);
        const catalog = id === CHALLENGE ? challengePrompts
            : id === 'nestor-v1' ? qualificationPrompts : generalPrompts;
        const suite = resolveSuite(id, label, candidates.length === 1 ? candidates[0] : null, catalog);
        if (id === CHALLENGE) suite.hint = 'Difficult problems with computed answers. Results stay in batch history and do not change the general ranking.';
        if (id === QUICK) suite.hint = 'Runs a fixed sample. Complete the remaining prompts from the leaderboard.';
        return [id, suite];
    }));
    const general = Array.isArray(generalPrompts) ? generalPrompts : [];
    const reserved = new Set([qualificationPrompts, challengePrompts].filter(Array.isArray).flat().map(p => p?._id));
    const small = smallBatchSelection(suites.get(QUICK), general, reserved);
    suites.set(small.id, small);
    for (const selection of rankingSelections(general, reserved)) {
        suites.set(selection.id, selection);
    }
    return suites;
}

export function selectedPromptSuite(suites, id) {
    if (!id || id === 'custom') return null;
    const active = suites.get(id);
    if (active) return active;
    if (String(id).startsWith('ranking-level-') || String(id).startsWith('small-batch:')) {
        return unavailableSuite(id, 'Saved selection', 'The saved questions no longer match an available selection. Choose a new selection.');
    }
    const retired = id === 'core-v1' ? 'Fixed core v1' : id === 'ranking-v1' ? 'Ranking core v1' : null;
    const message = retired ? `${retired} was retired.` : 'This prompt suite is unavailable.';
    return unavailableSuite(id, retired || id, `${message} Choose a new prompt selection to launch a batch.`);
}

export function buildSuiteSelect(suites, selected) {
    const current = selectedPromptSuite(suites, selected);
    const choices = [...suites.values()];
    if (current && !suites.has(current.id)) choices.push(current);
    const options = list => list.map(suite => `<option value="${esc(suite.id)}" data-prompt-count="${suite.count}" data-level-count="${suite.levels.length}"${suite.smallBatch ? ' data-small-batch="true"' : ''}
        ${suite.id === selected ? 'selected' : ''} ${suite.available ? '' : `disabled title="${esc(suite.error)}"`}>${esc(suite.label)}${suite.available ? ` (${suite.count} prompts)` : ' (unavailable)'}</option>`);
    const ranking = choices.filter(s => s.rankingLevel);
    return `<label class="bf-field-mini"><span>Prompt selection</span>
      <select class="bf-select" id="bv2-prompt-suite">
        <option value="custom">Custom test depth (execution L1–L5)</option>${options(choices.filter(s => !s.rankingLevel)).join('')}
        ${ranking.length ? `<optgroup label="General catalog by difficulty">${options(ranking).join('')}</optgroup>` : ''}
      </select></label><small id="bv2-prompt-suite-status" role="status" aria-live="polite"></small>`;
}
