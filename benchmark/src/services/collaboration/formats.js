'use strict';

const MAX_NOTE = 360;
const DRAFT_FORMAT = 'check-then-replace/v1';
const mathDraftInstruction = `For this first draft only, prefix your answer with one line starting CHECK: and a falsifiable claim or test a peer can verify (at most ${MAX_NOTE} characters). Then start a new line with the complete answer in the requested format. Do not include private reasoning.`;

// The edit syntax is common to all phases. A first draft has its own
// complete response format so the model never has to override a blocks-only rule.
const header = 'Each header gives the editable path, first line and last line (inclusive, original line numbers).';
const rules = [
  'Write the complete new lines as plain JavaScript between the header and END. Omit the number and | prefix.',
  'A single line uses the same number twice. To insert, replace a neighboring line and include it. To remove lines, put END immediately after the header.',
  'Use one or more non-overlapping blocks, including a separate block for each changed file. Preserve unaffected code and exports.'
];

const draftResponseFormat = [
  '## Response format',
  'Write one CHECK line followed immediately by the complete REPLACE blocks.',
  'Start the first line with CHECK: and give a concrete test or falsifiable claim a peer can verify (at most ' + MAX_NOTE + ' characters).',
  'Start the second line with REPLACE. ' + header,
  ...rules,
  'Use only the listed editable files. Omit diffs, Markdown fences, private reasoning and any extra text.',
  'Example for a different task that doubles a number',
  'CHECK: double(4) returns 8.',
  'REPLACE src/example.js 2 2',
  '  return n * 2;',
  'END'
].join('\n');

// Keep the v3 format byte-for-byte for solo, revisions and synthesis.
const responseFormat = [
  '## Response format',
  'Return only REPLACE blocks. ' + header,
  'Example for replacing lines 2 through 3 of an example file with one line:',
  'REPLACE src/example.js 2 3',
  '  return value;',
  'END',
  ...rules,
  'Use only the listed editable files. No diff, Markdown fences or explanation.'
].join('\n');

module.exports = { MAX_NOTE, DRAFT_FORMAT, mathDraftInstruction, draftResponseFormat, responseFormat };
