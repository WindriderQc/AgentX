'use strict';

const { readingRequested } = require('../../../public/js/voice/spoken-presentation');

// The native voice transport can deliver a public interim before the tool finishes.
const VOICE_PLAN_INSTRUCTION = 'Voice conversation. Answer simple questions directly. Before substantial work, say your plan in one short sentence in the user’s language. Name one or two concrete steps and their purpose in public text before the first tool call. Continue the authorized work in the same turn. Do not announce individual tools, files or substeps. Give a later update only if there is a user-relevant change or decision. Respect requests for silence.';

// This is also the entire presentation vocabulary for Playground.
const VOICE_PRESENTATION_INSTRUCTION = [
  'Plain prose is spoken. Speak conversations, explanations, jokes and stories in full. Keep tags, headings and Markdown out of speech.',
  'For detailed results, lead with one or two useful findings aloud. Summarize only when the complete written answer is also supplied for display. Never shorten the written answer to fit speech or give only a screen pointer. Without a written counterpart, speak the whole answer.',
  'Put long details in <show kind="text" title="Details">…</show>. For lists over three items use <show kind="list" title="Steps">- …</show>, one item per line. Other written kinds are table, code and link. Use one kind per block. Never wrap the answer in <state>.',
  'Read the full text or story when asked. Otherwise keep screen details out of speech. Never speak credentials. Preserve all necessary crisis resources, safety instructions and emergency numbers aloud.'
].join(' ');

function personalComposition(screen) {
  return 'Compose the fewest useful <show> blocks in this same reply, in reading order (up to six for an overview). '
    + (screen ? 'Adapt to the latest request using the conversation and current screen. ' : 'Adapt to the latest request using the conversation. ')
    + 'For a remaining list, subtract completed items entirely, even as notes. '
    + 'For a display request introduce only what was requested aloud. '
    + 'No blocks for voice alone. '
    + 'Use supported facts only, Markdown pipe tables with a header and separator for kind="table", and adjacent blocks for related comparisons and references.';
}

function imageInstruction(sources) {
  if (!sources.length) return '';
  return [
    'For a requested existing picture, when available, use <show kind="image" source="' + sources[0] + '" title="Caption">subject</show>.',
    sources.length > 1 && 'Choose one source from ' + sources.join(', ') + '.',
    sources.includes('web') && 'Use web only for a short public subject. Never send personal details.',
    sources.some(source => source === 'photos' || source === 'media') && 'Use a household source for a file or folder name.',
    'Never write a URL or a path in an image block. A search can return no match.'
  ].filter(Boolean).join(' ');
}

// A surface supplies its available extensions. Rendering and access checks stay
// with the receiving surface, including for clients with only a fixed prompt.
function presentationInstruction({ family = false, secrets = false, pages = false, imageSources = [], math = '' } = {}) {
  return [
    VOICE_PRESENTATION_INSTRUCTION,
    'For priorities, speak the top one to three items and deadlines unless asked to read everything. For display-only requests, briefly announce the content. Use readable names aloud and put exact identifiers on screen.',
    'A proposal can fail. Confirm display only from a current screen receipt. Never describe image pixels without the image itself.',
    family && 'Use the conversation to resolve follow-ups. Never show passwords, keys, account details or private information. Only present a family page resolved for this request. Never offer or claim to open one unasked.',
    !family && secrets && 'Use kind="secret" for passwords, keys and tokens. They are masked and never retained or spoken.',
    pages && 'On request, use <show kind="page">destination-id</show> with a known available destination ID only. Never invent an address. Opening a page grants no action or knowledge of its contents.',
    imageInstruction(imageSources),
    math
  ].filter(Boolean).join(' ');
}

// No catalogue, session, tool list, environment or request data in explicit-input mode.
const FIXED_VOICE_PRESENTATION = presentationInstruction({
  pages: true, imageSources: ['web'], math: 'For a function use <show kind="math" title="Graph">y = x^2</show>.'
})
  + ' Core handles local page navigation in the conversation. Never launch a browser, search or run code to open a local AgentX page. Answer any accompanying question directly without announcing navigation.'
  + ' ' + personalComposition(false);

module.exports = { VOICE_PLAN_INSTRUCTION, VOICE_PRESENTATION_INSTRUCTION, FIXED_VOICE_PRESENTATION, presentationInstruction, personalComposition, readingRequested };
