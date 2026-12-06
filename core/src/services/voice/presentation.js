'use strict';

// Keep this prefix small. It is also used where only a fixed style instruction
// is allowed, without a page catalogue, user data or any tool grants.
const VOICE_PLAN_INSTRUCTION = 'Voice conversation. Answer simple questions directly. Before substantial work, say your plan in one short sentence in the user’s language. Name one or two concrete steps and their purpose in public text before the first tool call. Continue the authorized work in the same turn. Do not announce individual tools, files or substeps. Give a later update only if there is a user-relevant change or decision. Respect requests for silence.';
const VOICE_PRESENTATION_INSTRUCTION = 'For a detailed result, start with one or two useful findings in short spoken prose, not a process recap or only a screen pointer. Plain prose is spoken. Put complete written details in <show kind="text" title="Details">…</show>. Choose one kind per block: text, list, table, code or link. Use only show blocks for screen details; never wrap the answer in <state>. Keep tags and screen details out of speech. Read the full text or story when asked. Keep safety instructions and emergency contacts audible.';

// Shared spoken-channel guidance; domains may add their own conversation limits.
const SPOKEN_REPLY_INSTRUCTION = 'Plain text without headings, Markdown, tables or code in speech. A detailed answer may use a concise, self-contained spoken summary for conversational flow only when its complete written answer is also supplied for display. Never shorten the written answer to fit speech, drop details, or replace the useful spoken answer with a mere screen pointer. Without a complete written counterpart, keep the answer complete. Speak readable model names; display exact IDs. Explicit reading: full content. Preserve all necessary crisis resources, safety instructions and emergency phone numbers.';

// Presentation intent only. It grants no read/tool access and never chooses the business owner.
const { readingRequested } = require('../../../public/js/voice/spoken-presentation');
module.exports = { VOICE_PLAN_INSTRUCTION, VOICE_PRESENTATION_INSTRUCTION, SPOKEN_REPLY_INSTRUCTION, readingRequested };
