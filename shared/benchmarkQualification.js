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
const CHALLENGE_PROMPT_NAMES = Object.freeze([
    'Checkpoint Paths With Five Turns',
    'Conditional Adjacency Probability',
    'Distinct Digit Congruences',
    'Dispatch Under Exclusive Conditions',
    'Build Orders With Interlocked Steps',
    'Transit Fare With One Coupon',
    'Write Back Page Trace',
    'Deferred Read Closures',
    'Four Pass String Rewrite',
    'Out Of Order Ledger Replay',
    'Tile Deduction With Partial Matches',
    'Round Robin With Arrival Ties'
]);
const qualification = new Set(QUALIFICATION_PROMPT_NAMES);
const challenge = new Set(CHALLENGE_PROMPT_NAMES);

function nameOf(promptOrName) {
    return typeof promptOrName === 'string' ? promptOrName : promptOrName?.name ?? promptOrName?.prompt_name;
}

function isQualificationPrompt(promptOrName) {
    return qualification.has(nameOf(promptOrName));
}

function isChallengePrompt(promptOrName) {
    return challenge.has(nameOf(promptOrName));
}

function isGeneralPrompt(promptOrName) {
    return !isQualificationPrompt(promptOrName) && !isChallengePrompt(promptOrName);
}

function generalPromptFilter(field = 'name', match = {}) {
    const exclude = { [field]: { $nin: [...QUALIFICATION_PROMPT_NAMES, ...CHALLENGE_PROMPT_NAMES] } };
    if (Object.hasOwn(match, field)) return { ...match, $and: [...(match.$and || []), exclude] };
    return { ...match, ...exclude };
}

module.exports = {
    QUALIFICATION_PROMPT_NAMES, isQualificationPrompt, CHALLENGE_PROMPT_NAMES, isChallengePrompt,
    isGeneralPrompt, generalPromptFilter
};
