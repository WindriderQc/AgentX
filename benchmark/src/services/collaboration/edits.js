'use strict';

// A proposal describes replacements in ORIGINAL coordinates. Only the fixture
// supplies file names, old lines, hunk ranges and line terminators to Git.
const EDIT_FORMAT = 'line-replacements/v1';
const responseFormat = [
  '## Response format',
  'Return only REPLACE blocks. Each header gives the editable path, first line and last line (inclusive, original line numbers).',
  'Example for replacing lines 2 through 3 of an example file with one line:',
  'REPLACE src/example.js 2 3',
  '  return value;',
  'END',
  'Write the complete new lines as plain JavaScript between the header and END. Omit the number and | prefix.',
  'A single line uses the same number twice. To insert, replace a neighboring line and include it. To remove lines, put END immediately after the header.',
  'Use one or more non-overlapping blocks, including a separate block for each changed file. Preserve unaffected code and exports.',
  'Use only the listed editable files. No diff, Markdown fences or explanation.'
].join('\n');

function sourceLines(content) {
  const lf = content.replaceAll('\r\n', '\n');
  if (!lf || /[\r\0]/.test(lf) || (content.includes('\r\n') && content.replaceAll('\r\n', '').includes('\n'))) {
    throw new Error('Expected a nonempty text fixture with consistent line endings');
  }
  return lf.replace(/\n$/, '').split('\n');
}

function numberedContext(context) {
  const editable = context.editable.map(({ path, content }) => ({
    path, content: sourceLines(content).map((line, i) => (i + 1) + '|' + line).join('\n')
  }));
  return { ...context, editable };
}

function parse(answer, files) {
  if (!answer.trim()) return { status: 'missing' };
  const text = answer.replaceAll('\r\n', '\n');
  if (text.length > 131072 || /[\0\r]/.test(text) || !text.isWellFormed()) return { status: 'malformed' };
  const lines = text.split('\n');
  const edits = new Map();
  let i = 0;
  while (i < lines.length) {
    if (!lines[i].trim()) { i++; continue; }
    const match = /^REPLACE[ \t]+(\S+)[ \t]+([1-9]\d*)[ \t]+([1-9]\d*)[ \t]*$/.exec(lines[i++]);
    if (!match) return { status: 'malformed' };
    const [, name, a, b] = match;
    if (!files.has(name)) return { status: 'scope' };
    const start = Number(a) - 1;
    const end = Number(b);
    if (start >= end || end > files.get(name).lines.length) return { status: 'range' };
    const from = i;
    while (i < lines.length && !/^END[ \t]*$/.test(lines[i])) {
      // An unterminated first edit must not swallow a second block.
      if (/^REPLACE[ \t]/.test(lines[i])) return { status: 'malformed' };
      i++;
    }
    if (i === lines.length) return { status: 'malformed' };
    const changes = edits.get(name) || [];
    changes.push({ start, end, replacement: lines.slice(from, i) });
    edits.set(name, changes);
    i++;
  }
  return { edits };
}

// The bounded fixtures fit in a single hunk per file. Include all unchanged
// context, preserving trailing spaces and any missing terminal newline.
function hunk(name, file, next) {
  const prev = file.lines;
  const out = ['--- a/' + name, '+++ b/' + name,
    '@@ -1,' + prev.length + ' +' + (next.length ? 1 : 0) + ',' + next.length + ' @@'];
  const emit = (prefix, lines, i) => {
    const last = i === lines.length - 1 && !file.terminated;
    out.push(prefix + lines[i] + (last ? '' : file.cr));
    if (last) out.push('\\ No newline at end of file');
  };
  // Include the terminator in the comparison, e.g. when appending at EOF.
  const same = (i, j) => prev[i] === next[j] &&
    (file.terminated || (i === prev.length - 1) === (j === next.length - 1));
  let start = 0, left = prev.length, right = next.length;
  while (start < Math.min(left, right) && same(start, start)) emit(' ', prev, start++);
  while (left > start && right > start && same(left - 1, right - 1)) { left--; right--; }
  for (let i = start; i < left; i++) emit('-', prev, i);
  for (let i = start; i < right; i++) emit('+', next, i);
  for (let i = left; i < prev.length; i++) emit(' ', prev, i);
  return out.join('\n') + '\n';
}

function makeCompiler(editable) {
  const files = new Map();
  for (const { path, content } of editable) {
    if (files.has(path) || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path)
      || path.split('/').some(p => ['.', '..', '.git'].includes(p.toLowerCase()))) {
      throw new Error('Invalid editable fixture path');
    }
    files.set(path, { lines: sourceLines(content), terminated: content.endsWith('\n'),
      cr: content.includes('\r\n') ? '\r' : '' });
  }
  return ({ answer, truncated }) => {
    if (truncated) return { status: 'truncated' };
    const proposal = parse(answer, files);
    if (!proposal.edits) return proposal;
    let diff = '';
    for (const [name, file] of files) {
      const edits = proposal.edits.get(name);
      if (!edits) continue;
      const next = [];
      let cursor = 0;
      for (const { start, end, replacement } of edits.sort((a, b) => a.start - b.start)) {
        if (start < cursor) return { status: 'overlap' };
        for (let i = cursor; i < start; i++) next.push(file.lines[i]);
        for (const line of replacement) next.push(line);
        cursor = end;
      }
      for (let i = cursor; i < file.lines.length; i++) next.push(file.lines[i]);
      if (next.length === file.lines.length && next.every((line, i) => line === file.lines[i])) continue;
      diff += hunk(name, file, next);
    }
    return diff ? { diff } : { status: 'unchanged' };
  };
}

module.exports = { EDIT_FORMAT, responseFormat, numberedContext, makeCompiler, sourceLines };
