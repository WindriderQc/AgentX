'use strict';

// Prompt names are persisted in result snapshots, including rows from before
// qualifications had a dedicated suite. Keep the general scope independent of
// a batch label, selection method, or local MongoDB object ID.
const QUALIFICATION_PROMPT_NAMES = Object.freeze([
    'Quoted Mail and Direct Lookup',
    'Approved Bulletin at Cutoff',
    'Corrected Reminder Preference',
    'Scoped Attachment Permission',
    'Earliest Shared Calendar Slot',
    'Reordered Delivery Receipts',
    'Normalize Active Source Records',
    'Minimum Transfer Top Up',
    'Dispatch Before Paired Deadlines',
    'Source Bound Delegated Delivery'
]);
const names = new Set(QUALIFICATION_PROMPT_NAMES);

function isQualificationPrompt(promptOrName) {
    const name = typeof promptOrName === 'string' ? promptOrName : promptOrName?.name ?? promptOrName?.prompt_name;
    return names.has(name);
}

function generalPromptFilter(field = 'name', match = {}) {
    const exclude = { [field]: { $nin: [...QUALIFICATION_PROMPT_NAMES] } };
    if (Object.hasOwn(match, field)) return { ...match, $and: [...(match.$and || []), exclude] };
    return { ...match, ...exclude };
}

module.exports = { QUALIFICATION_PROMPT_NAMES, isQualificationPrompt, generalPromptFilter };
